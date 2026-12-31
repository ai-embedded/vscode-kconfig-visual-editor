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

import { EventEmitter } from "events";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import * as fs from "fs";
import { Menu, menuType } from "./Menu";
import { formatRangeBound, parseSymbolValueLiteral, RangeBound } from "./rangeBounds";
import { KconfigMenuLoader, KconfigParsePhaseMetrics } from "./KconfigMenuLoader";
import { ABSENT_STAMP, ParsedTreeCache, stampOfStat, VerifiedParsedTreeHit } from "./ParsedTreeCache";
import { ConvergedStateCache } from "./ConvergedStateCache";
import { createMenuDetailPayload, MenuDetailPayload } from "./MenuTransferSerializer";
import { walkMenus } from "./menuTreeWalk";
import { Logger } from "../logger/logger";
import { VisibilityManager, VisibilityPhaseMetrics } from "./VisibilityManager";
import { KconfigWriter, SymbolAssignment } from "./KconfigWriter";
import { unescapeKconfigString } from "./KconfigParser";
import { collectUnknownBlocks, UnknownBlock } from "./configLineMerge";
import type { SdkEnvironment } from "../sdk/types";
import { resolveBuildDir } from "../sdk/fsProbe";
import { isZephyrStaticFallback, readSysbuildDefaultDomain } from "../sdk/zephyr";
import { hasRtThreadProjectMarkers } from "../rtthread/pkgsDirResolver";

const PRJ_CONF_ASSIGN_RE = /^CONFIG_([^=\s]+)=(.*)$/;
const PRJ_CONF_NOT_SET_RE = /^#\s*CONFIG_([^\s]+)\s+is\s+not\s+set\s*$/;

function splitConfigValueAndComment(rawValue: string): { value: string; trailingComment: string } {
    let inQuotes = false;
    for (let i = 0; i < rawValue.length; i += 1) {
        const ch = rawValue[i];
        if (ch === "\\" && inQuotes) {
            i += 1;
            continue;
        }
        if (ch === '"') {
            inQuotes = !inQuotes;
            continue;
        }
        if (ch === "#" && !inQuotes) {
            const valuePart = rawValue.slice(0, i);
            const trimmedValue = valuePart.trimEnd();
            const trailingComment = rawValue.slice(trimmedValue.length);
            return { value: trimmedValue, trailingComment };
        }
    }
    return { value: rawValue.trimEnd(), trailingComment: "" };
}

export function extractConfigAssignments(content: string): Map<string, string> {
    const map = new Map<string, string>();
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) {
            continue;
        }
        const assignMatch = PRJ_CONF_ASSIGN_RE.exec(line);
        if (assignMatch) {
            const { value } = splitConfigValueAndComment(assignMatch[2]);
            map.set(assignMatch[1], `CONFIG_${assignMatch[1]}=${value}`);
            continue;
        }
        const notSetMatch = PRJ_CONF_NOT_SET_RE.exec(line);
        if (notSetMatch) {
            map.set(notSetMatch[1], `# CONFIG_${notSetMatch[1]} is not set`);
        }
    }
    return map;
}

export function mergePrjConfDelta(
    existingPrjConf: string,
    previousConfigContent: string,
    nextConfigContent: string
): string {
    const prevMap = extractConfigAssignments(previousConfigContent);
    const nextMap = extractConfigAssignments(nextConfigContent);

    const changed = new Map<string, string>();
    for (const [symbol, nextLine] of nextMap.entries()) {
        if (prevMap.get(symbol) !== nextLine) {
            changed.set(symbol, nextLine);
        }
    }
    for (const symbol of prevMap.keys()) {
        if (!nextMap.has(symbol)) {
            changed.set(symbol, `# CONFIG_${symbol} is not set`);
        }
    }

    if (changed.size === 0) {
        return existingPrjConf;
    }

    const eol = existingPrjConf.includes("\r\n") ? "\r\n" : "\n";
    const hasTrailingNewline = existingPrjConf.endsWith("\n");
    const lines = existingPrjConf.split(/\r?\n/);
    if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
    }

    const applied = new Set<string>();
    const outLines: string[] = [];

    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        let symbol: string | undefined;
        const assignMatch = PRJ_CONF_ASSIGN_RE.exec(trimmed);
        if (assignMatch) {
            symbol = assignMatch[1];
        } else {
            const notSetMatch = PRJ_CONF_NOT_SET_RE.exec(trimmed);
            if (notSetMatch) {
                symbol = notSetMatch[1];
            }
        }

        if (symbol !== undefined && changed.has(symbol)) {
            const replacement = changed.get(symbol)!;
            const parsedAssign = assignMatch ? splitConfigValueAndComment(assignMatch[2]) : undefined;
            const trailingComment = parsedAssign?.trailingComment ?? "";
            if (
                assignMatch &&
                parsedAssign?.value === "n" &&
                replacement === `# CONFIG_${symbol} is not set`
            ) {
                outLines.push(`CONFIG_${symbol}=n${trailingComment}`);
            } else if (
                replacement === `# CONFIG_${symbol} is not set` &&
                trimmed.startsWith(`CONFIG_${symbol}=`) &&
                !prevMap.has(symbol)
            ) {
                outLines.push(rawLine);
            } else {
                const nextLine = replacement === `# CONFIG_${symbol} is not set` && assignMatch
                    ? `CONFIG_${symbol}=n`
                    : replacement;
                outLines.push(`${nextLine}${trailingComment}`);
            }
            applied.add(symbol);
        } else {
            outLines.push(rawLine);
        }
    }

    for (const [symbol, nextLine] of changed.entries()) {
        if (applied.has(symbol) || !nextMap.has(symbol)) {
            continue;
        }
        const notSetMatch = PRJ_CONF_NOT_SET_RE.exec(nextLine);
        outLines.push(notSetMatch ? `CONFIG_${notSetMatch[1]}=n` : nextLine);
    }

    const joined = outLines.join(eol);
    return hasTrailingNewline || existingPrjConf.length > 0 ? joined + eol : joined;
}

interface KconfigServerOptions {
    workspaceFolder: vscode.Uri;
    kconfigFile: string;
    configFile?: string;

    sdkEnv?: SdkEnvironment;

    prewarmSdkKind?: "zephyr" | "esp-idf" | "rt-thread";
}

export interface KconfigValue {
    name: string;
    value: string | number | boolean;
    type: menuType;
}

export interface KconfigServerStartupMetrics {

    loadMenusMs: number;

    parse: KconfigParsePhaseMetrics;

    saveDefaultValuesMs: number;

    rebuildMenuCachesFirstMs: number;

    rebuildMenuCachesSecondMs: number;

    rebuildMenuCachesTotalMs: number;

    loadConfigValuesMs: number;

    visibilityInitMs: number;

    forceTopLevelVisibleMs: number;

    totalMs: number;

    verifyHitMs?: number;

    convergedCacheLookupMs?: number;

    convergedCacheHit?: boolean;

    convergedCacheSaveMs?: number;

    visibilitySubPhases?: VisibilityPhaseMetrics;
}

const EMPTY_STRING_ARRAY: readonly string[] = Object.freeze([]);
const EMPTY_RANGE_ARRAY: readonly RangeBound[] = Object.freeze([]);

interface MenuStateSnapshot {
    type: menuType;
    value: any;
    isVisible?: boolean;
    isContainerVisible?: boolean;
    isReadonly?: boolean;
    readonlyReason?: string;
    selectedBy?: readonly string[];
    autoSelectedValue?: boolean | 'y' | 'm';
    autoImpliedValue?: 'y' | 'm' | boolean;

