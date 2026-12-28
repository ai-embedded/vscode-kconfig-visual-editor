import * as fs from "fs";
import * as path from "path";
import { Menu } from "./Menu";
import { Logger } from "../logger/logger";
import { ABSENT_STAMP, ParsedTreeCache, ParsedTreeRevision, stampOfStat } from "./ParsedTreeCache";
import { ConvergedVisibilitySnapshot } from "./VisibilityManager";
import { UnknownBlock } from "./configLineMerge";

export interface ConvergedStateEntry {
    menus: Menu[];
    defaultValues: Map<string, unknown>;
    visibilitySnapshot: ConvergedVisibilitySnapshot;
    unknownConfigBlocks: UnknownBlock[];
    loadedConfigBaseline: string | null;
    configFileIsUtf8: boolean | null;
    nodeCount: number;
}

interface StoredConvergedEntry {
    menus: Menu[];
    defaultValues: Array<[string, unknown]>;
    visibilitySnapshot: ConvergedVisibilitySnapshot;
    unknownConfigBlocks: UnknownBlock[];
    loadedConfigBaseline: string | null;
    configFileIsUtf8: boolean | null;
    configFileStamp: string;
    parsedTreeRevision: ParsedTreeRevision;
    workspaceFolder?: string;
    nodeCount: number;
    lastUsedSeq: number;
}

function cloneUnknownBlocks(blocks: UnknownBlock[]): UnknownBlock[] {
    const len = blocks.length;
    if (len === 0) {
        return [];
    }
    const result = new Array<UnknownBlock>(len);
    for (let i = 0; i < len; i++) {
        const block = blocks[i];
        result[i] = {
            texts: block.texts.length === 0 ? [] : block.texts.slice(),
            anchor: block.anchor,
            precedingKnown: block.precedingKnown.length === 0 ? [] : block.precedingKnown.slice(),
        };
    }
    return result;
}

async function readFileStamp(filePath: string): Promise<string | undefined> {
    try {
        const stat = await fs.promises.stat(filePath);
        return stat.isFile() ? stampOfStat(stat) : undefined;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? ABSENT_STAMP : undefined;
    }
}

export class ConvergedStateCache {
    private static readonly MAX_ENTRIES = 8;
    private static readonly MAX_TOTAL_NODES = 100000;
    private static readonly IDLE_EVICT_MS = 5 * 60 * 1000;

    private static entries: Map<string, StoredConvergedEntry> = new Map();
    private static useCounter = 0;
    private static idleTimer: ReturnType<typeof setTimeout> | null = null;

    private static buildKey(mainKconfigFile: string, configFile: string): string {
        return `${path.normalize(mainKconfigFile)}::${path.normalize(configFile)}`;
    }

    private static scheduleIdleEviction(): void {
        if (ConvergedStateCache.idleTimer) {
            clearTimeout(ConvergedStateCache.idleTimer);
            ConvergedStateCache.idleTimer = null;
        }
        if (ConvergedStateCache.entries.size === 0) {
            return;
        }
        ConvergedStateCache.idleTimer = setTimeout(() => {
            ConvergedStateCache.idleTimer = null;
            if (ConvergedStateCache.entries.size > 0) {
                Logger.info("[CONVERGED_STATE_CACHE] Idle timeout reached; clearing cached states");
                ConvergedStateCache.clearAll();
            }
        }, ConvergedStateCache.IDLE_EVICT_MS);
        if (typeof ConvergedStateCache.idleTimer.unref === "function") {
            ConvergedStateCache.idleTimer.unref();
        }
    }

    public static clearAll(): void {
        if (ConvergedStateCache.idleTimer) {
            clearTimeout(ConvergedStateCache.idleTimer);
            ConvergedStateCache.idleTimer = null;
        }
        ConvergedStateCache.entries.clear();
    }

