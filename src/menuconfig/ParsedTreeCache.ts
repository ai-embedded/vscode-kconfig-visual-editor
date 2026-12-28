// Copyright 2025 Kconfig VSCode Extension Contributors
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import * as fs from "fs";
import * as path from "path";
import { glob } from "glob";

import { Logger } from "../logger/logger";
import { isSharedDefaults } from "./sharedDefaults";
import { Menu } from "./Menu";
import type { ReadonlyDependencyGraph } from "./VisibilityManager";
import { sortPathsDeterministically } from "./pathOrdering";

import { resolveKconfigVariableValue, resolveSrctreeRoot } from "./kconfigLexer";

export interface ParsedTreeCacheEntry {

    menus: Menu[];

    externalFiles: string[];

    unwatchedWorkspaceFiles?: string[];

    missingFiles: string[];

    sourceGlobPatterns?: ReadonlyArray<SourceGlobSnapshot>;

    readTimeStamps?: ReadonlyMap<string, string>;

    srctreeRoot?: string;

    envFingerprint: ReadonlyMap<string, string>;

    nodeCount: number;

    workspaceFolder?: string;
}

export interface SourceGlobSnapshot {
    pattern: string;
    matchedFiles: readonly string[];
}

interface StoredEntry {
    mainKconfigFile: string;
    revision: ParsedTreeRevision;
    workspaceFolder?: string;
    menus: Menu[];

    watchedFiles: string[];
    globPatterns: SourceGlobSnapshot[];
    envFingerprint: ReadonlyMap<string, string>;

    srctreeRoot: string;
    nodeCount: number;

    stamps: Promise<Map<string, string>>;

    stability: Promise<boolean>;    /** Monotonic use counter for LRU. Deliberately not a wall-clock time. */
    lastUsedSeq: number;

    sharedDependencyGraph?: ReadonlyDependencyGraph;
}

export const ABSENT_STAMP = "absent";