    allowedTristateValues?: Array<'n' | 'm' | 'y'>;

    range?: readonly RangeBound[];
}

interface MenuDeltaChange {
    id: string;
    isVisible?: boolean;
    isContainerVisible?: boolean;
    isReadonly?: boolean;

    readonlyReason?: string | null;
    selectedBy?: string[] | null;
    autoSelectedValue?: boolean | 'y' | 'm' | null;
    autoImpliedValue?: 'y' | 'm' | boolean | null;
    allowedTristateValues?: Array<'n' | 'm' | 'y'> | null;

    range?: RangeBound[] | null;
    value?: any;
}

export class KconfigServer extends EventEmitter {
    private static instance: KconfigServer | null = null;

    private kconfigMenus: Menu[] = [];
    private defaultValues: Map<string, any> = new Map();
    private defaultValuesCollected = false;
    private workspaceFolder: vscode.Uri;
    private kconfigFile: string;
    private configFile: string;

    private sdkEnv?: SdkEnvironment;

    private unknownConfigBlocks: UnknownBlock[] = [];
    private unsavedChanges: boolean = false;

    private loadedConfigBaseline: string | null = null;

    private configFileIsUtf8: boolean | null = null;
    private visibilityManager: VisibilityManager;
    private kconfigWriter: KconfigWriter;
    private menuIndex: Map<string, Menu> = new Map();
    private menuNameIndex: Map<string, Menu[]> = new Map();
    private choiceMenus: Menu[] = [];
    private choiceParentByChildId: Map<string, Menu> = new Map();
    private menuParentByChildId: Map<string, string | null> = new Map();
    private menuStateCache: Map<string, MenuStateSnapshot> = new Map();
    private startupMetrics: KconfigServerStartupMetrics | null = null;
    private pendingConvergedSaveGeneration = 0;
    private deferredConvergedSaveTimer: ReturnType<typeof setTimeout> | null = null;
    private disposed = false;
    private reinitTail: Promise<void> = Promise.resolve();
    private activeReinitCount = 0;
    private lastSaveResult: { savedPrjConfPath: string | null; buildConfigOnlyWarning?: string } | null = null;
    private deferredUpdates: Menu[] = [];

    constructor(options: KconfigServerOptions) {
        super();
        this.workspaceFolder = options.workspaceFolder;
        this.kconfigFile = options.kconfigFile;
        this.sdkEnv = options.sdkEnv;
        this.prewarmSdkKind = options.prewarmSdkKind;

        if (options.configFile) {
            this.configFile = options.configFile;
        } else if (options.sdkEnv?.configFile) {
            this.configFile = options.sdkEnv.configFile;
        } else {
            const kconfigDir = path.dirname(options.kconfigFile);
            this.configFile = path.join(kconfigDir, ".config");
        }

        this.visibilityManager = new VisibilityManager();

        this.kconfigWriter = new KconfigWriter(
            this.defaultValues,
            this.visibilityManager.getEvaluator(),
            () => this.ensureDefaultValuesCollected()
        );
    }

    private static preparing?: {
        server: KconfigServer;
        epoch: number;
        done: Promise<void>;
        cancel: () => void;
    };

    public static cancelPrewarm(): void {
        const pending = this.preparing;
        this.preparing = undefined;
        pending?.cancel();
    }

    private readonly prewarmSdkKind?: "zephyr" | "esp-idf" | "rt-thread";

    private static resolvePrewarmSdkKind(options: Pick<KconfigServerOptions, "sdkEnv" | "prewarmSdkKind">): "zephyr" | "esp-idf" | "rt-thread" | undefined {
        if (options.prewarmSdkKind) {
            return options.prewarmSdkKind;
        }
        if (options.sdkEnv?.kind === "zephyr" || options.sdkEnv?.kind === "esp-idf") {
            return options.sdkEnv.kind;
        }
        return undefined;
    }

    private static matchingPrewarm(server: KconfigServer): Promise<void> | undefined {
        const pending = this.preparing;
        if (!pending) {
            return;
        }
        const serverKind = this.resolvePrewarmSdkKind({ sdkEnv: server.sdkEnv, prewarmSdkKind: server.prewarmSdkKind });
        if (pending.epoch === ParsedTreeCache.currentEpoch()
            && serverKind !== undefined
            && pending.server.prewarmSdkKind === serverKind
            && pending.server.workspaceFolder.fsPath === server.workspaceFolder.fsPath
            && pending.server.kconfigFile === server.kconfigFile
            && pending.server.configFile === server.configFile) {
            return pending.done;
        }
        this.cancelPrewarm();
        return undefined;
    }

    public static async prewarm(options: KconfigServerOptions): Promise<void> {
        const prewarmKind = this.resolvePrewarmSdkKind(options);
        if (this.instance || !prewarmKind) {
            return;
        }
        const server = new KconfigServer({ ...options, prewarmSdkKind: prewarmKind });
        const existing = this.matchingPrewarm(server);
        if (existing) {
            return existing;
        }
        const epoch = ParsedTreeCache.currentEpoch();

        let cancel!: () => void;
        const cancelled = new Promise<void>(resolve => { cancel = resolve; });
        const work = server.start(true).catch(error => {
            Logger.warn(() => `[KCONFIG_SERVER] SDK 预热 (${prewarmKind}) 失败，打开时重试：${error}`);
        }).finally(() => {
            server.dispose();
            if (this.preparing?.server === server) {
                this.preparing = undefined;
            }
        });
        const done = Promise.race([work, cancelled]);
        this.preparing = { server, epoch, done, cancel };
        return done;
    }

    public static async init(options: KconfigServerOptions): Promise<KconfigServer> {
        if (KconfigServer.instance) {
            KconfigServer.instance.dispose();
        }

        const server = new KconfigServer(options);
        KconfigServer.instance = server;
        try {
            const pending = this.matchingPrewarm(server);
            if (pending) {
                await pending;
                if (this.instance !== server) {
                    throw new Error("Kconfig 会话已关闭或已切换目标");
                }
            }
            await server.start();
        } catch (error) {

            server.dispose();
            throw error;
        }
        return server;
    }

    public static getInstance(): KconfigServer | null {

        const server = KconfigServer.instance;
        return server?.startupMetrics ? server : null;
    }