    public static async get(
        mainKconfigFile: string,
        configFile: string,
        parsedTreeRevision: ParsedTreeRevision,
        workspaceFolder?: string
    ): Promise<ConvergedStateEntry | null> {
        const key = ConvergedStateCache.buildKey(mainKconfigFile, configFile);
        const entry = ConvergedStateCache.entries.get(key);
        if (!entry || !parsedTreeRevision.isCurrent()) {
            return null;
        }

        if (entry.parsedTreeRevision !== parsedTreeRevision) {
            ConvergedStateCache.entries.delete(key);
            return null;
        }

        if (workspaceFolder !== undefined
            && path.normalize(workspaceFolder) !== (entry.workspaceFolder ? path.normalize(entry.workspaceFolder) : undefined)) {
            ConvergedStateCache.entries.delete(key);
            return null;
        }

        const currentStamp = await readFileStamp(configFile);
        if (!parsedTreeRevision.isCurrent() || ConvergedStateCache.entries.get(key) !== entry) {
            return null;
        }
        if (currentStamp !== entry.configFileStamp) {
            Logger.info(() => `[CONVERGED_STATE_CACHE] .config changed, invalidating: ${configFile}`);
            ConvergedStateCache.entries.delete(key);
            return null;
        }

        entry.lastUsedSeq = ++ConvergedStateCache.useCounter;
        ConvergedStateCache.scheduleIdleEviction();

        return {
            menus: ParsedTreeCache.cloneMenus(entry.menus),
            defaultValues: new Map(entry.defaultValues),
            visibilitySnapshot: {
                configValues: { ...entry.visibilitySnapshot.configValues },
                userValueSymbols: [...entry.visibilitySnapshot.userValueSymbols],
                userValues: entry.visibilitySnapshot.userValues.map(([k, v]) => [k, v]),
                valueSuppressedIds: [...entry.visibilitySnapshot.valueSuppressedIds],
            },
            unknownConfigBlocks: cloneUnknownBlocks(entry.unknownConfigBlocks),
            loadedConfigBaseline: entry.loadedConfigBaseline,
            configFileIsUtf8: entry.configFileIsUtf8,
            nodeCount: entry.nodeCount,
        };
    }

    public static async set(
        mainKconfigFile: string,
        configFile: string,
        parsedTreeRevision: ParsedTreeRevision,
        data: ConvergedStateEntry,
        workspaceFolder?: string,
        expectedConfigStamp?: string,
        shouldCommit?: () => boolean
    ): Promise<void> {
        if (!data || !Array.isArray(data.menus) || data.menus.length === 0) {
            return;
        }
        if (!parsedTreeRevision.isCurrent()) {
            return;
        }
        if (shouldCommit && !shouldCommit()) {
            return;
        }

        const clonedMenus = ParsedTreeCache.cloneMenus(data.menus);
        const clonedDefaults = Array.from(data.defaultValues.entries());
        const clonedSnapshot: ConvergedVisibilitySnapshot = {
            configValues: { ...data.visibilitySnapshot.configValues },
            userValueSymbols: [...data.visibilitySnapshot.userValueSymbols],
            userValues: data.visibilitySnapshot.userValues.map(([k, v]) => [k, v]),
            valueSuppressedIds: [...data.visibilitySnapshot.valueSuppressedIds],
        };
        const clonedUnknownBlocks = cloneUnknownBlocks(data.unknownConfigBlocks);

        const configFileStamp = await readFileStamp(configFile);
        if (configFileStamp === undefined || !parsedTreeRevision.isCurrent()) {
            return;
        }
        if (shouldCommit && !shouldCommit()) {
            return;
        }

        if (expectedConfigStamp !== undefined && configFileStamp !== expectedConfigStamp) {
            Logger.info(
                () => `[CONVERGED_STATE_CACHE] Skip caching because ${configFile} changed during initialization`
            );
            return;
        }

        const key = ConvergedStateCache.buildKey(mainKconfigFile, configFile);
        ConvergedStateCache.entries.set(key, {
            menus: clonedMenus,
            defaultValues: clonedDefaults,
            visibilitySnapshot: clonedSnapshot,
            unknownConfigBlocks: clonedUnknownBlocks,
            loadedConfigBaseline: data.loadedConfigBaseline,
            configFileIsUtf8: data.configFileIsUtf8,
            configFileStamp,
            parsedTreeRevision,
            workspaceFolder,
            nodeCount: data.nodeCount,
            lastUsedSeq: ++ConvergedStateCache.useCounter,
        });

        ConvergedStateCache.enforceCapacity(key);
        ConvergedStateCache.scheduleIdleEviction();
    }

    private static enforceCapacity(protectedKey: string): void {
        const totalNodes = (): number => {
            let sum = 0;
            for (const entry of ConvergedStateCache.entries.values()) {
                sum += entry.nodeCount;
            }
            return sum;
        };

        while (
            ConvergedStateCache.entries.size > 1 &&
            (ConvergedStateCache.entries.size > ConvergedStateCache.MAX_ENTRIES ||
                totalNodes() > ConvergedStateCache.MAX_TOTAL_NODES)
        ) {
            let lruKey: string | null = null;
            let lruSeq = Infinity;
            for (const [k, entry] of ConvergedStateCache.entries.entries()) {
                if (k === protectedKey) {
                    continue;
                }
                if (entry.lastUsedSeq < lruSeq) {
                    lruSeq = entry.lastUsedSeq;
                    lruKey = k;
                }
            }
            if (!lruKey) {
                break;
            }
            ConvergedStateCache.entries.delete(lruKey);
        }
    }
}