export function stampOfStat(stat: fs.Stats): string {
    if (!stat.isFile()) {
        return ABSENT_STAMP;
    }
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

export async function sampleFileStamp(filePath: string): Promise<string> {
    try {
        return stampOfStat(await fs.promises.stat(filePath));
    } catch {
        return ABSENT_STAMP;
    }
}

interface IdleEvictClock {

    schedule(callback: () => void, delayMs: number): unknown;
    cancel(handle: unknown): void;
}

const REAL_IDLE_EVICT_CLOCK: IdleEvictClock = {
    schedule(callback: () => void, delayMs: number): unknown {
        const timer = setTimeout(callback, delayMs);

        (timer as unknown as { unref?: () => void }).unref?.();
        return timer;
    },
    cancel(handle: unknown): void {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
};

export interface VerifiedParsedTreeHit {
    revision: ParsedTreeRevision;
    mainKconfigFile: string;
    nodeCount: number;
    sharedDependencyGraph?: ReadonlyDependencyGraph;
    cloneMenus: () => Menu[] | null;
}

export interface ParsedTreeRevision {

    readonly isCurrent: () => boolean;
}

export class ParsedTreeCache {

    private static readonly MAX_TOTAL_NODES = 50000;
    private static readonly STAT_CONCURRENCY = 32;
    private static readonly GLOB_CONCURRENCY = 16;

    private static entries = new Map<string, StoredEntry>();
    private static useCounter = 0;

    private static epoch = 0;

    private static readonly IDLE_EVICT_MS = 5 * 60 * 1000;

    private static idleEvictClock: IdleEvictClock = REAL_IDLE_EVICT_CLOCK;
    private static idleEvictTimer: unknown | undefined;

    public static async get(
        mainKconfigFile: string,
        env?: Record<string, string | undefined>,
        workspaceFolder?: string
    ): Promise<Menu[] | null> {
        const entry = await ParsedTreeCache.validateEntry(mainKconfigFile, env, workspaceFolder);
        if (!entry?.revision.isCurrent()) {
            return null;
        }
        return ParsedTreeCache.cloneMenus(entry.menus);
    }

    public static async verifyHit(
        mainKconfigFile: string,
        env?: Record<string, string | undefined>,
        workspaceFolder?: string
    ): Promise<boolean> {
        return (await ParsedTreeCache.verifyHitWithEntry(mainKconfigFile, env, workspaceFolder)) !== null;
    }

    public static async verifyHitWithEntry(
        mainKconfigFile: string,
        env?: Record<string, string | undefined>,
        workspaceFolder?: string
    ): Promise<VerifiedParsedTreeHit | null> {
        const entry = await ParsedTreeCache.validateEntry(mainKconfigFile, env, workspaceFolder);
        if (!entry?.revision.isCurrent()) {
            return null;
        }
        return {
            revision: entry.revision,
            mainKconfigFile: entry.mainKconfigFile,
            nodeCount: entry.nodeCount,
            sharedDependencyGraph: entry.sharedDependencyGraph,
            cloneMenus: () => entry.revision.isCurrent() ? ParsedTreeCache.cloneMenus(entry.menus) : null,
        };
    }

    public static setDependencyGraph(
        mainKconfigFile: string,
        revision: ParsedTreeRevision,
        graph: ReadonlyDependencyGraph
    ): void {
        const entry = ParsedTreeCache.entries.get(ParsedTreeCache.buildKey(mainKconfigFile));
        if (entry?.revision !== revision || !revision.isCurrent()) {
            return;
        }
        entry.sharedDependencyGraph = graph;
    }

    private static async validateEntry(
        mainKconfigFile: string,
        env?: Record<string, string | undefined>,
        workspaceFolder?: string
    ): Promise<StoredEntry | null> {
        const key = ParsedTreeCache.buildKey(mainKconfigFile);
        const entry = ParsedTreeCache.entries.get(key);
        if (!entry) {
            return null;
        }

        const staleVariable = ParsedTreeCache.findChangedVariable(entry, env);

        if (workspaceFolder === undefined && entry.workspaceFolder !== undefined) {
            Logger.warn(
                `[PARSED_TREE_CACHE] lookup without a workspace folder for an entry that has one ` +
                `(${entry.workspaceFolder}); the workspace base of relative 'srctree' paths is not checked`
            );
        }
        if (!staleVariable && workspaceFolder !== undefined
            && path.normalize(workspaceFolder) !== entry.workspaceFolder) {
            Logger.info(
                () => `[PARSED_TREE_CACHE] workspace folder changed: "${entry.workspaceFolder}" -> "${workspaceFolder}"`
            );
            ParsedTreeCache.evict(key, "workspace folder changed");
            return null;
        }
        if (staleVariable) {
            ParsedTreeCache.evict(key, `variable ${staleVariable} changed`);
            return null;
        }

        const staleFileAndGlob = await Promise.all([
            ParsedTreeCache.findChangedFile(entry),
            ParsedTreeCache.findChangedGlob(entry),
        ]);
        if (!entry.revision.isCurrent()) {

            Logger.info(() => `[PARSED_TREE_CACHE] lookup abandoned, entry changed mid-lookup: ${key}`);
            return null;
        }
        const staleFile = staleFileAndGlob[0];
        const staleGlob = staleFileAndGlob[1];
        if (staleFile) {
            ParsedTreeCache.evict(key, `file changed: ${staleFile}`);
            return null;
        }
        if (staleGlob) {
            ParsedTreeCache.evict(key, `source glob matches changed: ${staleGlob}`);
            return null;
        }

        entry.lastUsedSeq = ++ParsedTreeCache.useCounter;
        ParsedTreeCache.scheduleIdleEviction();
        return entry;
    }

    public static set(
        mainKconfigFile: string,
        entry: ParsedTreeCacheEntry,
        parseEpoch?: number
    ): ParsedTreeRevision | undefined {
        if (!entry || !Array.isArray(entry.menus) || entry.menus.length === 0) {
            return;
        }

        if (parseEpoch !== undefined && parseEpoch !== ParsedTreeCache.epoch) {
            Logger.info(
                () =>
                    `[PARSED_TREE_CACHE] discarding parse result for ${mainKconfigFile}: ` +
                    `the cache was cleared while the parse ran`
            );
            return;
        }

        const key = ParsedTreeCache.buildKey(mainKconfigFile);
        const epoch = ParsedTreeCache.epoch;
        const revision: ParsedTreeRevision = {
            isCurrent: () => ParsedTreeCache.epoch === epoch && ParsedTreeCache.entries.get(key)?.revision === revision,
        };
        const watchedFiles = ParsedTreeCache.normalizeFileList([
            ...(entry.missingFiles || []),
            ...(entry.externalFiles || []),
            ...(entry.unwatchedWorkspaceFiles || []),
        ]);

        const globPatterns: SourceGlobSnapshot[] = (entry.sourceGlobPatterns || [])
            .filter(snapshot => snapshot && snapshot.pattern)
            .map(snapshot => ({
                pattern: snapshot.pattern,
                matchedFiles: ParsedTreeCache.normalizeGlobMatches(snapshot.matchedFiles),
            }));
        const nodeCount = Number.isFinite(entry.nodeCount) && entry.nodeCount > 0
            ? entry.nodeCount
            : ParsedTreeCache.countNodes(entry.menus);

        const stamps = entry.readTimeStamps
            ? ParsedTreeCache.readTimeStampsSnapshot(watchedFiles, entry.readTimeStamps)
            : ParsedTreeCache.collectStamps(watchedFiles);
        const stored: StoredEntry = {
            mainKconfigFile: path.normalize(mainKconfigFile),
            revision,
            workspaceFolder: entry.workspaceFolder !== undefined ? path.normalize(entry.workspaceFolder) : undefined,
            menus: ParsedTreeCache.cloneMenus(entry.menus),
            watchedFiles,
            globPatterns,
            envFingerprint: new Map(entry.envFingerprint || []),

            srctreeRoot:
                entry.srctreeRoot
                ?? resolveSrctreeRoot(
                    entry.workspaceFolder ?? path.dirname(path.normalize(mainKconfigFile)),
                    path.normalize(mainKconfigFile)
                ),
            nodeCount,

            stamps,

            stability:
                watchedFiles.length === 0
                    ? Promise.resolve(true)
                    : stamps.then((snapshot) =>
                          ParsedTreeCache.discardIfStampsMoved(key, stored, snapshot)
                      ),
            lastUsedSeq: ++ParsedTreeCache.useCounter,
        };
        stored.stamps.catch(() => undefined);
        stored.stability.catch(() => undefined);

        ParsedTreeCache.entries.set(key, stored);
        Logger.info(
            () =>
                `[PARSED_TREE_CACHE] stored ${nodeCount} nodes ` +
                `(${watchedFiles.length} watched by stat, ${globPatterns.length} source glob patterns, ` +
                `${stored.envFingerprint.size} variables): ${key}`
        );
        ParsedTreeCache.enforceNodeBudget(key);
        ParsedTreeCache.scheduleIdleEviction();
        return revision;
    }

    public static currentEpoch(): number {
        return ParsedTreeCache.epoch;
    }

    public static clearAll(reason: string): void {

        ParsedTreeCache.epoch += 1;
        if (ParsedTreeCache.idleEvictTimer !== undefined) {
            ParsedTreeCache.idleEvictClock.cancel(ParsedTreeCache.idleEvictTimer);
            ParsedTreeCache.idleEvictTimer = undefined;
        }
        const count = ParsedTreeCache.entries.size;
        if (count === 0) {
            return;
        }
        ParsedTreeCache.entries.clear();
        Logger.info(() => `[PARSED_TREE_CACHE] cleared ${count} entries: ${reason}`);
    }

    public static stats(): { entries: number; totalNodes: number } {
        return {
            entries: ParsedTreeCache.entries.size,
            totalNodes: ParsedTreeCache.totalNodes(),
        };
    }

    private static scheduleIdleEviction(): void {
        if (ParsedTreeCache.idleEvictTimer !== undefined) {
            ParsedTreeCache.idleEvictClock.cancel(ParsedTreeCache.idleEvictTimer);
            ParsedTreeCache.idleEvictTimer = undefined;
        }
        if (ParsedTreeCache.entries.size === 0) {
            return;
        }
        ParsedTreeCache.idleEvictTimer = ParsedTreeCache.idleEvictClock.schedule(() => {
            ParsedTreeCache.idleEvictTimer = undefined;
            if (ParsedTreeCache.entries.size > 0) {
                ParsedTreeCache.clearAll(
                    `idle eviction after ${Math.round(ParsedTreeCache.IDLE_EVICT_MS / 1000)}s without use`
                );
            }
        }, ParsedTreeCache.IDLE_EVICT_MS);
    }

    private static buildKey(mainKconfigFile: string): string {

        return path.normalize(mainKconfigFile);
    }

    private static findChangedVariable(
        entry: StoredEntry,
        currentEnv?: Record<string, string | undefined>
    ): string | null {
        if (entry.envFingerprint.size === 0) {
            return null;
        }

        const env = currentEnv ?? (process.env as Record<string, string | undefined>);
        const workspaceFolder = entry.workspaceFolder ?? path.dirname(entry.mainKconfigFile);
        const srctreeRoot = resolveSrctreeRoot(workspaceFolder, entry.mainKconfigFile, env);

        if (srctreeRoot !== entry.srctreeRoot) {
            Logger.info(
                () => `[PARSED_TREE_CACHE] srctree root changed: "${entry.srctreeRoot}" -> "${srctreeRoot}"`
            );
            return "srctree";
        }

        for (const [name, expected] of entry.envFingerprint) {

            const resolution = resolveKconfigVariableValue(name, srctreeRoot, null, env);

            const current = resolution ? resolution.value : "";
            if (current !== expected) {
                Logger.info(
                    () => `[PARSED_TREE_CACHE] variable ${name} changed: "${expected}" -> "${current}"`
                );
                return name;
            }
        }
        return null;
    }

    private static async findChangedFile(entry: StoredEntry): Promise<string | null> {
        if (entry.watchedFiles.length === 0) {
            return null;
        }

        let recorded: Map<string, string>;
        try {
            recorded = await entry.stamps;
        } catch (error) {
            Logger.debug(() => `[PARSED_TREE_CACHE] stamp snapshot unavailable: ${String(error)}`);
            return entry.watchedFiles[0];
        }

        if (ParsedTreeCache.collectStamps === ParsedTreeCache.defaultCollectStamps) {
            const changed = await ParsedTreeCache.findFirstChangedStamp(
                entry.watchedFiles,
                recorded,
                () => entry.revision.isCurrent()
            );
            if (changed) {
                Logger.info(
                    () => `[PARSED_TREE_CACHE] ${changed.filePath} changed: ${changed.before ?? "?"} -> ${changed.now}`
                );
                return changed.filePath;
            }
            return null;
        }

        const current = await ParsedTreeCache.collectStamps(entry.watchedFiles);
        for (const filePath of entry.watchedFiles) {
            const before = recorded.get(filePath);
            const now = current.get(filePath);
            if (before !== now) {
                Logger.info(
                    () => `[PARSED_TREE_CACHE] ${filePath} changed: ${before ?? "?"} -> ${now ?? "?"}`
                );
                return filePath;
            }
        }
        return null;
    }

    private static async discardIfStampsMoved(
        key: string,
        stored: StoredEntry,
        snapshot: Map<string, string>
    ): Promise<boolean> {
        if (ParsedTreeCache.entries.get(key) !== stored) {

            return true;
        }

        if (ParsedTreeCache.collectStamps === ParsedTreeCache.defaultCollectStamps) {
            const changed = await ParsedTreeCache.findFirstChangedStamp(
                stored.watchedFiles,
                snapshot,
                () => ParsedTreeCache.entries.get(key) === stored
            );
            if (changed) {
                if (ParsedTreeCache.entries.get(key) === stored) {
                    ParsedTreeCache.entries.delete(key);
                    Logger.warn(
                        `[PARSED_TREE_CACHE] discarded cache for ${key}: ${changed.filePath} ` +
                            `changed (${changed.before ?? "?"} -> ${changed.now}) ` +
                            `while the parse result was being stored`
                    );
                }
                return false;
            }
            return true;
        }

        const resampled = await ParsedTreeCache.collectStamps(stored.watchedFiles);
        for (const filePath of stored.watchedFiles) {
            if (snapshot.get(filePath) !== resampled.get(filePath)) {
                if (ParsedTreeCache.entries.get(key) === stored) {
                    ParsedTreeCache.entries.delete(key);
                    Logger.warn(
                        `[PARSED_TREE_CACHE] discarded cache for ${key}: ${filePath} ` +
                            `changed (${snapshot.get(filePath) ?? "?"} -> ${resampled.get(filePath) ?? "?"}) ` +
                            `while the parse result was being stored`
                    );
                }
                return false;
            }
        }
        return true;
    }

    private static async findFirstChangedStamp(
        files: string[],
        expected: ReadonlyMap<string, string>,
        shouldContinue?: () => boolean
    ): Promise<{ filePath: string; before: string | undefined; now: string } | null> {
        if (files.length === 0) {
            return null;
        }

        const limit = Math.max(1, Math.min(ParsedTreeCache.STAT_CONCURRENCY, files.length));
        let cursor = 0;
        let changed: { filePath: string; before: string | undefined; now: string } | null = null;

        const worker = async (): Promise<void> => {
            while (changed === null && (!shouldContinue || shouldContinue())) {
                const index = cursor++;
                if (index >= files.length) {
                    return;
                }
                const filePath = files[index];
                const now = await ParsedTreeCache.stampOf(filePath);
                if (changed !== null || (shouldContinue && !shouldContinue())) {
                    return;
                }
                const before = expected.get(filePath);
                if (before !== now) {
                    changed = { filePath, before, now };
                    return;
                }
            }
        };

        await Promise.all(Array.from({ length: limit }, () => worker()));
        return changed;
    }

    private static async findChangedGlob(entry: StoredEntry): Promise<string | null> {
        const patterns = entry.globPatterns;
        if (patterns.length === 0) {
            return null;
        }

        const limit = Math.max(1, Math.min(ParsedTreeCache.GLOB_CONCURRENCY, patterns.length));
        let cursor = 0;
        let changedPattern: string | null = null;

        const worker = async (): Promise<void> => {
            while (changedPattern === null) {
                const index = cursor++;
                if (index >= patterns.length) {
                    return;
                }
                const snapshot = patterns[index];
                let current: string[];
                try {
                    current = ParsedTreeCache.normalizeGlobMatches(
                        await glob(snapshot.pattern, { nodir: true })
                    );
                } catch (error) {
                    Logger.debug(
                        () => `[PARSED_TREE_CACHE] re-glob failed for ${snapshot.pattern}: ${String(error)}`
                    );

                    if (changedPattern === null) {
                        changedPattern = snapshot.pattern;
                    }
                    return;
                }
                const recorded = snapshot.matchedFiles;
                if (
                    recorded.length !== current.length ||
                    recorded.some((filePath, idx) => filePath !== current[idx])
                ) {
                    Logger.info(
                        () =>
                            `[PARSED_TREE_CACHE] source glob ${snapshot.pattern} now matches ` +
                            `${current.length} files (was ${recorded.length})`
                    );
                    if (changedPattern === null) {
                        changedPattern = snapshot.pattern;
                    }
                    return;
                }
            }
        };

        await Promise.all(Array.from({ length: limit }, () => worker()));
        return changedPattern;
    }

    private static normalizeGlobMatches(files: readonly string[]): string[] {

        const sorted = sortPathsDeterministically(files.map(filePath => path.normalize(filePath)));
        const seen = new Set<string>();
        const deduped: string[] = [];
        for (const filePath of sorted) {
            if (seen.has(filePath)) {
                continue;
            }
            seen.add(filePath);
            deduped.push(filePath);
        }
        return deduped;
    }

    private static async readTimeStampsSnapshot(
        watchedFiles: string[],
        readTimeStamps: ReadonlyMap<string, string>
    ): Promise<Map<string, string>> {
        const stamps = new Map<string, string>();
        const uncovered: string[] = [];
        for (const filePath of watchedFiles) {
            const stamp = readTimeStamps.get(filePath);
            if (stamp === undefined) {
                uncovered.push(filePath);
            } else {
                stamps.set(filePath, stamp);
            }
        }
        if (uncovered.length > 0) {
            const fallback = await ParsedTreeCache.collectStamps(uncovered);
            for (const [filePath, stamp] of fallback) {
                stamps.set(filePath, stamp);
            }
        }
        return stamps;
    }

    private static async collectStamps(files: string[]): Promise<Map<string, string>> {
        const stamps = new Map<string, string>();
        if (files.length === 0) {
            return stamps;
        }

        const limit = Math.max(1, Math.min(ParsedTreeCache.STAT_CONCURRENCY, files.length));
        let cursor = 0;
        const worker = async (): Promise<void> => {
            for (let index = cursor++; index < files.length; index = cursor++) {
                const filePath = files[index];
                stamps.set(filePath, await ParsedTreeCache.stampOf(filePath));
            }
        };
        await Promise.all(Array.from({ length: limit }, () => worker()));
        return stamps;
    }

    private static readonly defaultCollectStamps = ParsedTreeCache.collectStamps;

    private static async stampOf(filePath: string): Promise<string> {
        return sampleFileStamp(filePath);
    }

    private static enforceNodeBudget(protectedKey: string): void {
        let total = ParsedTreeCache.totalNodes();
        if (total <= ParsedTreeCache.MAX_TOTAL_NODES) {
            return;
        }

        const victims = Array.from(ParsedTreeCache.entries.entries())
            .filter(([key]) => key !== protectedKey)
            .sort((a, b) => a[1].lastUsedSeq - b[1].lastUsedSeq);

        for (const [key, victim] of victims) {
            if (total <= ParsedTreeCache.MAX_TOTAL_NODES) {
                break;
            }
            ParsedTreeCache.entries.delete(key);
            total -= victim.nodeCount;
            Logger.info(
                () => `[PARSED_TREE_CACHE] evicted ${victim.nodeCount} nodes (LRU, over node budget): ${key}`
            );
        }

        if (total > ParsedTreeCache.MAX_TOTAL_NODES) {
            Logger.warn(
                `[PARSED_TREE_CACHE] single tree of ${total} nodes exceeds the ${ParsedTreeCache.MAX_TOTAL_NODES}-node budget; keeping it anyway`
            );
        }
    }

    private static totalNodes(): number {
        let total = 0;
        for (const entry of ParsedTreeCache.entries.values()) {
            total += entry.nodeCount;
        }
        return total;
    }

    private static evict(key: string, reason: string): void {
        ParsedTreeCache.entries.delete(key);
        Logger.info(() => `[PARSED_TREE_CACHE] invalidated ${key}: ${reason}`);
    }

    private static normalizeFileList(files: string[]): string[] {
        const seen = new Set<string>();
        for (const filePath of files) {
            if (!filePath) {
                continue;
            }
            seen.add(path.normalize(filePath));
        }
        return Array.from(seen);
    }

    public static cloneMenus(menus: Menu[]): Menu[] {
        if (menus.length === 0) {
            return [];
        }

        const clonedRoots: Menu[] = new Array(menus.length);
        const stack: Array<{ src: Menu; target: Menu[]; index: number }> = [];

        for (let i = menus.length - 1; i >= 0; i--) {
            stack.push({ src: menus[i], target: clonedRoots, index: i });
        }

        while (stack.length > 0) {
            const frame = stack.pop();
            if (!frame) {
                continue;
            }
            const src = frame.src;
            if (!src || typeof src !== "object") {
                frame.target[frame.index] = src;
                continue;
            }

            const srcChildren = src.children;
            let dstChildren: Menu[] | undefined;
            if (Array.isArray(srcChildren)) {
                dstChildren = srcChildren.length === 0 ? [] : new Array(srcChildren.length);
                for (let i = srcChildren.length - 1; i >= 0; i--) {
                    stack.push({ src: srcChildren[i], target: dstChildren, index: i });
                }
            }

            frame.target[frame.index] = ParsedTreeCache.cloneMenuNode(src, dstChildren);
        }

        return clonedRoots;
    }

    private static cloneMenuNode(src: Menu, dstChildren: Menu[] | undefined): Menu {
        const val = src.value;
        if (
            dstChildren !== undefined &&
            src.id !== undefined &&
            src.name !== undefined &&
            src.title !== undefined &&
            src.type !== undefined &&
            src.help !== undefined &&
            src.dependsOn !== undefined &&
            src.isMenuconfig !== undefined &&
            src.hasPrompt !== undefined &&
            src.isVisible !== undefined &&
            src.isCollapsed !== undefined &&
            val !== undefined &&
            typeof val !== "function" &&
            typeof val !== "symbol" &&
            Array.isArray(src.range) &&
            Array.isArray(src.select) &&
            Array.isArray(src.selectedBy)
        ) {
            const dst: Menu = {
                children: dstChildren,
                help: src.help,
                id: src.id,
                name: src.name,
                range: src.range.length === 0
                    ? []
                    : (ParsedTreeCache.clonePrimitiveArray(src.range) as Menu["range"]),
                title: src.title,
                type: src.type,
                isVisible: src.isVisible,
                isCollapsed: src.isCollapsed,
                value: val !== null && typeof val === "object"
                    ? ParsedTreeCache.cloneJsonValue(val)
                    : val,
                dependsOn: src.dependsOn,
                isMenuconfig: src.isMenuconfig,
                hasPrompt: src.hasPrompt,
                select: src.select.length === 0
                    ? []
                    : (ParsedTreeCache.clonePrimitiveArray(src.select) as string[]),
                selectedBy: src.selectedBy.length === 0
                    ? []
                    : (ParsedTreeCache.clonePrimitiveArray(src.selectedBy) as string[]),
            };

            if (src.defaults !== undefined) {
                dst.defaults = isSharedDefaults(src.defaults)
                    ? src.defaults
                    : Array.isArray(src.defaults)
                        ? (ParsedTreeCache.cloneDefaultsArray(src.defaults) as Menu["defaults"])
                        : (ParsedTreeCache.cloneJsonValue(src.defaults) as Menu["defaults"]);
            }
            if (src.ranges !== undefined) {
                dst.ranges = Array.isArray(src.ranges)
                    ? (ParsedTreeCache.cloneRangesArray(src.ranges) as Menu["ranges"])
                    : (ParsedTreeCache.cloneJsonValue(src.ranges) as Menu["ranges"]);
            }
            if (src.declaredTypeExplicitly !== undefined) { dst.declaredTypeExplicitly = src.declaredTypeExplicitly; }
            if (src.promptCondition !== undefined) { dst.promptCondition = src.promptCondition; }
            if (src.visibility !== undefined) { dst.visibility = src.visibility; }
            if (src.selectConditions !== undefined) {
                dst.selectConditions =
                    src.selectConditions !== null &&
                    typeof src.selectConditions === "object" &&
                    !Array.isArray(src.selectConditions)
                        ? (ParsedTreeCache.cloneFlatRecord(src.selectConditions as Record<string, unknown>) as Menu["selectConditions"])
                        : (ParsedTreeCache.cloneJsonValue(src.selectConditions) as Menu["selectConditions"]);
            }
            if (src.isReadonly !== undefined) { dst.isReadonly = src.isReadonly; }
            if (src.readonlyReason !== undefined) { dst.readonlyReason = src.readonlyReason; }
            if (src.autoSelectedValue !== undefined) { dst.autoSelectedValue = src.autoSelectedValue; }
            if (src.autoSelectedPreviousValue !== undefined) { dst.autoSelectedPreviousValue = src.autoSelectedPreviousValue; }
            if (src.autoSelectedPreviousWasDefault !== undefined) { dst.autoSelectedPreviousWasDefault = src.autoSelectedPreviousWasDefault; }
            if (src.isDefaultValue !== undefined) { dst.isDefaultValue = src.isDefaultValue; }
            if (src.sourceFiles !== undefined) {
                dst.sourceFiles = Array.isArray(src.sourceFiles)
                    ? (src.sourceFiles.length === 0 ? [] : (ParsedTreeCache.clonePrimitiveArray(src.sourceFiles) as string[]))
                    : (ParsedTreeCache.cloneJsonValue(src.sourceFiles) as string[]);
            }
            if (src.sourceFile !== undefined) { dst.sourceFile = src.sourceFile; }
            if (src.indentLevel !== undefined) { dst.indentLevel = src.indentLevel; }
            if (src.shouldIndentChildren !== undefined) { dst.shouldIndentChildren = src.shouldIndentChildren; }
            if (src.isImplicitContainer !== undefined) { dst.isImplicitContainer = src.isImplicitContainer; }
            if (src.isContainerVisible !== undefined) { dst.isContainerVisible = src.isContainerVisible; }
            if (src.isOptional !== undefined) { dst.isOptional = src.isOptional; }
            if (src.choiceType !== undefined) { dst.choiceType = src.choiceType; }
            if (src.optionEnvVar !== undefined) { dst.optionEnvVar = src.optionEnvVar; }
            if (src.optionDefconfigList !== undefined) { dst.optionDefconfigList = src.optionDefconfigList; }
            if (src.optionModules !== undefined) { dst.optionModules = src.optionModules; }
            if (src.optionAllnoconfigY !== undefined) { dst.optionAllnoconfigY = src.optionAllnoconfigY; }
            if (src.implies !== undefined) {
                dst.implies = Array.isArray(src.implies)
                    ? (src.implies.length === 0 ? [] : (ParsedTreeCache.clonePrimitiveArray(src.implies) as string[]))
                    : (ParsedTreeCache.cloneJsonValue(src.implies) as string[]);
            }
            if (src.implyConditions !== undefined) {
                dst.implyConditions =
                    src.implyConditions !== null &&
                    typeof src.implyConditions === "object" &&
                    !Array.isArray(src.implyConditions)
                        ? (ParsedTreeCache.cloneFlatRecord(src.implyConditions as Record<string, unknown>) as Menu["implyConditions"])
                        : (ParsedTreeCache.cloneJsonValue(src.implyConditions) as Menu["implyConditions"]);
            }
            if (src.autoImpliedValue !== undefined) { dst.autoImpliedValue = src.autoImpliedValue; }
            if (src.allowedTristateValues !== undefined) {
                dst.allowedTristateValues = Array.isArray(src.allowedTristateValues)
                    ? (src.allowedTristateValues.length === 0
                        ? []
                        : (ParsedTreeCache.clonePrimitiveArray(src.allowedTristateValues) as Menu["allowedTristateValues"]))
                    : (ParsedTreeCache.cloneJsonValue(src.allowedTristateValues) as Menu["allowedTristateValues"]);
            }
            if (src.isMainMenu !== undefined) { dst.isMainMenu = src.isMainMenu; }
            if (src.linenr !== undefined) { dst.linenr = src.linenr; }
            if (src.menuPath !== undefined) { dst.menuPath = src.menuPath; }
            if (src.directDepValue !== undefined) { dst.directDepValue = src.directDepValue; }
            if (src.directDepExpr !== undefined) { dst.directDepExpr = src.directDepExpr; }
            if (src.prompt !== undefined) { dst.prompt = src.prompt; }
            if (src.selectInfo !== undefined) { dst.selectInfo = src.selectInfo; }
            if (src.selectedByInfo !== undefined) { dst.selectedByInfo = src.selectedByInfo; }
            if (src.implyInfo !== undefined) { dst.implyInfo = src.implyInfo; }
            return dst;
        }

        return ParsedTreeCache.cloneMenuNodeGeneric(src, dstChildren);
    }

    private static cloneMenuNodeGeneric(src: Menu, dstChildren: Menu[] | undefined): Menu {
        const dst = {} as Record<string, unknown>;
        const srcRecord = src as unknown as Record<string, unknown>;

        for (const key in srcRecord) {
            if (!Object.prototype.hasOwnProperty.call(srcRecord, key) || key === "children") {
                continue;
            }
            const val = srcRecord[key];
            if (val === undefined || typeof val === "function" || typeof val === "symbol") {
                continue;
            }
            if (val === null || typeof val !== "object") {
                dst[key] = val;
                continue;
            }
            if (key === "defaults") {
                dst[key] = isSharedDefaults(val)
                    ? val
                    : Array.isArray(val)
                        ? ParsedTreeCache.cloneDefaultsArray(val)
                        : ParsedTreeCache.cloneJsonValue(val);
                continue;
            }
            if (
                key === "range" ||
                key === "select" ||
                key === "selectedBy" ||
                key === "implies" ||
                key === "sourceFiles" ||
                key === "allowedTristateValues"
            ) {
                dst[key] = Array.isArray(val)
                    ? ParsedTreeCache.clonePrimitiveArray(val)
                    : ParsedTreeCache.cloneJsonValue(val);
                continue;
            }
            if (key === "ranges") {
                dst[key] = Array.isArray(val)
                    ? ParsedTreeCache.cloneRangesArray(val)
                    : ParsedTreeCache.cloneJsonValue(val);
                continue;
            }
            if (key === "selectConditions" || key === "implyConditions") {
                dst[key] = !Array.isArray(val)
                    ? ParsedTreeCache.cloneFlatRecord(val as Record<string, unknown>)
                    : ParsedTreeCache.cloneJsonValue(val);
                continue;
            }
            dst[key] = ParsedTreeCache.cloneJsonValue(val);
        }

        if (dstChildren !== undefined) {
            dst.children = dstChildren;
        }
        return dst as unknown as Menu;
    }

    private static clonePrimitiveArray(val: unknown[]): unknown[] {
        const len = val.length;
        if (len === 0) {
            return [];
        }
        const arr = new Array(len);
        for (let i = 0; i < len; i++) {
            const item = val[i];
            if (item === undefined || typeof item === "function" || typeof item === "symbol") {
                arr[i] = null;
            } else if (item !== null && typeof item === "object") {
                arr[i] = ParsedTreeCache.cloneJsonValue(item);
            } else {
                arr[i] = item;
            }
        }
        return arr;
    }

    private static cloneDefaultsArray(val: unknown[]): unknown[] {
        const len = val.length;
        if (len === 0) {
            return [];
        }
        const arr = new Array(len);
        for (let i = 0; i < len; i++) {
            const item = val[i];
            if (item === null || typeof item !== "object" || Array.isArray(item)) {
                arr[i] = item === undefined || typeof item === "function" || typeof item === "symbol"
                    ? null
                    : ParsedTreeCache.cloneJsonValue(item);
                continue;
            }
            const entry = item as Record<string, unknown>;
            const value = entry.value;
            const condition = entry.condition;

            if (
                (value === null || typeof value !== "object") &&
                (condition === undefined || typeof condition === "string")
            ) {
                const hasValueProp = Object.prototype.hasOwnProperty.call(entry, "value");
                const hasCondProp = Object.prototype.hasOwnProperty.call(entry, "condition");
                const expectedKeys = (hasValueProp ? 1 : 0) + (hasCondProp ? 1 : 0);
                if (Object.keys(entry).length > expectedKeys) {
                    arr[i] = ParsedTreeCache.cloneJsonValue(entry);
                } else if (value !== undefined && typeof value !== "function" && typeof value !== "symbol") {
                    arr[i] = condition !== undefined ? { value, condition } : { value };
                } else {
                    arr[i] = condition !== undefined ? { condition } : {};
                }
            } else {
                arr[i] = ParsedTreeCache.cloneJsonValue(entry);
            }
        }
        return arr;
    }

    private static cloneRangesArray(val: unknown[]): unknown[] {
        const len = val.length;
        if (len === 0) {
            return [];
        }
        const arr = new Array(len);
        for (let i = 0; i < len; i++) {
            const item = val[i];
            if (item === null || typeof item !== "object" || Array.isArray(item)) {
                arr[i] = item === undefined || typeof item === "function" || typeof item === "symbol"
                    ? null
                    : ParsedTreeCache.cloneJsonValue(item);
                continue;
            }
            arr[i] = ParsedTreeCache.cloneFlatRecord(item as Record<string, unknown>);
        }
        return arr;
    }

    private static cloneFlatRecord(src: Record<string, unknown>): Record<string, unknown> {
        const dst: Record<string, unknown> = {};
        for (const key in src) {
            if (!Object.prototype.hasOwnProperty.call(src, key)) {
                continue;
            }
            const prop = src[key];
            if (prop === undefined || typeof prop === "function" || typeof prop === "symbol") {
                continue;
            }
            dst[key] = prop !== null && typeof prop === "object"
                ? ParsedTreeCache.cloneJsonValue(prop)
                : prop;
        }
        return dst;
    }

    private static cloneJsonValue(val: unknown): unknown {
        if (val === null || typeof val !== "object") {
            return val;
        }
        if (Array.isArray(val)) {
            if (val.length === 0) {
                return [];
            }
            const arr = new Array(val.length);
            for (let i = 0; i < val.length; i++) {
                const item = val[i];
                arr[i] =
                    item === undefined || typeof item === "function" || typeof item === "symbol"
                        ? null
                        : ParsedTreeCache.cloneJsonValue(item);
            }
            return arr;
        }
        return ParsedTreeCache.cloneFlatRecord(val as Record<string, unknown>);
    }

    private static countNodes(menus: Menu[]): number {
        let count = 0;
        const stack: Menu[] = [...menus];
        while (stack.length > 0) {
            const menu = stack.pop();
            if (!menu) {
                continue;
            }
            count += 1;
            const children = menu.children;
            if (children && children.length > 0) {
                for (let i = 0; i < children.length; i++) {
                    stack.push(children[i]);
                }
            }
        }
        return count;
    }
}