    public async start(prewarming = false): Promise<void> {
        const cancelled = () => prewarming && (
            KconfigServer.preparing?.server !== this ||
            KconfigServer.preparing.epoch !== ParsedTreeCache.currentEpoch()
        );
        const startStartedAt = Date.now();

        const fastLookupStartedAt = Date.now();
        const effectiveEnv = KconfigMenuLoader.resolveEffectiveEnv(
            this.workspaceFolder,
            this.sdkEnv?.vars,
            true
        );
        const verifyHitStartedAt = Date.now();
        const parsedHit: VerifiedParsedTreeHit | null = await ParsedTreeCache.verifyHitWithEntry(
            this.kconfigFile,
            effectiveEnv,
            this.workspaceFolder.fsPath
        );
        const verifyHitMs = Date.now() - verifyHitStartedAt;
        if (cancelled()) {
            return;
        }
        let convergedCacheLookupMs = 0;
        if (parsedHit) {
            const convergedLookupStartedAt = Date.now();
            const converged = await ConvergedStateCache.get(
                this.kconfigFile,
                this.configFile,
                parsedHit.revision,
                this.workspaceFolder.fsPath
            );
            convergedCacheLookupMs = Date.now() - convergedLookupStartedAt;
            if (cancelled()) {
                return;
            }
            if (converged && parsedHit.revision.isCurrent()) {
                const loadMenusMs = Date.now() - fastLookupStartedAt;
                this.kconfigMenus = converged.menus;
                this.defaultValues.clear();
                this.defaultValuesCollected = false;
                for (const [key, value] of converged.defaultValues.entries()) {
                    this.defaultValues.set(key, value);
                }
                if (converged.defaultValues.size > 0) {
                    this.defaultValuesCollected = true;
                }
                this.unknownConfigBlocks = converged.unknownConfigBlocks;
                this.loadedConfigBaseline = converged.loadedConfigBaseline;
                this.configFileIsUtf8 = converged.configFileIsUtf8;

                const restoreStartedAt = Date.now();
                this.visibilityManager.restoreConvergedState(this.kconfigMenus, converged.visibilitySnapshot, {
                    sharedDependencyGraph: parsedHit.sharedDependencyGraph,
                });
                const visibilityInitMs = Date.now() - restoreStartedAt;

                const rebuildStartedAt = Date.now();
                this.rebuildMenuCaches();
                const rebuildMenuCachesMs = Date.now() - rebuildStartedAt;

                const metrics: KconfigServerStartupMetrics = {
                    loadMenusMs,
                    parse: {
                        cacheLookupMs: loadMenusMs,
                        parseMs: 0,
                        cacheSaveMs: 0,
                        cacheHit: true,
                        nodeCount: converged.nodeCount,
                    },
                    saveDefaultValuesMs: 0,
                    rebuildMenuCachesFirstMs: rebuildMenuCachesMs,
                    rebuildMenuCachesSecondMs: 0,
                    rebuildMenuCachesTotalMs: rebuildMenuCachesMs,
                    loadConfigValuesMs: 0,
                    visibilityInitMs,
                    forceTopLevelVisibleMs: 0,
                    totalMs: Date.now() - startStartedAt,
                    verifyHitMs,
                    convergedCacheLookupMs,
                    convergedCacheHit: true,
                    convergedCacheSaveMs: 0,
                    visibilitySubPhases: this.visibilityManager.getLastPhaseMetrics() ?? undefined,
                };
                this.startupMetrics = metrics;
                Logger.info(() => `[CONVERGED_STATE_CACHE] Hit (${converged.nodeCount} nodes) in ${metrics.totalMs}ms`);
                Logger.info(() => `[KCONFIG_SERVER] startup breakdown ${JSON.stringify(metrics)}`);
                this.emit("ready", this.kconfigMenus);
                return;
            }
        }

        const targetFile = vscode.Uri.file(this.kconfigFile);

        const loader = new KconfigMenuLoader(this.workspaceFolder, targetFile, this.sdkEnv, cancelled);
        loader.setResolvedEnv(effectiveEnv);
        loader.setPrevalidatedParsedHit(parsedHit);
        const loadMenusStartedAt = Date.now();
        const loadResult = await loader.loadKconfigMenusWithMetrics();
        if (cancelled()) {
            return;
        }
        this.kconfigMenus = loadResult.menus;
        const loadMenusMs = Date.now() - loadMenusStartedAt;

        const rebuildMenuCachesFirstStartedAt = Date.now();
        this.rebuildMenuCaches({ includeStateSnapshot: false });
        const rebuildMenuCachesFirstMs = Date.now() - rebuildMenuCachesFirstStartedAt;

        let loadConfigValuesMs = 0;
        let configStampAtRead: string = ABSENT_STAMP;

        let userValueSymbols: Set<string> = new Set();
        {
            const loadConfigValuesStartedAt = Date.now();
            const snapshot = await this.readConfigSnapshot();
            if (cancelled()) {
                return;
            }
            if (snapshot) {
                configStampAtRead = snapshot.stamp;
                userValueSymbols = this.loadConfigValuesFromContent(snapshot.content);
                this.captureUnknownConfigLinesFromContent(snapshot.content);
                loadConfigValuesMs = Date.now() - loadConfigValuesStartedAt;
            }
        }

        Logger.info(() => `[KCONFIG_SERVER] Initializing visibility manager with ${this.kconfigMenus.length} menus`);
        const visibilityInitStartedAt = Date.now();
        const loadedRevision = loadResult.cacheRevision;
        const reusableGraph = loadedRevision?.isCurrent() ? loadResult.sharedDependencyGraph : undefined;
        await this.visibilityManager.initializeAsync(this.kconfigMenus, {
            userValueSymbols,
            sharedDependencyGraph: reusableGraph,
        });
        const visibilityInitMs = Date.now() - visibilityInitStartedAt;
        if (cancelled()) {
            return;
        }
        if (!reusableGraph && loadedRevision?.isCurrent()) {
            ParsedTreeCache.setDependencyGraph(
                this.kconfigFile,
                loadedRevision,
                this.visibilityManager.getDependencyGraph()
            );
        }

        this.defaultValues.clear();
        this.defaultValuesCollected = false;
        const saveDefaultValuesMs = 0;

        const forceTopLevelVisibleMs = 0;
        const rebuildMenuCachesSecondStartedAt = Date.now();
        this.refreshMenuStateCache(true);
        const rebuildMenuCachesSecondMs = Date.now() - rebuildMenuCachesSecondStartedAt;

        const saveGen = ++this.pendingConvergedSaveGeneration;
        const visibilitySnapshot = this.visibilityManager.exportConvergedSnapshot();
        const unknownBlocksSnapshot = this.unknownConfigBlocks;
        const baselineSnapshot = this.loadedConfigBaseline;
        const isUtf8Snapshot = this.configFileIsUtf8;
        const nodeCount = loadResult.metrics.nodeCount;
        const defaultValuesSnapshot = new Map(this.defaultValues);

        const metrics: KconfigServerStartupMetrics = {
            loadMenusMs,
            parse: loadResult.metrics,
            saveDefaultValuesMs,
            rebuildMenuCachesFirstMs,
            rebuildMenuCachesSecondMs,
            rebuildMenuCachesTotalMs: rebuildMenuCachesFirstMs + rebuildMenuCachesSecondMs,
            loadConfigValuesMs,
            visibilityInitMs,
            forceTopLevelVisibleMs,
            totalMs: Date.now() - startStartedAt,
            verifyHitMs,
            convergedCacheLookupMs,
            convergedCacheHit: false,
            convergedCacheSaveMs: 0,
            visibilitySubPhases: this.visibilityManager.getLastPhaseMetrics() ?? undefined,
        };
        this.startupMetrics = metrics;

        Logger.info(() => `[KCONFIG_SERVER] startup breakdown ${JSON.stringify(metrics)}`);
        Logger.info(() => `[KCONFIG_SERVER] Initialized with ${this.kconfigMenus.length} menus and visibility manager`);
        this.emit("ready", this.kconfigMenus);

        if (!loadedRevision?.isCurrent()) {
            return;
        }
        const saveSnapshot = async () => {
            if (this.pendingConvergedSaveGeneration !== saveGen) {
                return;
            }
            await ConvergedStateCache.set(
                this.kconfigFile,
                this.configFile,
                loadedRevision,
                {
                    menus: this.kconfigMenus,
                    defaultValues: defaultValuesSnapshot,
                    visibilitySnapshot,
                    unknownConfigBlocks: unknownBlocksSnapshot,
                    loadedConfigBaseline: baselineSnapshot,
                    configFileIsUtf8: isUtf8Snapshot,
                    nodeCount,
                },
                this.workspaceFolder.fsPath,
                configStampAtRead,
                () => !cancelled() && this.pendingConvergedSaveGeneration === saveGen
            ).catch((error) => {
                Logger.warn(`[CONVERGED_STATE_CACHE] Deferred save failed: ${error}`);
            });
        };

        if (prewarming) {
            await saveSnapshot();
        } else {
            if (this.deferredConvergedSaveTimer) {
                clearTimeout(this.deferredConvergedSaveTimer);
                this.deferredConvergedSaveTimer = null;
            }
            const timer = setTimeout(() => {
                if (this.deferredConvergedSaveTimer === timer) {
                    this.deferredConvergedSaveTimer = null;
                }
                void saveSnapshot();
            }, 50);
            if (typeof timer.unref === "function") {
                timer.unref();
            }
            this.deferredConvergedSaveTimer = timer;
        }
    }

    public getMenus(): Menu[] {
        return this.kconfigMenus;
    }

    public getWriter(): KconfigWriter {
        return this.kconfigWriter;
    }

    public getConfigFile(): string {
        return this.configFile;
    }

    public getStartupMetrics(): KconfigServerStartupMetrics | null {
        return this.startupMetrics;
    }

    public getVisibilityManager(): VisibilityManager {
        return this.visibilityManager;
    }

    public hasUnsavedChanges(): boolean {
        return this.unsavedChanges;
    }

    public getMenuDetailById(id: string): MenuDetailPayload | null {
        const menu = this.menuIndex.get(id);
        if (!menu) {
            return null;
        }
        const detail = createMenuDetailPayload(menu);
        if (!detail.prompt) {
            detail.prompt = menu.title || menu.name || "";
        }
        if (!detail.directDepExpr && menu.dependsOn && menu.dependsOn.trim() !== "" && menu.dependsOn.trim() !== "y") {
            detail.directDepExpr = menu.dependsOn;
        }
        if (!detail.menuPath) {
            detail.menuPath = this.buildMenuPath(id);
        }
        return detail;
    }

    public updateValue(updatedMenu: Menu): void {
        if (this.disposed) {
            return;
        }
        if (this.activeReinitCount > 0) {
            this.deferredUpdates.push(updatedMenu);
            return;
        }
        const targetMenu = this.menuIndex.get(updatedMenu.id);
        if (!targetMenu) {

            return;
        }

        if (updatedMenu.value === null || updatedMenu.value === undefined) {
            return;
        }

        if (targetMenu.type === menuType.int || targetMenu.type === menuType.hex) {
            const isHexLiteral = targetMenu.type === menuType.hex;
            const literalValue = this.parseBigIntLiteral(updatedMenu.value, isHexLiteral);
            if (literalValue === null || (isHexLiteral && literalValue < 0n)) {
                Logger.warn(
                    `[UPDATE_VALUE] CONFIG_${targetMenu.name}: the value '${String(updatedMenu.value)}' is invalid for ` +
                    `the ${isHexLiteral ? "hex" : "int"} symbol; assignment ignored, keeping ${JSON.stringify(targetMenu.value)}`
                );
                return;
            }
        }

        let newValue = updatedMenu.value;

        if (targetMenu.type === menuType.hex) {
            newValue = this.normalizeHexValueForStorage(newValue);
        }

        const valueBeforeUpdate = targetMenu.value;

        targetMenu.value = newValue;

        this.kconfigMenus = this.visibilityManager.updateValue(targetMenu.id, newValue);
        this.defaultValuesCollected = false;
        this.pendingConvergedSaveGeneration++;

        const valueChanged = !this.areMenuValuesEqual(valueBeforeUpdate, targetMenu.value, targetMenu.type);

        const affectedIds = this.visibilityManager.consumeLastAffectedMenuIds();
        const visibilityChanges = this.collectChangesForAffectedMenus(affectedIds);
        if (valueChanged || visibilityChanges.length > 0) {
            this.unsavedChanges = true;
        }
        if (visibilityChanges.length > 0) {
            this.emit("visibilityChanged", visibilityChanges);
        }
    }

    public async saveConfig(): Promise<void> {
        if (this.activeReinitCount > 0) {
            await this.reinitTail;
        }
        if (this.disposed) {
            return;
        }
        try {

            if (this.configFileIsUtf8 === false) {
                const message =
                    `Refusing to save: ${this.configFile} is not valid UTF-8. ` +
                    `Reading and writing it as UTF-8 would replace the non-UTF-8 bytes with U+FFFD, ` +
                    `permanently corrupting the original content. Convert the file to UTF-8 and reopen the panel.`;
                Logger.warn(`[SAVE] ${message}`);
                throw new Error(message);
            }

            if (this.detectExternalConfigChange()) {
                const message =
                    `Refusing to save: ${this.configFile} was modified outside the editor after it was loaded. ` +
                    `Saving now would overwrite those external changes with the in-memory copy. ` +
                    `Reopen the panel to pick up the new file, or discard this save.`;
                Logger.warn(`[SAVE] ${message}`);
                throw new Error(message);
            }

            const headerPath = await this.resolveHeaderPath();

            await this.kconfigWriter.write({
                menus: this.kconfigMenus,
                configOut: this.configFile,
                headerOut: headerPath || undefined,

                configHeader: undefined,
                headerHeader: headerPath ? this.getAutoHeader() : undefined,
                saveOld: true,

                unknownLines: this.unknownConfigBlocks,
            });

            const previousConfigBaseline = this.loadedConfigBaseline;

            const nextConfigBaseline = await this.readConfigBaselineAfterSave();
            this.loadedConfigBaseline = nextConfigBaseline;

            const target = this.resolveZephyrPrjConfTarget();
            let savedPrjConfPath: string | null = null;
            if (target.path && previousConfigBaseline !== null && nextConfigBaseline !== null) {
                const existingPrjConf = await fs.promises.readFile(target.path, "utf8");
                const mergedPrjConf = mergePrjConfDelta(
                    existingPrjConf,
                    previousConfigBaseline,
                    nextConfigBaseline
                );
                if (mergedPrjConf !== existingPrjConf) {
                    await fs.promises.writeFile(target.path, mergedPrjConf, "utf8");
                    savedPrjConfPath = target.path;
                    Logger.info(() => `[SAVE] Merged minimal Kconfig delta into ${target.path}`);
                }
            } else if (target.isBuildConfigOnly && target.reason) {
                Logger.warn(`[SAVE] ${target.reason}`);
            }
            this.lastSaveResult = {
                savedPrjConfPath,
                ...(target.isBuildConfigOnly && target.reason ? { buildConfigOnlyWarning: target.reason } : {}),
            };

            this.unsavedChanges = false;
            this.emit("configSaved");
        } catch (error) {
            Logger.error("Failed to save configuration", error as Error);

            throw error;
        }
    }

    public getLastSaveResult(): { savedPrjConfPath: string | null; buildConfigOnlyWarning?: string } | null {
        return this.lastSaveResult;
    }

    private resolveZephyrPrjConfTarget(): { path: string | null; isBuildConfigOnly: boolean; reason?: string } {
        if (this.sdkEnv?.kind !== "zephyr" || isZephyrStaticFallback(this.sdkEnv)) {
            return { path: null, isBuildConfigOnly: false };
        }
        const syncEnabled = vscode.workspace
            .getConfiguration("kconfig", this.workspaceFolder)
            .get<boolean>("zephyr.syncPrjConf", true);
        if (!syncEnabled) {
            return { path: null, isBuildConfigOnly: false };
        }
        const root = this.sdkEnv.projectRoot ?? this.workspaceFolder.fsPath;
        const configDir = path.dirname(this.configFile);
        if (path.basename(configDir) !== "zephyr" && fs.existsSync(path.join(configDir, "domains.yaml"))) {
            const topSysbuildConf = path.join(root, "sysbuild.conf");
            if (fs.existsSync(topSysbuildConf)) {
                return { path: topSysbuildConf, isBuildConfigOnly: false };
            }
            return {
                path: null,
                isBuildConfigOnly: true,
                reason: `Sysbuild 顶层配置未找到 ${topSysbuildConf}，改动仅写入 ${this.configFile}（不会污染主工程 prj.conf，pristine 重建可能覆盖）`,
            };
        }
        if (path.basename(configDir) === "zephyr") {
            const domainBuildDir = path.dirname(configDir);
            const buildRoot = path.dirname(domainBuildDir);
            const domainsYaml = path.join(buildRoot, "domains.yaml");
            if (fs.existsSync(domainsYaml)) {
                const domainName = path.basename(domainBuildDir);
                const defaultDomain = readSysbuildDefaultDomain(buildRoot);
                if (defaultDomain && domainName !== defaultDomain) {
                    const sysbuildConf = path.join(root, "sysbuild", `${domainName}.conf`);
                    if (fs.existsSync(sysbuildConf)) {
                        return { path: sysbuildConf, isBuildConfigOnly: false };
                    }
                    return {
                        path: null,
                        isBuildConfigOnly: true,
                        reason: `Sysbuild 非主域 "${domainName}" 未找到 ${sysbuildConf}，改动仅写入 ${this.configFile}（不会污染主工程 prj.conf，pristine 重建可能覆盖）`,
                    };
                }
            }
        }
        const candidate = path.join(root, "prj.conf");
        if (fs.existsSync(candidate)) {
            return { path: candidate, isBuildConfigOnly: false };
        }
        return {
            path: null,
            isBuildConfigOnly: true,
            reason: `未找到 ${candidate}，改动仅写入 ${this.configFile}（pristine 重建可能覆盖）`,
        };
    }

    public async saveDefconfig(filepath?: string): Promise<void> {
        if (this.activeReinitCount > 0) {
            await this.reinitTail;
        }
        if (this.disposed) {
            return;
        }
        const defconfigPath = filepath || path.join(this.workspaceFolder.fsPath, "defconfig");

        this.saveDefaultValues();
        const assignments: SymbolAssignment[] = this.kconfigWriter.collectAssignments(this.kconfigMenus);

        try {
            const defconfigDir = path.dirname(defconfigPath);
            await fs.promises.mkdir(defconfigDir, { recursive: true });

            await this.kconfigWriter.write({
                menus: this.kconfigMenus,
                assignments,
                defconfigOut: defconfigPath,

                configHeader: undefined,
                saveOld: false,
            });

            vscode.window.showInformationMessage(`Default configuration saved to ${defconfigPath}`);
        } catch (error) {
            Logger.error("Failed to save defconfig", error as Error);

            throw error;
        }
    }

    private resetMenuValuesToKconfigDefaults(menus: Menu[]): void {
        walkMenus(menus, menu => {
            menu.isVisible = true;
            if (menu.type !== menuType.menu && menu.name) {
                menu.value = null;
                menu.isDefaultValue = undefined;
                menu.autoSelectedValue = undefined;
                menu.autoSelectedPreviousValue = undefined;
                menu.autoSelectedPreviousWasDefault = undefined;
                menu.isReadonly = false;
                menu.readonlyReason = undefined;
                if (menu.selectedBy && menu.selectedBy.length > 0) {
                    menu.selectedBy = [];
                }
            }
        });
    }

    public async resetToDefaults(): Promise<void> {
        return this.runExclusiveReinit(async () => {

            if (fs.existsSync(this.configFile)) {
                try {
                    await fs.promises.unlink(this.configFile);
                } catch (error) {
                    Logger.error(`Failed to delete ${this.configFile} while resetting to defaults`, error as Error);

                    throw error;
                }
            }
            if (this.disposed) {
                return;
            }

            this.resetMenuValuesToKconfigDefaults(this.kconfigMenus);
            this.defaultValuesCollected = false;
            this.pendingConvergedSaveGeneration++;

            await this.reinitializeVisibility();
            if (this.disposed) {
                return;
            }
            this.refreshMenuStateCache(true);

            this.unsavedChanges = true;
            this.emit("configReset", this.kconfigMenus);
        });
    }

    public async discardChanges(): Promise<void> {
        return this.runExclusiveReinit(async () => {

            this.resetMenuValuesToKconfigDefaults(this.kconfigMenus);
            this.defaultValuesCollected = false;
            this.pendingConvergedSaveGeneration++;

            if (fs.existsSync(this.configFile)) {
                const userValueSymbols = await this.loadConfigValues();
                if (this.disposed) {
                    return;
                }
                await this.reinitializeVisibility(userValueSymbols);
            } else {

                await this.reinitializeVisibility();
            }
            if (this.disposed) {
                return;
            }

            this.refreshMenuStateCache(true);
            this.unsavedChanges = false;
            this.emit("changesDiscarded", this.kconfigMenus);
        });
    }

    private runExclusiveReinit(task: () => Promise<void>): Promise<void> {
        const previous = this.reinitTail;
        let release!: () => void;
        const next = new Promise<void>((resolve) => {
            release = resolve;
        });
        this.reinitTail = next;
        this.activeReinitCount++;
        return (async () => {
            await previous;
            try {
                if (this.disposed) {
                    return;
                }
                await task();
            } finally {
                this.activeReinitCount--;
                try {
                    if (this.activeReinitCount === 0 && !this.disposed && this.deferredUpdates.length > 0) {
                        const queued = this.deferredUpdates.splice(0, this.deferredUpdates.length);
                        for (const item of queued) {
                            if (this.disposed) {
                                break;
                            }
                            this.updateValue(item);
                        }
                    }
                } finally {
                    release();
                }
            }
        })();
    }

    private async reinitializeVisibility(userValueSymbols?: Set<string>): Promise<void> {
        const existingGraph = this.visibilityManager.getDependencyGraph();
        const sharedDependencyGraph = existingGraph.size > 0 ? existingGraph : undefined;
        const options = userValueSymbols
            ? { userValueSymbols, sharedDependencyGraph }
            : { sharedDependencyGraph };
        if (this.visibilityManager.initialize === VisibilityManager.prototype.initialize) {
            await this.visibilityManager.initializeAsync(this.kconfigMenus, options);
        } else {
            this.visibilityManager.initialize(this.kconfigMenus, options);
        }
    }

    private async readConfigBaselineAfterSave(): Promise<string | null> {
        try {
            const content = await fs.promises.readFile(this.configFile, "utf8");
            this.configFileIsUtf8 = true;
            return content;
        } catch {
            this.configFileIsUtf8 = null;
            return null;
        }
    }

    private decodeConfigBytes(bytes: Buffer): string {
        this.configFileIsUtf8 = this.isValidUtf8(bytes);
        return bytes.toString("utf8");
    }

    private isValidUtf8(bytes: Uint8Array): boolean {
        try {

            new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            return true;
        } catch (error) {
            if (error instanceof TypeError) {

                return true;
            }
            return false;
        }
    }

    private detectExternalConfigChange(): boolean {
        if (this.loadedConfigBaseline === null) {
            return false; // 载入时文件不存在：没有基线可比
        }
        let current: string | null = null;
        try {
            current = fs.readFileSync(this.configFile, "utf8");
        } catch {

            return false;
        }

        return current !== this.loadedConfigBaseline;
    }

    private async readConfigSnapshot(): Promise<{ content: string; stamp: string } | null> {
        for (let attempt = 0; attempt < 2; attempt++) {
            let handle: fs.promises.FileHandle | null = null;
            try {
                handle = await fs.promises.open(this.configFile, "r");
                const beforeRead = stampOfStat(await handle.stat());
                const bytes = await handle.readFile();
                const afterRead = stampOfStat(await handle.stat());

                if (beforeRead !== afterRead || afterRead !== stampOfStat(await fs.promises.stat(this.configFile))) {
                    continue;
                }
                const content = this.decodeConfigBytes(bytes);
                this.loadedConfigBaseline = content;
                return { content, stamp: afterRead };
            } catch (error) {
                const code = (error as NodeJS.ErrnoException | null)?.code;
                if (code === "ENOENT") {
                    if (handle) {
                        continue;
                    }
                    this.configFileIsUtf8 = null;
                    this.loadedConfigBaseline = null;
                    return null;
                }
                Logger.error("Failed to load config values", error as Error);
                throw error;
            } finally {
                if (handle) {
                    await handle.close().catch(() => { /* intentionally empty */ });
                }
            }
        }
        throw new Error(`Config file changed repeatedly while reading: ${this.configFile}`);
    }

    private captureUnknownConfigLinesFromContent(content: string): void {
        const blocks = collectUnknownBlocks(content, this.menuNameIndex);
        this.unknownConfigBlocks = blocks;
        if (blocks.length > 0) {
            Logger.info(
                () => `[LOAD_CONFIG] ${this.configFile}: ${blocks.length} line(s) have no symbol in the ` +
                `Kconfig tree; they will be preserved verbatim on write`
            );
        }
    }

    private async loadConfigValues(): Promise<Set<string>> {
        try {
            const configContent = await fs.promises.readFile(this.configFile, "utf8");
            return this.loadConfigValuesFromContent(configContent);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code;
            if (code === "ENOENT") {
                return new Set();
            }
            Logger.error("Failed to load config values", error as Error);
            throw error;
        }
    }

    private loadConfigValuesFromContent(configContent: string): Set<string> {
        const userValueSymbols = new Set<string>();
        const configLines = configContent.split("\n");

        Logger.info(() => `[LOAD_CONFIG] Reading config file: ${this.configFile}`);
        Logger.info(() => `[LOAD_CONFIG] Total lines in config: ${configLines.length}`);

        let _processedLines = 0;
        let _skippedLines = 0;

        for (const line of configLines) {
            const trimmedLine = line.trim();

            if (!trimmedLine) {
                _skippedLines++;
                continue;
            }

            if (trimmedLine.startsWith("#")) {

                const commentMatch = trimmedLine.match(/^#\s*CONFIG_([^\s]+)\s+is\s+not\s+set$/);
                if (commentMatch) {
                    const _configName = commentMatch[1];

                    if (!this.hasBoolLikeSymbol(_configName)) {
                        _skippedLines++;
                        continue;
                    }
                    const updateResult = this.updateIndexedMenuValues(_configName, "n");
                    if (updateResult) {
                        _processedLines++;
                        userValueSymbols.add(_configName);
                    }
                    continue;
                }
                _skippedLines++;
                continue;
            }

            const configMatch = trimmedLine.match(/^CONFIG_([^=]+)=(.*)$/);
            if (configMatch) {
                const _configName = configMatch[1];
                const configValue = configMatch[2];

                if (configValue === "" && !this.hasStringSymbol(_configName)) {
                    _skippedLines++;
                    continue;
                }

                const updateResult = this.updateIndexedMenuValues(_configName, configValue);
                if (updateResult) {
                    _processedLines++;
                    userValueSymbols.add(_configName);
                }
                continue;
            }

            _skippedLines++;
        }

        Logger.info(() => `[LOAD_CONFIG] Processed ${_processedLines} config lines, skipped ${_skippedLines} lines`);

        this.reconcileChoicesFromChildren();

        return userValueSymbols;
    }

    private hasBoolLikeSymbol(name: string): boolean {
        const targets = this.menuNameIndex.get(name);
        if (!targets) {
            return false;
        }
        return targets.some(menu => menu.type === menuType.bool || menu.type === menuType.tristate);
    }

    private hasStringSymbol(name: string): boolean {
        const targets = this.menuNameIndex.get(name);
        if (!targets) {
            return false;
        }
        return targets.some(menu => menu.type === menuType.string);
    }

    private hasPromptedSymbol(name: string): boolean {
        const targets = this.menuNameIndex.get(name);
        if (!targets || targets.length === 0) {
            return false;
        }
        return targets.some(menu => menu.hasPrompt !== false);
    }

    private reconcileChoicesFromChildren(): void {
        if (this.menuIndex.size === 0 && this.kconfigMenus.length > 0) {
            this.rebuildMenuCaches({ includeStateSnapshot: false });
        }
        for (const menu of this.choiceMenus) {
            if (!menu.children || menu.children.length === 0) {
                continue;
            }
            let selected: string | null = null;
            for (const child of menu.children) {
                if (child.type === menuType.bool && child.value === true) {
                    selected = child.name;
                }
            }
            if (selected) {

                menu.value = selected;
                for (const child of menu.children) {
                    child.value = child.name === selected;
                }
            }
        }
    }

    private resolveSdkHeaderPath(): { handled: true; headerPath: string | null } | { handled: false } {
        if (this.sdkEnv?.kind === "esp-idf") {
            const projectRoot = this.sdkEnv.projectRoot;
            if (!projectRoot) {

                return { handled: true, headerPath: null };
            }
            const configEnvFile = this.sdkEnv.trackedFiles.find(
                (file) => path.basename(file) === "config.env"
            );
            let buildDir: string;
            if (configEnvFile) {
                const envDir = path.dirname(configEnvFile);
                buildDir = path.basename(envDir) === "config" ? path.dirname(envDir) : envDir;
            } else {
                const espConfig = vscode.workspace.getConfiguration("kconfig", this.workspaceFolder);
                const buildDirSetting = espConfig.get<string>("espIdf.buildDir", "build")?.trim() || "build";
                buildDir = resolveBuildDir(projectRoot, buildDirSetting);
            }
            return { handled: true, headerPath: path.join(buildDir, "config", "sdkconfig.h") };
        }

        if (this.sdkEnv?.kind === "zephyr") {
            const hasBuildDir = this.sdkEnv.trackedFiles.some((file) =>
                /[\\/](build\.ninja|CMakeCache\.txt)$/.test(file)
            );
            if (!hasBuildDir) {

                return { handled: true, headerPath: null };
            }
            return {
                handled: true,
                headerPath: path.join(
                    path.dirname(this.configFile),
                    "include",
                    "generated",
                    "zephyr",
                    "autoconf.h"
                ),
            };
        }

        const isRtThread =
            this.prewarmSdkKind === "rt-thread"
            || hasRtThreadProjectMarkers(this.workspaceFolder.fsPath)
            || hasRtThreadProjectMarkers(path.dirname(this.configFile));
        if (isRtThread) {
            return {
                handled: true,
                headerPath: path.join(path.dirname(this.configFile), "rtconfig.h"),
            };
        }

        return { handled: false };
    }

    private async resolveHeaderPath(): Promise<string | null> {
        const sdkHeader = this.resolveSdkHeaderPath();
        let headerPath: string;
        if (sdkHeader.handled) {
            if (!sdkHeader.headerPath) {
                return null;
            }
            headerPath = sdkHeader.headerPath;
        } else {

            const config = vscode.workspace.getConfiguration("kconfig", this.workspaceFolder);

            headerPath = config.get<string>("autoHeaderPath", "config.h")?.trim() || "";

            if (!headerPath) {
                return null;
            }

            headerPath = headerPath.replace(/^~(?=$|[/\\])/, os.homedir());

            if (!path.isAbsolute(headerPath)) {
                const configDir = path.dirname(this.configFile);
                headerPath = path.join(configDir, headerPath);
            }
        }

        await fs.promises.mkdir(path.dirname(headerPath), { recursive: true });
        return headerPath;
    }

    private getAutoHeader(): string {
        return "/*\n * Automatically generated file; DO NOT EDIT.\n */\n\n";
    }

    private saveDefaultValues(): void {
        this.defaultValues.clear();
        for (const [name, value] of this.visibilityManager.getDefaultDrivenValues()) {
            this.defaultValues.set(name, value);
        }
        this.defaultValuesCollected = true;
    }

    private ensureDefaultValuesCollected(): void {
        if (!this.defaultValuesCollected) {
            this.saveDefaultValues();
        }
    }

    private rebuildMenuCaches(options?: { includeStateSnapshot?: boolean }): void {
        const includeStateSnapshot = options?.includeStateSnapshot !== false;
        const nextIndex = new Map<string, Menu>();
        const nextNameIndex = new Map<string, Menu[]>();
        const nextChoiceMenus: Menu[] = [];
        const nextChoiceParent = new Map<string, Menu>();
        const nextParentByChildId = new Map<string, string | null>();
        const nextState = new Map<string, MenuStateSnapshot>();
        const stack: Array<{ menu: Menu; parentId: string | null }> =
            this.kconfigMenus.map((menu) => ({ menu, parentId: null }));

        while (stack.length > 0) {
            const current = stack.pop();
            if (!current || !current.menu) {
                continue;
            }
            const menu = current.menu;

            nextIndex.set(menu.id, menu);
            nextParentByChildId.set(menu.id, current.parentId);
            if (includeStateSnapshot) {
                nextState.set(menu.id, this.snapshotMenuState(menu));
            }
            if (menu.name) {
                const siblings = nextNameIndex.get(menu.name) || [];
                siblings.push(menu);
                nextNameIndex.set(menu.name, siblings);
            }
            if (menu.type === menuType.choice && menu.children && menu.children.length > 0) {
                nextChoiceMenus.push(menu);
                for (const child of menu.children) {
                    nextChoiceParent.set(child.id, menu);
                }
            }

            if (menu.children && menu.children.length > 0) {
                for (let i = 0; i < menu.children.length; i++) {
                    stack.push({
                        menu: menu.children[i],
                        parentId: menu.id,
                    });
                }
            }
        }

        this.menuIndex = nextIndex;
        this.menuNameIndex = nextNameIndex;
        this.choiceMenus = nextChoiceMenus;
        this.choiceParentByChildId = nextChoiceParent;
        this.menuParentByChildId = nextParentByChildId;
        if (includeStateSnapshot) {
            this.menuStateCache = nextState;
        }
    }

    private refreshMenuStateCache(ensureTopLevelVisible = false): void {
        if (this.menuIndex.size === 0 && this.kconfigMenus.length > 0) {
            this.rebuildMenuCaches({ includeStateSnapshot: false });
        }
        let inlineTopLevelCheck = ensureTopLevelVisible;
        if (ensureTopLevelVisible && this.forceTopLevelMenusVisible !== KconfigServer.prototype["forceTopLevelMenusVisible"]) {
            this.forceTopLevelMenusVisible(this.kconfigMenus);
            inlineTopLevelCheck = false;
        }
        const nextState = new Map<string, MenuStateSnapshot>();
        for (const [id, menu] of this.menuIndex.entries()) {
            if (inlineTopLevelCheck) {
                const visibilityCondition = menu.promptCondition ?? menu.dependsOn;
                if (
                    menu.type === menuType.menu &&
                    menu.hasPrompt &&
                    (!visibilityCondition || visibilityCondition.trim() === "")
                ) {
                    menu.isVisible = true;
                    menu.isContainerVisible = true;
                }
            }
            nextState.set(id, this.snapshotMenuState(menu));
        }
        this.menuStateCache = nextState;
    }

    private buildMenuPath(menuId: string): string {
        const segments: string[] = [];
        let parentId = this.menuParentByChildId.get(menuId) ?? null;

        while (parentId) {
            const parent = this.menuIndex.get(parentId);
            if (!parent) {
                break;
            }
            const label = (parent.title || parent.prompt || parent.name || "").trim();
            if (label) {
                segments.unshift(label);
            }
            parentId = this.menuParentByChildId.get(parentId) ?? null;
        }

        if (segments.length === 0) {
            return "(Top)";
        }
        return `(Top) -> ${segments.join(" -> ")}`;
    }

    private updateIndexedMenuValues(name: string, rawValue: string): boolean {
        const targets = this.menuNameIndex.get(name);
        if (!targets || targets.length === 0) {
            return false;
        }

        if (!this.hasPromptedSymbol(name)) {
            Logger.warn(
                `[LOAD_CONFIG] CONFIG_${name}: the symbol has no prompt (visibility n); ` +
                `the assignment '${rawValue}' is ignored and the default is kept`
            );
            return false;
        }

        let applied = false;
        for (const menu of targets) {
            if (this.applyConfigValueToMenu(menu, rawValue)) {
                applied = true;
            }
        }
        return applied;
    }

    private static matchQuotedStringLiteral(rawValue: string): string | null {
        const quoted = rawValue.match(/^"((?:[^\\"]|\\.)*)"/);
        return quoted ? quoted[1] : null;
    }

    private static isBoolLiteral(rawValue: string): boolean {
        return rawValue.startsWith("y") || rawValue.startsWith("n");
    }

    private static isTristateLiteral(rawValue: string): boolean {
        return rawValue.startsWith("y") || rawValue.startsWith("m") || rawValue.startsWith("n");
    }

    private applyConfigValueToMenu(menu: Menu, rawValue: string): boolean {
        switch (menu.type) {
            case menuType.bool: {

                if (!KconfigServer.isBoolLiteral(rawValue)) {
                    Logger.warn(
                        `[LOAD_CONFIG] CONFIG_${menu.name}: '${rawValue}' is not a valid value for the bool symbol; assignment ignored, keeping the default`
                    );
                    return false;
                }
                menu.value = rawValue.startsWith("y");
                const parentChoice = this.choiceParentByChildId.get(menu.id);
                if (parentChoice) {
                    if (menu.value === true) {
                        parentChoice.value = menu.name;
                        for (const sibling of parentChoice.children || []) {
                            if (sibling.name !== menu.name && sibling.type === menuType.bool) {
                                sibling.value = false;
                            }
                        }
                    } else if (parentChoice.value === menu.name) {
                        parentChoice.value = null as any;
                    }
                }
                return true;
            }
            case menuType.tristate: {

                if (!KconfigServer.isTristateLiteral(rawValue)) {
                    Logger.warn(
                        `[LOAD_CONFIG] CONFIG_${menu.name}: '${rawValue}' is not a valid value for the tristate symbol; assignment ignored, keeping the default`
                    );
                    return false;
                }
                menu.value = rawValue.charAt(0) as "y" | "m" | "n";
                return true;
            }
            case menuType.int: {

                const text = rawValue.trim();

                const exact = parseSymbolValueLiteral(text, 10);
                if (exact === null) {

                    Logger.warn(
                        `[LOAD_CONFIG] CONFIG_${menu.name}: '${rawValue}' is not a valid int value; assignment ignored, keeping the default`
                    );
                    return false;
                }

                const asNumber = Number(exact);

                menu.value = text.includes("_")
                    ? text
                    : (Number.isSafeInteger(asNumber) && BigInt(asNumber) === exact ? asNumber : text);
                return true;
            }
            case menuType.hex: {

                const text = rawValue.trim();
                const parsed = parseSymbolValueLiteral(text, 16);
                if (parsed === null || parsed < 0n) {
                    Logger.warn(
                        `[LOAD_CONFIG] CONFIG_${menu.name}: '${rawValue}' is not a valid hex value; assignment ignored, keeping the default`
                    );
                    return false;
                }

                menu.value = text;
                return true;
            }
            case menuType.string: {

                const body = KconfigServer.matchQuotedStringLiteral(rawValue);
                if (body === null) {
                    Logger.warn(
                        `[LOAD_CONFIG] CONFIG_${menu.name}: malformed string literal '${rawValue}'; assignment ignored, keeping the default`
                    );
                    return false;
                }
                menu.value = unescapeKconfigString(body);
                return true;
            }
            case menuType.choice:
                menu.value = rawValue === "y" ? menu.name : null;
                return true;
            default:
                menu.value = rawValue;
                return true;
        }
    }

    private forceTopLevelMenusVisible(menus: Menu[]): void {
        walkMenus(menus, menu => {

            const visibilityCondition = menu.promptCondition ?? menu.dependsOn;
            if (menu.type === menuType.menu && menu.hasPrompt && (!visibilityCondition || visibilityCondition.trim() === "")) {
                menu.isVisible = true;
                (menu as any).isContainerVisible = true;
            }
        });
    }

    private snapshotMenuState(menu: Menu): MenuStateSnapshot {
        return {
            type: menu.type,
            value: menu.value,
            isVisible: menu.isVisible,
            isContainerVisible: menu.isContainerVisible,
            isReadonly: menu.isReadonly,
            readonlyReason: menu.readonlyReason,
            selectedBy: menu.selectedBy
                ? (menu.selectedBy.length === 0 ? EMPTY_STRING_ARRAY : [...menu.selectedBy])
                : undefined,
            autoSelectedValue: menu.autoSelectedValue,
            autoImpliedValue: menu.autoImpliedValue,
            allowedTristateValues: menu.allowedTristateValues ? [...menu.allowedTristateValues] : undefined,

            range: menu.range
                ? (menu.range.length === 0 ? EMPTY_RANGE_ARRAY : [...menu.range])
                : undefined,
        };
    }

    private collectChangesForAffectedMenus(affectedIds: Iterable<string>): MenuDeltaChange[] {
        const visibilityChanges: MenuDeltaChange[] = [];

        for (const id of affectedIds) {
            const menu = this.menuIndex.get(id);
            if (!menu) {
                continue;
            }

            const before = this.menuStateCache.get(id);
            const current = this.snapshotMenuState(menu);

            const valueDiff = !before || !this.areMenuValuesEqual(before.value, current.value, current.type);

            const readonlyReasonChanged = !before || (before.readonlyReason ?? null) !== (current.readonlyReason ?? null);
            const selectedByChanged = !before || this.arrayChanged(before.selectedBy, current.selectedBy);
            const autoSelectedChanged = !before || (before.autoSelectedValue ?? null) !== (current.autoSelectedValue ?? null);
            const autoImpliedChanged = !before || (before.autoImpliedValue ?? null) !== (current.autoImpliedValue ?? null);
            const allowedChanged = !before || this.arrayChanged(before.allowedTristateValues, current.allowedTristateValues);

            const rangeChanged = !before || this.arrayChanged(before.range, current.range);

            const visibilityDiff = !before || (
                before.isVisible !== current.isVisible ||
                before.isContainerVisible !== current.isContainerVisible ||
                before.isReadonly !== current.isReadonly ||
                readonlyReasonChanged ||
                selectedByChanged ||
                autoSelectedChanged ||
                autoImpliedChanged ||
                allowedChanged ||
                rangeChanged
            );

            if (!before || visibilityDiff || valueDiff) {
                visibilityChanges.push({
                    id: menu.id,
                    isVisible: current.isVisible,
                    isContainerVisible: current.isContainerVisible,
                    isReadonly: current.isReadonly,
                    readonlyReason: readonlyReasonChanged ? (current.readonlyReason ?? null) : undefined,
                    selectedBy: selectedByChanged ? (current.selectedBy ? [...current.selectedBy] : null) : undefined,
                    autoSelectedValue: autoSelectedChanged ? (current.autoSelectedValue ?? null) : undefined,
                    autoImpliedValue: autoImpliedChanged ? (current.autoImpliedValue ?? null) : undefined,
                    allowedTristateValues: allowedChanged
                        ? (current.allowedTristateValues ? [...current.allowedTristateValues] : null)
                        : undefined,

                    range: rangeChanged
                        ? (current.range && current.range.length > 0 ? [...current.range] : null)
                        : undefined,
                    value: valueDiff || !before ? menu.value : undefined
                });
            }

            this.menuStateCache.set(id, current);
        }

        return visibilityChanges;
    }

    private normalizeHexValueForStorage(value: unknown): unknown {
        if (typeof value === "string") {
            return value;
        }
        const parsed = this.parseBigIntLiteral(value, true);

        return parsed === null ? value : formatRangeBound(parsed, 16);
    }

    private parseBigIntLiteral(value: unknown, isHex: boolean): bigint | null {
        return parseSymbolValueLiteral(value, isHex ? 16 : 10);
    }

    private areMenuValuesEqual(previous: any, current: any, type: menuType): boolean {

        if (previous === current) {
            return true;
        }
        switch (type) {
            case menuType.int: {

                if (
                    previous === '' || current === '' ||
                    previous === null || previous === undefined ||
                    current === null || current === undefined
                ) {
                    return false;
                }

                if (
                    (typeof previous === "string" && previous.includes("_")) ||
                    (typeof current === "string" && current.includes("_"))
                ) {
                    return false;
                }

                const a = this.parseBigIntLiteral(previous, false);
                const b = this.parseBigIntLiteral(current, false);
                if (a !== null && b !== null) {
                    return a === b;
                }

                return Number(previous) === Number(current);
            }
            case menuType.hex:

                if (
                    previous === '' || current === '' ||
                    previous === null || previous === undefined ||
                    current === null || current === undefined
                ) {
                    return false;
                }
                return String(previous || '').toLowerCase() === String(current || '').toLowerCase();
            default:
                return previous === current;
        }
    }

    private arrayChanged(a?: readonly unknown[], b?: readonly unknown[]): boolean {
        if (!a && !b) {
            return false;
        }
        if (!a || !b) {
            return true;
        }
        if (a.length !== b.length) {
            return true;
        }
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) {
                return true;
            }
        }
        return false;
    }

    public dispose(): void {
        this.disposed = true;
        this.deferredUpdates.length = 0;
        this.pendingConvergedSaveGeneration++;
        if (this.deferredConvergedSaveTimer) {
            clearTimeout(this.deferredConvergedSaveTimer);
            this.deferredConvergedSaveTimer = null;
        }
        this.removeAllListeners();

        if (KconfigServer.instance === this) {
            KconfigServer.instance = null;
        }

        this.kconfigMenus = [];
        this.defaultValues.clear();
        this.unknownConfigBlocks = [];
        this.loadedConfigBaseline = null;
        this.menuIndex.clear();
        this.menuNameIndex.clear();
        this.choiceMenus = [];
        this.choiceParentByChildId.clear();
        this.menuParentByChildId.clear();
        this.menuStateCache.clear();
    }
}
