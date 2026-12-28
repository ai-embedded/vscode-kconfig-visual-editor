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
import * as os from "os";
import { performance } from "perf_hooks";
import * as path from "path";
import { glob, hasMagic } from "glob";
import { Menu, menuType } from "./Menu";
import { sortPathsDeterministically } from "./pathOrdering";
import { MenuNode } from "./MenuNode";
import { ExpressionParser, ExprNode, ExprType } from "./ExpressionParser";
import { Logger } from "../logger/logger";
import { VisibilityManager } from "./VisibilityManager";
import { formatHelpText } from "./helpTextFormatter";
import { ConcurrentFileProcessor } from "./ConcurrentFileProcessor";
import { sealMergedDefaults } from "./sharedDefaults";

import { ABSENT_STAMP, sampleFileStamp, stampOfStat } from "./ParsedTreeCache";

export interface ParseSubPhases {
    buildNodeTreeMs: number;

    sourceResolveMs: number;
    readWaitMs: number;
    postProcessMs: number;
    unifyDefaultsMs: number;
}

export interface KconfigParserOptions {
    workspaceFolder: string;
    mainKconfigFile: string;

    env?: Record<string, string | undefined>;
}

export interface SourceGlobExpansion {
    pattern: string;
    matchedFiles: string[];
}

const READ_TIME_ABSENT_STAMP = ABSENT_STAMP;

const UNAME_RELEASE = os.release();

export * from "./kconfigLexer";
import {
    BLOCK_CONSTRUCT_KEYWORDS,
    CONFIGDEFAULT_KEYWORD,
    DEF_KEYWORD_TO_TYPE,
    END_KEYWORDS,
    HELP_KEYWORDS,
    SOURCE_KEYWORDS,
    TYPE_KEYWORD_TO_TYPE,
    commandArgument,
    expandStringLiteralEnvVars,
    extractHelpText,
    extractSymbolNameWithExpansion,
    expandMacroText,
    splitMacroArgs,
    findHelpBlock,
    KCONFIG_BUILTIN_FUNCTIONS,
    kconfigCommandKeyword,
    normalizeLineContinuations,
    parseDependsOnArgument,
    parsePromptArgument,
    parseRangeLine,
    parseVisibleIfArgument,
    resolveKconfigVariableValue,
    resolveRangeBounds,
    resolveSrctreeRoot,
    splitConditionalArgument,
    stripTrailingComment,
    tryParseAssignment,
    unescapeKconfigString,
    rangeBaseForType,
} from "./kconfigLexer";
import type { ParsedRangeLine } from "./kconfigLexer";
import { walkMenus } from "./menuTreeWalk";

const MICROTASK_YIELD: Promise<void> = Promise.resolve();

const M_CONST_PLACEHOLDER = "\u0000M_CONST\u0000";
const M_QUOTED_RE = /["']m["']/g;
const M_BARE_RE = /(^|[^A-Za-z0-9_$])m(?![A-Za-z0-9_])/g;
const HAS_STANDALONE_M_RE = /(?:^|[^A-Za-z0-9_$])m(?![A-Za-z0-9_])|["']m["']/;

function normalizeExprToken(s?: string | null): string | null {
    if (!s) {
        return null;
    }
    if (s === 'y') {
        return 'y';
    }
    const trimmed = s.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function wrapOrExpr(s: string): string {
    return s.includes('||') ? `(${s})` : s;
}

export class KconfigParser {

    private static readonly SOURCE_PREFETCH_BATCH_SIZE = 100;
    private static readonly SOURCE_PREFETCH_MAX_DEPTH = 8;

    private static readonly GLOB_MAGIC_CHARS = /[*?[\]{}()!+@\\]/;

    private static readonly BLOCK_NESTING_YIELD_INTERVAL = 32;

    private static readonly MAX_BLOCK_NESTING_DEPTH = 2000;

    private workspaceFolder: string;
    private mainKconfigFile: string;
    private currentId: number = 0;
    private visibilityManager: VisibilityManager;
    private exprParser: ExpressionParser;
    private variables: Map<string, { value: string; isRecursive: boolean }> = new Map();
    private srctreeRoot: string;

    private readonly env: Record<string, string | undefined>;

    private fileContentCache: Map<string, string[]> = new Map();

    private inFlightFileReads: Map<string, Promise<string[]>> = new Map();
    private allParsedFiles: Set<string> = new Set();

    private consumedExternalVariables: Map<string, string> = new Map();

    private failedFileReads: Set<string> = new Set();

    private readTimeStamps: Map<string, string> = new Map();

    private sourceGlobExpansions: Map<string, string[]> = new Map();

    private speculativeExpansionDepth: number = 0;
    private dependencySymbolSets: Map<string, ReadonlySet<string>> = new Map();
    private sourceResolveMs = 0;
    private readWaitMs = 0;
    private globMagicCache: Map<string, boolean> = new Map();
    private dirEntriesCache: Map<string, Promise<fs.Dirent[] | null>> = new Map();
    private lastParsedNodeCount = 0;
    private scheduledPrefetchFiles: Set<string> = new Set();
    private prefetchTasks: Set<Promise<void>> = new Set();
    private sourcePrefetchQueue: Array<{ filePath: string; depth: number } | undefined> = [];
    private sourcePrefetchQueueHead = 0;
    private sourcePrefetchWorkerRunning = false;
    private allowBackgroundPrefetch = false;
    private hasConfigDefault = false;

    private concurrentProcessor: ConcurrentFileProcessor;

    private activeParsingFiles: Set<string> = new Set();

    public static async create(options: KconfigParserOptions): Promise<KconfigParser> {
        const parser = new KconfigParser(options);
        return parser;
    }

    constructor(options: KconfigParserOptions) {
        this.workspaceFolder = options.workspaceFolder;
        this.mainKconfigFile = options.mainKconfigFile;
        this.env = options.env ?? process.env;
        this.visibilityManager = new VisibilityManager();
        this.exprParser = new ExpressionParser();

        this.concurrentProcessor = new ConcurrentFileProcessor();

        this.srctreeRoot = resolveSrctreeRoot(this.workspaceFolder, this.mainKconfigFile, this.env);
    }

    public getVisibilityManager(): VisibilityManager {
        return this.visibilityManager;
    }

    public getParsedFiles(): string[] {
        return Array.from(this.allParsedFiles);
    }

    public getConsumedExternalVariables(): ReadonlyMap<string, string> {
        return new Map(this.consumedExternalVariables);
    }

    public getSrctreeRoot(): string {
        return this.srctreeRoot;
    }

    public getMissingFiles(): string[] {
        const missing: string[] = [];
        for (const filePath of this.failedFileReads) {
            if (this.allParsedFiles.has(filePath)) {
                missing.push(filePath);
            }
        }
        return missing;
    }

    public getSourceGlobExpansions(): SourceGlobExpansion[] {
        return Array.from(this.sourceGlobExpansions, ([pattern, matchedFiles]) => ({
            pattern,
            matchedFiles: [...matchedFiles],
        }));
    }

    public getReadTimeStamps(): ReadonlyMap<string, string> {
        return new Map(this.readTimeStamps);
    }

    public getLastParsedNodeCount(): number {
        return this.lastParsedNodeCount;
    }

    public async parse(onMetrics?: (metrics: ParseSubPhases) => void): Promise<Menu[]> {
        Logger.info(() => `Starting Kconfig parsing from: ${this.mainKconfigFile}`);
        const _startTime = Date.now();
        const normalizedMain = path.normalize(this.mainKconfigFile);
        this.activeParsingFiles.clear();
        this.activeParsingFiles.add(normalizedMain);
        this.allParsedFiles.clear();
        this.allParsedFiles.add(normalizedMain);
        this.consumedExternalVariables.clear();
        this.failedFileReads.clear();
        this.sourceGlobExpansions.clear();
        this.dirEntriesCache.clear();
        this.sourceResolveMs = 0;
        this.readWaitMs = 0;
        this.lastParsedNodeCount = 0;
        this.speculativeExpansionDepth = 0;
        this.dependencySymbolSets.clear();
        this.scheduledPrefetchFiles.clear();
        this.prefetchTasks.clear();
        this.sourcePrefetchQueue = [];
        this.sourcePrefetchQueueHead = 0;
        this.sourcePrefetchWorkerRunning = false;
        this.allowBackgroundPrefetch = true;
        this.hasConfigDefault = false;

        try {

            const root = await this.buildNodeTree(this.mainKconfigFile);
            const treeBuiltAt = Date.now();

            this.propagateMenuConditions(root);

            this.mergeConfigDefaults(root);

            this.createImplicitMenus(root);

            this.flatten(root);

            const menus = this.convertToMenuArray(root);

            const collected = this.collectPostProcessGroups(menus);
            this.lastParsedNodeCount = collected.nodeCount;
            this.buildSelectRelationships(
                collected.menuMap,
                collected.multiGroups,
                collected.choiceMemberNames,
                collected.selectors
            );

            this.reResolveSplitSymbolRanges(collected.rangedMenus, collected.finalRangeTypes);

            this.unifySameNameSymbolTypes(collected.multiGroups, collected.finalExplicitTypes);

            const defaultsStartedAt = Date.now();
            this.unifySameNameSymbolDefaults(collected.multiGroups);

            const _endTime = Date.now();
            onMetrics?.({
                buildNodeTreeMs: treeBuiltAt - _startTime,
                sourceResolveMs: Math.round(this.sourceResolveMs),
                readWaitMs: Math.round(this.readWaitMs),
                postProcessMs: defaultsStartedAt - treeBuiltAt,
                unifyDefaultsMs: _endTime - defaultsStartedAt,
            });
            Logger.info(() => `Parsing completed in ${_endTime - _startTime}ms`);
            Logger.info(() => `Total menus parsed: ${menus.length}`);

            return menus;
        } catch (error) {
            Logger.error(`Error parsing Kconfig: ${error}`);
            throw error;
        } finally {
            this.allowBackgroundPrefetch = false;
            this.sourcePrefetchQueue = [];
            this.sourcePrefetchQueueHead = 0;
            this.activeParsingFiles.clear();
            this.dirEntriesCache.clear();
        }
    }

    private collectPostProcessGroups(menus: Menu[]): {
        nodeCount: number;
        rangedMenus: Menu[];
        finalRangeTypes: Map<string, menuType>;
        finalExplicitTypes: Map<string, menuType>;
        multiGroups: Map<string, Menu[]>;
        menuMap: Map<string, Menu>;
        choiceMemberNames: Set<string>;
        selectors: Menu[];
    } {
        let nodeCount = 0;
        const rangedMenus: Menu[] = [];
        const finalRangeTypes = new Map<string, menuType>();
        const finalExplicitTypes = new Map<string, menuType>();
        const firstNode = new Map<string, Menu>();
        const multiGroups = new Map<string, Menu[]>();
        const menuMap = new Map<string, Menu>();
        const choiceMemberNames = new Set<string>();
        const selectors: Menu[] = [];

        walkMenus(menus, (menu) => {
            nodeCount += 1;
            if (menu.select && menu.select.length > 0) {
                selectors.push(menu);
            }
            if (menu.type === menuType.choice) {
                if (menu.name && !menuMap.has(menu.name)) {
                    menuMap.set(menu.name, menu);
                }
                if (menu.children) {
                    for (const child of menu.children) {
                        if (child.name) {
                            choiceMemberNames.add(child.name);
                        }
                    }
                }

                return;
            }
            if (!menu.name) {
                return;
            }
            menuMap.set(menu.name, menu);
            if (menu.type === menuType.int || menu.type === menuType.hex) {
                finalRangeTypes.set(menu.name, menu.type);
            }
            if (menu.ranges && menu.ranges.length > 0) {
                rangedMenus.push(menu);
            }

            if (menu.declaredTypeExplicitly) {
                finalExplicitTypes.set(menu.name, menu.type);
            }
            let group = multiGroups.get(menu.name);
            if (group) {
                group.push(menu);
            } else {
                const first = firstNode.get(menu.name);
                if (first === undefined) {
                    firstNode.set(menu.name, menu);
                } else {
                    group = [first, menu];
                    multiGroups.set(menu.name, group);
                    firstNode.delete(menu.name);
                }
            }
        });

        return {
            nodeCount,
            rangedMenus,
            finalRangeTypes,
            finalExplicitTypes,
            multiGroups,
            menuMap,
            choiceMemberNames,
            selectors,
        };
    }

    private reResolveSplitSymbolRanges(
        rangedMenus: Menu[],
        finalTypes: Map<string, menuType>
    ): void {
        for (const menu of rangedMenus) {
            const ranges = menu.ranges;
            if (!ranges || ranges.length === 0) {
                continue;
            }
            const merged = finalTypes.get(menu.name);
            if (merged === undefined || merged === menu.type) {
                continue;
            }
            if (rangeBaseForType(merged) === rangeBaseForType(menu.type)) {
                continue;
            }
            let changed = false;
            for (const entry of ranges) {
                if (entry.lowToken === undefined || entry.highToken === undefined) {
                    continue;
                }
                const bounds = resolveRangeBounds(
                    { lowToken: entry.lowToken, highToken: entry.highToken, condition: entry.condition },
                    merged,
                    menu.name
                );
                if (!bounds) {

                    continue;
                }
                if (bounds.low !== entry.low || bounds.high !== entry.high) { /* intentionally empty */
                }
                entry.low = bounds.low;
                entry.high = bounds.high;
                changed = true;
            }
            if (changed) {

                const last = ranges[ranges.length - 1];
                menu.range = [last.low, last.high];
            }
        }
    }

    private unifySameNameSymbolTypes(
        multiGroups: Map<string, Menu[]>,
        finalType: Map<string, menuType>
    ): void {

        let unifiedNodes = 0;
        let unifiedSymbols = 0;
        for (const [name, group] of multiGroups) {
            const target = finalType.get(name);
            if (target === undefined) {
                continue;
            }
            let touched = false;
            for (const menu of group) {
                if (menu.type !== target) {
                    menu.type = target;

                    menu.declaredTypeExplicitly = true;
                    touched = true;
                    unifiedNodes += 1;
                }
            }
            if (touched) {
                unifiedSymbols += 1;
            }
        }
        if (unifiedNodes > 0) { /* intentionally empty */
        }
    }

    private unifySameNameSymbolDefaults(multiGroups: Map<string, Menu[]>): void {
        let unifiedSymbols = 0;
        let unifiedEntries = 0;
        for (const [, group] of multiGroups) {

            let hasDefaults = false;
            for (const node of group) {
                if (node.defaults && node.defaults.length > 0) {
                    hasDefaults = true;
                    break;
                }
            }
            if (!hasDefaults) {
                continue;
            }
            const merged: NonNullable<Menu['defaults']> = [];
            for (const node of group) {
                if (!node.defaults || node.defaults.length === 0) {
                    continue;
                }
                const dep = (node.dependsOn || "").trim();
                for (const def of node.defaults) {
                    if (dep === "") {
                        merged.push(def);
                        continue;
                    }
                    const own = (def.condition || "").trim();
                    merged.push({
                        value: def.value,
                        condition: own === "" ? dep : `(${own}) && (${dep})`,
                    });
                }
            }
            const shared = sealMergedDefaults(merged);
            for (const node of group) {
                node.defaults = shared ?? merged.map(def => ({ ...def }));
                unifiedEntries += 1;
            }
            unifiedSymbols += 1;
        }
        if (unifiedSymbols > 0) { /* intentionally empty */
        }
    }

    private async buildNodeTree(filepath: string): Promise<MenuNode> {
        const root = new MenuNode();
        root.is_menuconfig = true; // Root is treated as menuconfig
        root.node_type = 'menuconfig';

        const readStarted = performance.now();
        const lines = await this.readFile(filepath);
        this.readWaitMs += performance.now() - readStarted;
        await this.parseLines(lines, root, filepath);

        return root;
    }

    private async parseLines(
        lines: string[],
        parent: MenuNode,
        currentFile: string,
        startIndex: number = 0,
        endToken: string | null = null,
        depth: number = 0
    ): Promise<number> {

        if (depth > 0 && depth % KconfigParser.BLOCK_NESTING_YIELD_INTERVAL === 0) {
            await MICROTASK_YIELD;
        }

        let i = startIndex;
        while (i < lines.length) {
            const line = lines[i].trim();

            if (!line || line.startsWith('#')) {
                i++;
                continue;
            }

            const keyword = kconfigCommandKeyword(line);

            if (endToken !== null && keyword === endToken) {
                return i + 1;
            }

            if (endToken !== null && keyword !== null && END_KEYWORDS.has(keyword)) {
                Logger.warn(
                    `[BLOCK_PARSER] ${currentFile}:${i + 1}: found '${keyword}' while the innermost open block ` +
                    `expects '${endToken}' (a '${endToken}' is likely missing before this line); ` +
                    `'${keyword}' is handed back to the enclosing scope`
                );
                return i;
            }

            if (keyword === null) {
                i++;
                continue;
            }

            if (parent.node_type === 'menu') {
                if (keyword === 'visible') {
                    const cond = parseVisibleIfArgument(this.expandConditionText(commandArgument(line, keyword)));
                    if (cond) {
                        if (parent.visibility) {

                            parent.visibility = this.andExpr(parent.visibility, cond);
                        } else {
                            parent.visibility = cond;
                        }
                    }
                    i++;
                    continue;
                }
                if (keyword === 'depends') {
                    const dep = parseDependsOnArgument(this.expandConditionText(commandArgument(line, keyword)));
                    if (dep) {
                        if (parent.dep) {
                            parent.dep = this.andExpr(parent.dep, dep);
                        } else {
                            parent.dep = dep;
                        }

                        if (parent.item) {
                            parent.item.dependsOn = parent.dep || '';
                        }
                    }
                    i++;
                    continue;
                }
            }

            if (HELP_KEYWORDS.has(keyword)) {
                const { help, next } = this.readHelpText(lines, i, currentFile);
                if (parent.node_type === 'menu' && parent.item) {
                    parent.item.help = help;
                } else if (help) {
                    Logger.warn(
                        `[BLOCK_PARSER] ${currentFile}:${i + 1}: '${keyword}' has no entry to attach to ` +
                        `(enclosing block is '${parent.node_type ?? 'file scope'}'); the help text is dropped`
                    );
                }
                i = next;
                continue;
            }

            if (!BLOCK_CONSTRUCT_KEYWORDS.has(keyword)) {

                if (line.indexOf('=') !== -1) {
                    this.tryApplyAssignment(line);
                }
                i++;
                continue;
            }

            const argument = commandArgument(line, keyword);

            if (keyword === 'mainmenu') {

                const prompt = parsePromptArgument(argument, this.expandPromptText, this.expandConditionText);
                if (!prompt) {
                    Logger.warn(
                        `[BLOCK_PARSER] ${currentFile}:${i + 1}: 'mainmenu' requires a quoted title, statement ignored`
                    );
                    i++;
                    continue;
                }
                const title = prompt.text;

                if (!parent.prompt) {
                    parent.prompt = [title, 'y'];
                    parent.item = this.createMenu({
                        name: '',
                        title: title,
                        type: menuType.menu,
                        isMenuconfig: false,  // FIX: mainmenu is NOT a menuconfig, just a title container
                        isVisible: true,
                        hasPrompt: true,
                        isMainMenu: true,
                    });
                }
                i++;
                continue;
            }

            if (keyword === 'if') {
                this.assertBlockNestingDepth(depth + 1, currentFile, i, keyword);
                const condition = this.expandConditionText(stripTrailingComment(argument));

                const ifNode = new MenuNode();
                ifNode.node_type = 'if';
                ifNode.item = null; // if nodes have no item
                ifNode.prompt = null; // if nodes have no prompt
                ifNode.dep = condition;
                ifNode.parent = parent;
                ifNode.filename = currentFile;
                ifNode.linenr = i + 1;

                parent.addChild(ifNode);

                const nextIndex = await this.parseLines(lines, ifNode, currentFile, i + 1, 'endif', depth + 1);
                i = nextIndex;
                continue;
            }

            if (keyword === 'menu') {
                this.assertBlockNestingDepth(depth + 1, currentFile, i, keyword);

                const prompt = parsePromptArgument(argument, this.expandPromptText, this.expandConditionText);
                if (!prompt) {
                    Logger.warn(
                        `[BLOCK_PARSER] ${currentFile}:${i + 1}: 'menu' requires a quoted title, an empty title is used`
                    );
                }
                const title = prompt ? prompt.text : '';
                const titleCondition = prompt ? prompt.condition : 'y';

                const menuNode = new MenuNode();
                menuNode.node_type = 'menu';
                menuNode.is_menuconfig = false;  // FIX: menu is NOT menuconfig!
                menuNode.prompt = [title, titleCondition];
                menuNode.filename = currentFile;
                menuNode.linenr = i + 1;

                menuNode.item = this.createMenu({
                    name: '',
                    title: title,
                    type: menuType.menu,
                    isMenuconfig: false,  // FIX: menu should have isMenuconfig = false
                    isVisible: true,  // Menu nodes should always be visible
                    hasPrompt: true,  // Menu nodes have a title, so they have a prompt
                });

                parent.addChild(menuNode);

                i = await this.parseLines(lines, menuNode, currentFile, i + 1, 'endmenu', depth + 1);
                continue;
            }

            if (keyword === 'comment') {
                const commentNode = await this.parseComment(lines, i, currentFile, argument);
                if (commentNode) {
                    parent.addChild(commentNode);
                    i = commentNode.nextIndex ?? i + 1;
                } else {
                    i++;
                }
                continue;
            }

            if (keyword === 'choice') {

                this.assertBlockNestingDepth(depth + 1, currentFile, i, keyword);
                const choiceName = extractSymbolNameWithExpansion(argument, this.expandNameMacro);
                const choiceNode = await this.parseChoice(lines, i, currentFile, choiceName, depth + 1);
                if (choiceNode) {
                    parent.addChild(choiceNode);
                    i = choiceNode.nextIndex ?? i + 1;
                } else {
                    i++;
                }
                continue;
            }

            if (keyword === 'config' || keyword === 'menuconfig' || keyword === CONFIGDEFAULT_KEYWORD) {
                const configNode = this.parseConfig(
                    lines, i, currentFile, keyword === 'menuconfig', argument,
                    keyword === CONFIGDEFAULT_KEYWORD
                );
                if (configNode) {
                    parent.addChild(configNode);
                    i = configNode.nextIndex ?? i + 1;
                } else {
                    i++;
                }
                continue;
            }

            if (SOURCE_KEYWORDS.has(keyword)) {
                const resolveStarted = performance.now();
                const sourceResult = await this.parseSource(keyword, argument, currentFile);
                this.sourceResolveMs += performance.now() - resolveStarted;
                if (sourceResult) {

                    const sourceFiles = sourceResult.files;
                    if (sourceFiles.length > 1) {
                        void this.preloadSourceFiles(sourceFiles, line);
                    }
                    for (const normalizedSource of sourceFiles) {
                        if (this.activeParsingFiles.has(normalizedSource)) {
                            Logger.warn(`Detected recursive source include, skipping: ${normalizedSource}`);
                            continue;
                        }
                        this.allParsedFiles.add(normalizedSource);
                        const readStarted = performance.now();
                        const sourceLines = await this.readFile(normalizedSource);
                        this.readWaitMs += performance.now() - readStarted;
                        if (sourceLines.length === 0) {
                            if (!sourceResult.optional) {
                                Logger.warn(`Source file not found or empty: ${normalizedSource}`);
                            }
                            continue;
                        }
                        this.activeParsingFiles.add(normalizedSource);
                        try {

                            await this.parseLines(sourceLines, parent, normalizedSource, 0, null, depth);
                        } finally {
                            this.activeParsingFiles.delete(normalizedSource);
                        }
                    }
                } else {
                    Logger.warn(`Source directive failed: ${line}`);
                }
                i++;
                continue;
            }

            i++;
        }

        if (endToken !== null) {
            Logger.warn(
                `[BLOCK_PARSER] ${currentFile}: reached end of file while looking for '${endToken}' ` +
                `(block opened before line ${startIndex + 1}); the block is closed here`
            );
        }

        return i;
    }

    private tryApplyAssignment(trimmedLine: string): boolean {
        const assignment = tryParseAssignment(trimmedLine);
        if (!assignment) {
            return false;
        }

        const { name: varName, operator } = assignment;
        let value = assignment.value;

        if (operator === '+=') {
            const existing = this.variables.get(varName);
            const separator = existing && existing.value && !existing.value.endsWith(' ') ? ' ' : '';
            const appended = existing ? `${existing.value}${separator}${value}` : value;
            this.variables.set(varName, {
                value: appended,
                isRecursive: existing ? existing.isRecursive : true,
            });
            return true;
        }

        if (operator === ':=') {

            value = this.expandMacroTextWithFunctions(value);
        }
        this.variables.set(varName, {
            value,
            isRecursive: operator === '=',
        });
        return true;
    }

    private readHelpText(
        lines: string[],
        helpLineIndex: number,
        currentFile: string
    ): { help: string; next: number } {
        const block = findHelpBlock(lines, helpLineIndex, `${currentFile}:${helpLineIndex + 1}`);
        return {
            help: formatHelpText(extractHelpText(lines, block)),
            next: block.end > helpLineIndex ? block.end : helpLineIndex + 1,
        };
    }

    private assertBlockNestingDepth(
        depth: number,
        currentFile: string,
        lineIndex: number,
        keyword: string
    ): void {
        if (depth <= KconfigParser.MAX_BLOCK_NESTING_DEPTH) {
            return;
        }
        throw new Error(
            `[BLOCK_PARSER] ${currentFile}:${lineIndex + 1}: '${keyword}' is nested ${depth} blocks deep, ` +
            `which exceeds the maximum supported nesting depth of ${KconfigParser.MAX_BLOCK_NESTING_DEPTH}. ` +
            `This almost always means a missing 'endmenu'/'endif'/'endchoice' or a generated file; ` +
            `flatten the structure or split it across sourced files.`
        );
    }

    private parseConfig(
        lines: string[],
        startIndex: number,
        currentFile: string,
        isMenuconfig: boolean,
        argument: string,
        isConfigDefault: boolean = false
    ): MenuNode | null {
        const firstLine = lines[startIndex].trim();
        const _configName = extractSymbolNameWithExpansion(argument, this.expandNameMacro);

        if (!_configName) {

            Logger.warn(
                `[CONFIG_PARSER] ${currentFile}:${startIndex + 1}: could not read a symbol name from "${firstLine}", entry ignored`
            );
            return null;
        }

        const node = new MenuNode();
        node.node_type = isMenuconfig ? 'menuconfig' : 'config';
        node.is_menuconfig = isMenuconfig;
        node.filename = currentFile;
        node.linenr = startIndex + 1;

        let optionEnvDefaultIndex: number | undefined;

        const menu: Menu = this.createMenu({
            name: _configName,
            title: '',
            type: menuType.bool, // Default, will be updated
            isMenuconfig: isMenuconfig,
            linenr: startIndex + 1,
        });

        node.item = menu;

        let i = startIndex + 1;
        let hasPrompt = false;

        let pendingRanges: ParsedRangeLine[] | undefined;
        let unconditionalSelectTargets: Set<string> | undefined;
        let unconditionalImplyTargets: Set<string> | undefined;
        let selectTargetSet: Set<string> | undefined;
        let implyTargetSet: Set<string> | undefined;

        while (i < lines.length) {
            const line = lines[i].trim();

            if (!line || line.startsWith('#')) {
                i++;
                continue;
            }

            const keyword = kconfigCommandKeyword(line);
            if (keyword === null) {
                i++;
                continue;
            }

            if (BLOCK_CONSTRUCT_KEYWORDS.has(keyword)) {
                break;
            }

            if (END_KEYWORDS.has(keyword)) {
                break;
            }

            const argumentText = commandArgument(line, keyword);

            const declaredType = TYPE_KEYWORD_TO_TYPE[keyword];
            if (declaredType !== undefined) {
                menu.type = declaredType;

                menu.declaredTypeExplicitly = true;

                const prompt = argumentText ? parsePromptArgument(argumentText, this.expandPromptText, this.expandConditionText) : null;
                if (prompt) {
                    menu.title = prompt.text;
                    node.prompt = [prompt.text, prompt.condition];
                    hasPrompt = true;
                }
                i++;
                continue;
            }

            if (keyword === 'prompt') {
                const prompt = parsePromptArgument(argumentText, this.expandPromptText, this.expandConditionText);
                if (prompt) {
                    menu.title = prompt.text;
                    node.prompt = [prompt.text, prompt.condition];
                    hasPrompt = true;
                } else {
                    Logger.warn(
                        `[CONFIG_PARSER] ${currentFile}:${i + 1}: ${_configName} has a 'prompt' without a quoted string, ignored`
                    );
                }
                i++;
                continue;
            }

            if (keyword === 'depends') {
                const dep = parseDependsOnArgument(this.expandConditionText(argumentText));
                if (dep) {

                    if (node.explicit_dep) {
                        node.explicit_dep = `(${node.explicit_dep}) && (${dep})`;
                    } else {
                        node.explicit_dep = dep;
                    }

                    if (node.dep) {
                        node.dep = `(${node.dep}) && (${dep})`;
                    } else {
                        node.dep = dep;
                    }
                    menu.dependsOn = node.dep;
                }
                i++;
                continue;
            }

            const defType = DEF_KEYWORD_TO_TYPE[keyword];
            if (defType !== undefined || keyword === 'default') {

                const expandedArgument = this.expandDefaultValueText(argumentText);
                const split = splitConditionalArgument(expandedArgument);
                const value = split.value;

                const condition = split.condition
                    ? this.transformMForCondition(split.condition)
                    : split.condition;
                if (!value) {

                    if (!expandedArgument.trim()) {
                        Logger.warn(
                            `[DEFAULT_PARSER] ${currentFile}:${i + 1}: ${_configName} has a '${keyword}' without a value, ignored`
                        );
                        i++;
                        continue;
                    }
                    if (defType !== undefined) {
                        menu.type = defType;

                        menu.declaredTypeExplicitly = true;
                    }
                    if (!menu.defaults) {
                        menu.defaults = [];
                    }
                    menu.defaults.push({ value: "n", condition });
                    i++;
                    continue;
                }

                if (defType !== undefined) {
                    menu.type = defType;

                    menu.declaredTypeExplicitly = true;
                }

                if (!menu.defaults) {
                    menu.defaults = [];
                }
                menu.defaults.push({ value: this.expandDefaultValue(value), condition });
                i++;
                continue;
            }

            if (keyword === 'option') {
                const optionContent = stripTrailingComment(argumentText);
                if (optionContent.startsWith('env')) {
                    const envMatch = optionContent.match(/env\s*=\s*"?([A-Za-z0-9_]+)"?/);
                    if (envMatch) {
                        menu.optionEnvVar = envMatch[1];

                        optionEnvDefaultIndex = (menu.defaults ?? []).length;
                    }
                } else if (optionContent === 'defconfig_list') {
                    menu.optionDefconfigList = true;
                } else if (optionContent === 'modules') {
                    menu.optionModules = true;
                } else if (optionContent === 'allnoconfig_y') {
                    menu.optionAllnoconfigY = true;
                }
                i++;
                continue;
            }

            if (keyword === 'select') {
                const { value: selectTarget, condition } = splitConditionalArgument(this.expandConditionText(argumentText));
                if (selectTarget) {
                    if (!menu.select) {
                        menu.select = [];
                    }
                    if (!selectTargetSet) {
                        selectTargetSet = new Set(menu.select);
                    }
                    if (!selectTargetSet.has(selectTarget)) {
                        selectTargetSet.add(selectTarget);
                        menu.select.push(selectTarget);
                    }
                    if (!condition) {
                        if (!unconditionalSelectTargets) {
                            unconditionalSelectTargets = new Set<string>();
                        }
                        unconditionalSelectTargets.add(selectTarget);
                        if (menu.selectConditions) {
                            delete menu.selectConditions[selectTarget];
                        }
                    } else if (!unconditionalSelectTargets?.has(selectTarget)) {
                        if (!menu.selectConditions) {
                            menu.selectConditions = {};
                        }
                        const existing = menu.selectConditions[selectTarget];
                        menu.selectConditions[selectTarget] = existing
                            ? `(${existing}) || (${condition})`
                            : condition;
                    }
                }
                i++;
                continue;
            }

            if (keyword === 'imply') {
                const { value: target, condition } = splitConditionalArgument(this.expandConditionText(argumentText));
                if (target) {
                    if (!menu.implies) {
                        menu.implies = [];
                    }
                    if (!implyTargetSet) {
                        implyTargetSet = new Set(menu.implies);
                    }
                    if (!implyTargetSet.has(target)) {
                        implyTargetSet.add(target);
                        menu.implies.push(target);
                    }
                    if (!condition) {
                        if (!unconditionalImplyTargets) {
                            unconditionalImplyTargets = new Set<string>();
                        }
                        unconditionalImplyTargets.add(target);
                        if (menu.implyConditions) {
                            delete menu.implyConditions[target];
                        }
                    } else if (!unconditionalImplyTargets?.has(target)) {
                        if (!menu.implyConditions) {
                            menu.implyConditions = {};
                        }
                        const existing = menu.implyConditions[target];
                        menu.implyConditions[target] = existing
                            ? `(${existing}) || (${condition})`
                            : condition;
                    }
                }
                i++;
                continue;
            }

            if (keyword === 'range') {

                const parsedRange = parseRangeLine(this.expandConditionText(line), _configName);
                if (parsedRange) {
                    if (!pendingRanges) {
                        pendingRanges = [];
                    }
                    pendingRanges.push(parsedRange);
                }
                i++;
                continue;
            }

            if (HELP_KEYWORDS.has(keyword)) {
                const { help, next } = this.readHelpText(lines, i, currentFile);
                menu.help = help;

                i = next;
                continue;
            }

            if (this.tryApplyAssignment(line)) {
                i++;
                continue;
            }

            i++;
        }

        if (pendingRanges) {
            for (const parsedRange of pendingRanges) {
                const bounds = resolveRangeBounds(parsedRange, menu.type, _configName);
                if (!menu.ranges) {
                    menu.ranges = [];
                }
                if (!bounds) {

                    menu.ranges.push({
                        low: '',
                        high: '',
                        condition: parsedRange.condition,
                        lowToken: parsedRange.lowToken,
                        highToken: parsedRange.highToken,
                    });
                    continue;
                }
                menu.range = [bounds.low, bounds.high];

                menu.ranges.push({
                    low: bounds.low,
                    high: bounds.high,
                    condition: parsedRange.condition,
                    lowToken: parsedRange.lowToken,
                    highToken: parsedRange.highToken,
                });
            }
        }

        menu.hasPrompt = hasPrompt;
        if (node.dep && !menu.dependsOn) {
            menu.dependsOn = node.dep;
        }

        menu.isVisible = isMenuconfig ? true : hasPrompt;

        if (menu.optionEnvVar) {
            const envValue = this.env[menu.optionEnvVar];
            if (envValue !== undefined) {
                if (!menu.defaults) {
                    menu.defaults = [];
                }
                const insertAt = optionEnvDefaultIndex ?? menu.defaults.length;
                menu.defaults.splice(Math.min(insertAt, menu.defaults.length), 0, { value: envValue });
            }
        }

        node.nextIndex = i;

        node.is_configdefault = isConfigDefault;
        if (isConfigDefault) {
            this.hasConfigDefault = true;
            if (menu.defaults) {
                node.configdefaults = menu.defaults.map((d) => ({ ...d }));
            }
        }
        return node;
    }

    private async parseComment(
        lines: string[],
        startIndex: number,
        currentFile: string,
        argument: string
    ): Promise<MenuNode | null> {
        if (!argument) {
            Logger.warn(
                `[COMMENT_PARSER] ${currentFile}:${startIndex + 1}: 'comment' without a text, entry ignored`
            );
            return null;
        }

        const prompt = parsePromptArgument(argument, this.expandPromptText, this.expandConditionText);
        if (!prompt) {
            Logger.warn(
                `[COMMENT_PARSER] ${currentFile}:${startIndex + 1}: 'comment' requires a quoted text, entry ignored`
            );
            return null;
        }
        const title = prompt.text;

        const node = new MenuNode();
        node.node_type = "comment";
        node.is_menuconfig = false;
        node.filename = currentFile;
        node.linenr = startIndex + 1;

        const menu: Menu = this.createMenu({
            name: "",
            title,
            prompt: title,
            type: menuType.comment,
            isMenuconfig: false,
            hasPrompt: true,
            isVisible: true,
            linenr: startIndex + 1,
        });
        node.item = menu;

        const promptCond = prompt.condition;
        node.prompt = [title, promptCond];
        if (promptCond !== "y") {
            node.dep = promptCond;
            menu.dependsOn = promptCond;
        }

        let i = startIndex + 1;
        while (i < lines.length) {
            const line = lines[i].trim();

            if (!line || line.startsWith("#")) {
                i++;
                continue;
            }

            const keyword = kconfigCommandKeyword(line);
            if (keyword === null) {
                i++;
                continue;
            }

            if (BLOCK_CONSTRUCT_KEYWORDS.has(keyword) || END_KEYWORDS.has(keyword)) {
                break;
            }

            if (keyword === "depends") {
                const dep = parseDependsOnArgument(this.expandConditionText(commandArgument(line, keyword)));
                if (dep) {
                    node.dep = this.andExpr(node.dep, dep) ?? dep;
                    menu.dependsOn = node.dep || "";
                }
                i++;
                continue;
            }

            if (HELP_KEYWORDS.has(keyword)) {
                const { help, next } = this.readHelpText(lines, i, currentFile);
                menu.help = help;
                i = next;
                continue;
            }

            if (this.tryApplyAssignment(line)) {
                i++;
                continue;
            }

            i++;
        }

        node.nextIndex = i;
        return node;
    }

    private async parseChoice(
        lines: string[],
        startIndex: number,
        currentFile: string,
        choiceName?: string | null,
        depth: number = 0
    ): Promise<MenuNode | null> {
        const node = new MenuNode();
        node.node_type = 'choice';
        node.is_menuconfig = true; // Choices act like menuconfigs
        node.filename = currentFile;
        node.linenr = startIndex + 1;

        const menu: Menu = this.createMenu({
            name: choiceName || `choice_${this.currentId++}`,
            title: 'Choice', // Default title, will be updated if prompt is found
            type: menuType.choice,
            isMenuconfig: true,
        });

        node.item = menu;

        let i = startIndex + 1;
        let hasPrompt = false;

        while (i < lines.length) {
            const line = lines[i].trim();

            if (!line || line.startsWith('#')) {
                i++;
                continue;
            }

            const keyword = kconfigCommandKeyword(line);
            if (keyword === null) {
                i++;
                continue;
            }

            if (BLOCK_CONSTRUCT_KEYWORDS.has(keyword) || END_KEYWORDS.has(keyword)) {
                break;
            }

            const argument = commandArgument(line, keyword);

            if (keyword === 'prompt') {
                const prompt = parsePromptArgument(argument, this.expandPromptText, this.expandConditionText);
                if (prompt) {
                    menu.title = prompt.text;
                    node.prompt = [prompt.text, prompt.condition];
                    hasPrompt = true;
                }
                i++;
                continue;
            }

            if (TYPE_KEYWORD_TO_TYPE[keyword] !== undefined) {
                const prompt = argument ? parsePromptArgument(argument, this.expandPromptText, this.expandConditionText) : null;
                if (prompt) {
                    menu.title = prompt.text;
                    node.prompt = [prompt.text, prompt.condition];
                    hasPrompt = true;
                }

                const declared = TYPE_KEYWORD_TO_TYPE[keyword];
                if (declared === menuType.bool || declared === menuType.tristate) {
                    menu.choiceType = declared;
                }
                i++;
                continue;
            }

            if (keyword === 'depends') {
                const dep = parseDependsOnArgument(this.expandConditionText(argument));
                if (dep) {
                    node.dep = this.andExpr(node.dep, dep) ?? dep;
                    menu.dependsOn = node.dep || '';
                }
                i++;
                continue;
            }

            if (keyword === 'default') {
                const { value, condition } = splitConditionalArgument(this.expandConditionText(argument));
                if (value) {

                    if (!menu.defaults) {
                        menu.defaults = [];
                    }

                    menu.defaults.push({ value: this.expandDefaultValue(value), condition });
                }
                i++;
                continue;
            }

            if (HELP_KEYWORDS.has(keyword)) {
                const { help, next } = this.readHelpText(lines, i, currentFile);
                menu.help = help;
                i = next;
                continue;
            }

            if (keyword === 'optional') {
                menu.isOptional = true;
                i++;
                continue;
            }

            if (this.tryApplyAssignment(line)) {
                i++;
                continue;
            }

            i++;
        }

        node.nextIndex = await this.parseLines(lines, node, currentFile, i, 'endchoice', depth);

        if (node.dep) {
            menu.dependsOn = node.dep;
        }

        menu.hasPrompt = hasPrompt;

        menu.isVisible = true;

        if (!menu.choiceType && node.list) {
            const queue: MenuNode[] = [node.list];
            let cursor = 0;
            let inherited: menuType.bool | menuType.tristate | undefined;
            while (cursor < queue.length) {
                const current = queue[cursor++];
                if (current.item && (current.item as Menu).type === menuType.choice) {
                    continue; // 不跨进嵌套 choice
                }
                const candidate = current.item as Menu | undefined;
                if (candidate && (candidate.type === menuType.bool || candidate.type === menuType.tristate)) {
                    inherited = candidate.type;
                    break;
                }
                if (current.list) {
                    queue.push(current.list);
                }
                if (current.next) {
                    queue.push(current.next);
                }
            }
            if (inherited) {
                menu.choiceType = inherited;
            }
        }

        return node;
    }

    private flatten(root: MenuNode): void {

        const stack: Array<{ node: MenuNode; expanded: boolean }> = [{ node: root, expanded: false }];

        while (stack.length > 0) {
            const frame = stack.pop();
            if (!frame) {
                continue;
            }
            const { node, expanded } = frame;
            if (!node.list) {
                continue;
            }

            if (!expanded) {
                stack.push({ node, expanded: true });
                const childrenWithList: MenuNode[] = [];
                let current: MenuNode | null = node.list;
                while (current) {
                    if (current.list) {
                        childrenWithList.push(current);
                    }
                    current = current.next;
                }
                for (let i = childrenWithList.length - 1; i >= 0; i -= 1) {
                    stack.push({ node: childrenWithList[i], expanded: false });
                }
                continue;
            }

            let prev: MenuNode | null = null;
            let current: MenuNode | null = node.list;
            let flattenedAny = false;
            while (current) {
                const nextSibling: MenuNode | null = current.next;

                if (current.isIfNode() && current.list) {
                    const lastChild = this.flattenNode(current, prev);
                    if (lastChild) {
                        prev = lastChild;
                        flattenedAny = true;
                    } else {
                        prev = current;
                    }
                } else if (current.isIfNode()) {

                    if (prev) {
                        prev.next = nextSibling;
                    } else {
                        node.list = nextSibling;
                    }
                    current.next = null;
                    flattenedAny = true;
                } else {
                    prev = current;
                }
                current = nextSibling;
            }
            if (flattenedAny) {
                node.invalidateChildTail();
            }
        }
    }

    private flattenNode(nodeToFlatten: MenuNode, prevSibling?: MenuNode | null): MenuNode | null {
        if (!nodeToFlatten.list || !nodeToFlatten.parent) {
            return null;
        }

        const parent = nodeToFlatten.parent;
        const firstChild = nodeToFlatten.list;

        let child: MenuNode | null = firstChild;
        let lastChild: MenuNode = firstChild;
        while (child) {

            child.parent = parent;

            if (nodeToFlatten.dep) {
                if (nodeToFlatten.isIfNode()) {

                    if (child.if_dep) {

                        if (child.if_dep.includes('||') || nodeToFlatten.dep.includes('||')) {
                            child.if_dep = `(${child.if_dep}) && (${nodeToFlatten.dep})`;
                        } else {
                            child.if_dep = `${child.if_dep} && ${nodeToFlatten.dep}`;
                        }
                    } else {
                        child.if_dep = nodeToFlatten.dep;
                    }

                    if (!child.dep) {
                        child.dep = nodeToFlatten.dep;
                        if (child.item) {
                            child.item.dependsOn = child.dep;
                        }
                    }
                } else {

                    if (child.dep) {

                        if (child.dep.includes('||') || nodeToFlatten.dep.includes('||')) {
                            child.dep = `(${child.dep}) && (${nodeToFlatten.dep})`;
                        } else {
                            child.dep = `${child.dep} && ${nodeToFlatten.dep}`;
                        }
                    } else {
                        child.dep = nodeToFlatten.dep;
                    }
                }

                if (!nodeToFlatten.isIfNode() && child.item) {
                    const childItem = child.item;
                    const childDep = child.dep;
                    childItem.dependsOn = childDep;
                }
            }

            lastChild = child;
            child = child.next;
        }

        if (prevSibling !== undefined) {
            if (prevSibling === null) {
                parent.list = firstChild;
            } else {
                prevSibling.next = firstChild;
            }
        } else if (parent.list === nodeToFlatten) {

            parent.list = firstChild;
        } else {

            let prev = parent.list;
            while (prev && prev.next !== nodeToFlatten) {
                prev = prev.next;
            }
            if (prev) {
                prev.next = firstChild;
            }
        }

        lastChild.next = nodeToFlatten.next;

        nodeToFlatten.list = null;
        nodeToFlatten.next = null;

        if (prevSibling === undefined) {
            parent.invalidateChildTail();
        }
        nodeToFlatten.invalidateChildTail();
        return lastChild;
    }

    private mergeConfigDefaults(root: MenuNode): void {
        if (!this.hasConfigDefault) {
            return;
        }

        const definitions = new Map<string, MenuNode>();
        const pending: MenuNode[] = [];

        const collect = (node: MenuNode): void => {
            let child = node.list;
            while (child) {
                const next = child.next;
                const name = child.item?.name;
                if (child.is_configdefault) {
                    pending.push(child);
                } else if (name && !definitions.has(name)) {
                    definitions.set(name, child);
                }
                collect(child);
                child = next;
            }
        };
        collect(root);

        if (pending.length === 0) {
            return;
        }

        const toDetach = new Set<MenuNode>();
        for (const node of pending) {
            const name = node.item?.name;
            if (!name || !node.configdefaults || node.configdefaults.length === 0) {
                toDetach.add(node);
                continue;
            }
            let target = definitions.get(name);
            if (!target || !target.item) {
                target = node;
                node.is_configdefault = false;
                node.node_type = 'config';
                node.is_menuconfig = false;
                if (node.item) {
                    node.item.hasPrompt = false;
                    node.item.isMenuconfig = false;
                }
                definitions.set(name, node);
                continue;
            }
            if (!target.item.defaults) {
                target.item.defaults = [];
            }
            const inheritedDep = node.dep || undefined;
            for (const def of node.configdefaults) {
                target.item.defaults.push({
                    ...def,
                    condition: this.andExpr(def.condition, inheritedDep) || undefined,
                });
            }
            toDetach.add(node);
        }

        if (toDetach.size > 0) {
            const affectedParents = new Set<MenuNode>();
            for (const node of toDetach) {
                if (node.parent) {
                    affectedParents.add(node.parent);
                }
            }
            for (const parent of affectedParents) {
                if (!parent.list) {
                    continue;
                }
                let prev: MenuNode | null = null;
                let child: MenuNode | null = parent.list;
                let detached = false;
                while (child) {
                    const next: MenuNode | null = child.next;
                    if (toDetach.has(child)) {
                        if (prev) {
                            prev.next = next;
                        } else {
                            parent.list = next;
                        }
                        child.next = null;
                        detached = true;
                    } else {
                        prev = child;
                    }
                    child = next;
                }
                if (detached) {
                    parent.invalidateChildTail();
                }
            }
        }
    }

    private propagateMenuConditions(root: MenuNode): void {
        const rec = (node: MenuNode, inheritedVisible?: string | null): void => {

            const curVisible = this.andExpr(inheritedVisible || undefined, node.node_type === 'menu' ? node.visibility || undefined : undefined);

            let child = node.list;
            while (child) {

                if (node.dep) {
                    child.dep = this.andExpr(child.dep || undefined, node.dep) || child.dep || node.dep;
                }

                const promptCond = child.prompt ? (child.prompt[1] || 'y') : 'y';
                const menuVisible = child.node_type === 'menu' ? child.visibility || undefined : undefined;

                let combinedCondition = this.andExpr(promptCond, curVisible || undefined);
                combinedCondition = this.andExpr(combinedCondition || undefined, menuVisible);
                combinedCondition = this.andExpr(combinedCondition || undefined, child.dep || undefined);

                if (child.item && child.prompt) {
                    child.prompt = [child.prompt[0], combinedCondition || 'y'];
                }

                if (child.item) {

                    child.item.dependsOn = child.dep || '';
                    child.item.promptCondition = combinedCondition || '';

                    if (child.node_type === 'menu') {
                        child.item.visibility = child.visibility || '';
                    }
                }

                const nextInherited = curVisible || null;
                if (child.list) rec(child, nextInherited);
                child = child.next as MenuNode | null;
            }
        };

        rec(root, null);
    }

    private andExpr(a?: string | null, b?: string | null): string | null {
        const A = normalizeExprToken(a);
        const B = normalizeExprToken(b);
        if (!A || A === 'y') return B;
        if (!B || B === 'y') return A;
        return `${wrapOrExpr(A)} && ${wrapOrExpr(B)}`;
    }

    private createImplicitMenus(root: MenuNode): void {

        const nodeDepSymbolsCache = new Map<MenuNode, ReadonlySet<string> | null>();
        const getNodeDepSymbols = (target: MenuNode): ReadonlySet<string> | null => {
            const cached = nodeDepSymbolsCache.get(target);
            if (cached !== undefined) {
                return cached;
            }
            const dependency = target.isIfNode()
                ? (target.dep || null)
                : this.implicitMenuDependencyOf(target);
            const symbols = dependency ? this.getDependencySymbols(dependency) : null;
            nodeDepSymbolsCache.set(target, symbols);
            return symbols;
        };

        const stack: MenuNode[] = [root];
        while (stack.length > 0) {
            const node = stack.pop();
            if (!node) {
                continue;
            }

            this.nestPredecessorChainIfNeeded(node, getNodeDepSymbols);

            let child = node.list;
            while (child) {

                if (
                    child.item &&
                    child.item.name &&
                    child.node_type !== 'choice' &&
                    child.node_type !== 'menu'
                ) {
                    let cur = child;
                    const primaryOwner = child.item.name;
                    let dependencyOwners: Set<string> | undefined;

                    while (cur.next) {
                        const nextNode = cur.next;

                        let shouldBecomeChild = false;
                        const symbols = getNodeDepSymbols(nextNode);
                        if (symbols) {
                            if (dependencyOwners) {
                                for (const symbol of symbols) {
                                    if (dependencyOwners.has(symbol)) {
                                        shouldBecomeChild = true;
                                        break;
                                    }
                                }
                            } else if (symbols.has(primaryOwner)) {
                                shouldBecomeChild = true;
                            }
                        }

                        if (shouldBecomeChild) {
                            if (nextNode.item && nextNode.item.name && nextNode.item.name !== primaryOwner) {
                                if (!dependencyOwners) {
                                    dependencyOwners = new Set<string>([primaryOwner, nextNode.item.name]);
                                } else {
                                    dependencyOwners.add(nextNode.item.name);
                                }
                            }
                            cur = nextNode; // Move to next to continue checking
                        } else {

                            break;
                        }
                    }

                    if (cur !== child) {

                        const firstDependent = child.next;
                        const lastDependent = cur;
                        const afterLast = cur.next;

                        let temp = firstDependent;
                        while (temp) {
                            temp.parent = child;
                            if (temp === lastDependent) break;
                            temp = temp.next;
                        }

                        child.next = afterLast;

                        child.list = firstDependent;
                        lastDependent!.next = null;

                        node.invalidateChildTail();
                        child.invalidateChildTail();
                    }
                }

                if (child.list) {
                    stack.push(child);
                }

                child = child.next;
            }
        }
    }

    private nestPredecessorChainIfNeeded(
        node: MenuNode,
        getNodeDepSymbols: (target: MenuNode) => ReadonlySet<string> | null
    ): void {
        const current = node.list;
        if (!current || !current.next) {
            return; // 0 或 1 个孩子，无事可做
        }

        let probe = current;
        while (probe.next) {
            const nextNode = probe.next;
            if (!probe.item?.name || !nextNode.item?.name) {
                return; // 匿名节点（choice 容器等）走慢路径
            }
            const depSymbols = getNodeDepSymbols(nextNode);
            if (!depSymbols || !depSymbols.has(probe.item.name)) {
                return; // 不是"依赖紧前驱"的纯链
            }
            probe = nextNode;
        }

        const head = node.list!;
        let prev: MenuNode = head;
        let cursor: MenuNode | null = head.next;
        while (cursor) {
            const next: MenuNode | null = cursor.next;
            prev.list = cursor;
            cursor.parent = prev;
            cursor.next = null;
            prev.invalidateChildTail();
            prev = cursor;
            cursor = next;
        }
        node.invalidateChildTail();
    }

    private implicitMenuDependencyOf(node: MenuNode): string | null {
        if (node.prompt) {
            const promptCond = node.prompt[1];
            if (promptCond && promptCond !== 'y') {
                return promptCond;
            }
        }
        return node.dep || node.explicit_dep || null;
    }

    private getDependencySymbols(dependency: string): ReadonlySet<string> {
        const cacheKey = dependency.trim();
        const cached = this.dependencySymbolSets.get(cacheKey);
        if (cached) {
            return cached;
        }

        const symbols = new Set<string>();
        try {
            this.collectDependencySymbols(this.exprParser.parse(cacheKey), symbols);
        } catch (error) {
            Logger.warn(`[IMPLICIT_MENU] Failed to parse dependency expression "${dependency}": ${error}`);
        }
        this.dependencySymbolSets.set(cacheKey, symbols);
        return symbols;
    }

    private collectDependencySymbols(expr: ExprNode, into: Set<string>): void {
        switch (expr.type) {
            case ExprType.SYMBOL:
                into.add(expr.value as string);
                return;
            case ExprType.AND:
                if (expr.left) {
                    this.collectDependencySymbols(expr.left, into);
                }
                if (expr.right) {
                    this.collectDependencySymbols(expr.right, into);
                }
                return;
            case ExprType.EQUAL: {
                const left = expr.left;
                const right = expr.right;
                if (left && right && left.type === ExprType.SYMBOL && right.type === ExprType.SYMBOL) {
                    if (right.value === 'y' || right.value === 'm') {
                        into.add(left.value as string);
                    }
                    if (left.value === 'y' || left.value === 'm') {
                        into.add(right.value as string);
                    }
                }
                return;
            }
            case ExprType.UNEQUAL: {
                const left = expr.left;
                const right = expr.right;
                if (left && right && left.type === ExprType.SYMBOL && right.type === ExprType.SYMBOL) {
                    if (right.value === 'n') {
                        into.add(left.value as string);
                    }
                    if (left.value === 'n') {
                        into.add(right.value as string);
                    }
                }
                return;
            }
            default:

                return;
        }
    }

    private convertToMenuArray(root: MenuNode): Menu[] {
        const menus: Menu[] = [];

        if (root.item && root.prompt) {
            const mainMenu = root.item;
            mainMenu.indentLevel = 0;
            mainMenu.children = [];
            mainMenu.isCollapsed = false;  // Mainmenu should always be expanded

            let child: MenuNode | null = root.list;
            while (child) {
                if (child.item) {

                    if (child.item.type === 'menu' || child.item.isMenuconfig) {
                        child.item.isCollapsed = child.item.isCollapsed ?? true; // Default to collapsed
                    }
                    this.convertChildNode(child, mainMenu.children);
                }
                child = child.next as MenuNode | null;
            }

            menus.push(mainMenu);
        } else {

            this.convertNode(root, menus, true);
        }

        return menus;
    }

    private convertNode(node: MenuNode, menus: Menu[], isRoot: boolean = false): void {

        if (!isRoot && node.item) {
            this.convertChildNode(node, menus);
        } else if (isRoot) {

            let child: MenuNode | null = node.list;
            while (child) {
                this.convertNode(child, menus, false);
                child = child.next as MenuNode | null;
            }
        }
    }

    private convertChildNode(node: MenuNode, parentChildren: Menu[]): void {
        if (!node.item) {
            return;
        }

        const emit = (current: MenuNode, target: Menu[], indent: number): Menu => {
            const menu = current.item as Menu;
            menu.indentLevel = indent;

            menu.shouldIndentChildren = current.list !== null;

            if (menu.isMenuconfig) {
                menu.isCollapsed = menu.isCollapsed ?? false;
            }

            target.push(menu);

            if (current.list) {
                if (menu.children) {
                    menu.children.length = 0;
                } else {
                    menu.children = [];
                }
            }
            return menu;
        };

        const rootIndent = node.calculateIndent();
        const rootMenu = emit(node, parentChildren, rootIndent);
        if (!node.list) {
            return;
        }

        const nextSiblings: (MenuNode | null)[] = [node.list];
        const targets: Menu[][] = [rootMenu.children];
        const indents: number[] = [rootIndent + node.indentContribution()];

        while (nextSiblings.length > 0) {
            const top = nextSiblings.length - 1;
            const child = nextSiblings[top];
            if (!child) {
                nextSiblings.pop();
                targets.pop();
                indents.pop();
                continue;
            }
            nextSiblings[top] = child.next as MenuNode | null;

            if (!child.item) {
                continue;
            }

            const childMenu = emit(child, targets[top], indents[top]);
            if (child.list) {
                nextSiblings.push(child.list);
                targets.push(childMenu.children);
                indents.push(indents[top] + child.indentContribution());
            }
        }
    }

    private createMenu(options: Partial<Menu>): Menu {
        return {
            id: `menu-${this.currentId++}`,
            name: options.name || '',
            title: options.title || '',
            type: options.type || menuType.bool,
            value: options.value ?? null,
            help: options.help || '',
            range: options.range || [],
            isVisible: options.isVisible ?? true,
            isCollapsed: options.isCollapsed ?? false,
            isMenuconfig: options.isMenuconfig ?? false,
            hasPrompt: options.hasPrompt ?? false,
            dependsOn: options.dependsOn || '',
            select: options.select || [],
            selectedBy: options.selectedBy || [],
            children: options.children || [],
            indentLevel: options.indentLevel ?? 0,
            isMainMenu: options.isMainMenu ?? false,
            optionEnvVar: options.optionEnvVar ?? null,
            optionDefconfigList: options.optionDefconfigList ?? false,
            optionModules: options.optionModules ?? false,
            optionAllnoconfigY: options.optionAllnoconfigY ?? false,
            implies: options.implies ? [...options.implies] : [],
            implyConditions: options.implyConditions ? { ...options.implyConditions } : undefined,
            autoImpliedValue: options.autoImpliedValue,
            allowedTristateValues: options.allowedTristateValues ? [...options.allowedTristateValues] : undefined,

            linenr: options.linenr,
            menuPath: options.menuPath,
            directDepValue: options.directDepValue,
            directDepExpr: options.directDepExpr,
            prompt: options.prompt || options.title || '',
            selectInfo: options.selectInfo,
            selectedByInfo: options.selectedByInfo,
            implyInfo: options.implyInfo,
        };
    }

    private async readFile(filepath: string): Promise<string[]> {

        const cached = this.fileContentCache.get(filepath);
        if (cached !== undefined) {
            return cached;
        }

        let inflight = this.inFlightFileReads.get(filepath);
        while (inflight) {
            await inflight.catch(() => undefined);
            const settled = this.fileContentCache.get(filepath);
            if (settled !== undefined) {
                return settled;
            }

            const next = this.inFlightFileReads.get(filepath);
            if (next === inflight) {
                break;
            }
            inflight = next;
        }

        const task = this.readFileFromDisk(filepath);
        this.inFlightFileReads.set(filepath, task);
        try {
            return await task;
        } finally {
            if (this.inFlightFileReads.get(filepath) === task) {
                this.inFlightFileReads.delete(filepath);
            }
        }
    }

    private async readFileFromDisk(filepath: string): Promise<string[]> {
        try {
            const handle = await fs.promises.open(filepath, 'r');
            let content: string;
            try {
                const stat = await handle.stat();
                content = await handle.readFile('utf-8');
                this.readTimeStamps.set(path.normalize(filepath), stampOfStat(stat));
            } finally {
                await handle.close();
            }

            const lines = normalizeLineContinuations(
                content.indexOf('\r') === -1 ? content.split('\n') : content.split(/\r?\n/)
            );

            this.fileContentCache.set(filepath, lines);
            this.scheduleSourcePrefetch(lines, filepath, 0);

            return lines;
        } catch (error) {
            const err = error as NodeJS.ErrnoException;
            this.failedFileReads.add(path.normalize(filepath));
            if (err && err.code === "ENOENT") {
                this.readTimeStamps.set(path.normalize(filepath), READ_TIME_ABSENT_STAMP);
                return [];
            }

            this.readTimeStamps.set(path.normalize(filepath), await sampleFileStamp(filepath));
            Logger.warn(`Failed to read file ${filepath}: ${error}`);
            return [];
        }
    }

    private async readFilesDeduplicated(files: string[]): Promise<Map<string, string[]>> {
        const loaded = new Map<string, string[]>();
        const toRead: string[] = [];
        const queued = new Set<string>();

        for (const file of files) {
            if (this.fileContentCache.has(file) || this.inFlightFileReads.has(file) || queued.has(file)) {
                continue;
            }
            queued.add(file);
            toRead.push(file);
        }

        if (toRead.length === 0) {
            return loaded;
        }

        const tasks = toRead.map((file) => {
            const task = this.concurrentProcessor.readFileLimitedWithStamp(file).then(
                async (result) => {
                    if (result.content === null) {
                        this.failedFileReads.add(path.normalize(file));

                        this.readTimeStamps.set(path.normalize(file), await sampleFileStamp(file));
                        return [];
                    }

                    this.readTimeStamps.set(path.normalize(file), result.stamp);
                    const existing = this.fileContentCache.get(file);
                    if (existing !== undefined) {
                        return existing;
                    }

                    const lines = normalizeLineContinuations(
                        result.content.indexOf('\r') === -1
                            ? result.content.split('\n')
                            : result.content.split(/\r?\n/)
                    );
                    this.fileContentCache.set(file, lines);
                    loaded.set(file, lines);
                    return lines;
                },
                async (error) => {
                    this.failedFileReads.add(path.normalize(file));

                    this.readTimeStamps.set(path.normalize(file), await sampleFileStamp(file));
                    Logger.warn(`Failed to read file ${file}: ${error}`);
                    return [];
                }
            );
            this.inFlightFileReads.set(file, task);
            return { file, task };
        });

        try {
            await Promise.all(tasks.map((entry) => entry.task));
        } finally {
            for (const { file, task } of tasks) {
                if (this.inFlightFileReads.get(file) === task) {
                    this.inFlightFileReads.delete(file);
                }
            }
        }

        return loaded;
    }

    private async parseSource(
        keyword: string,
        argument: string,
        currentFile: string,
        options?: { suppressWarnings?: boolean; speculative?: boolean }
    ): Promise<{ files: string[]; optional: boolean } | null> {
        if (!SOURCE_KEYWORDS.has(keyword)) {
            return null;
        }
        const directive = keyword;
        let sourcePath = this.unquoteSourcePath(stripTrailingComment(argument).trim());
        if (!sourcePath) {
            return null;
        }

        const optional = directive.startsWith('o') || directive.startsWith('g');
        const isRelativeDirective = directive === 'rsource' || directive === 'orsource' || directive === 'grsource';
        const srctreeRoot = this.srctreeRoot;

        const speculative = options?.speculative === true;
        if (speculative) {
            this.speculativeExpansionDepth += 1;
        }
        try {
            sourcePath = this.expandVariables(sourcePath);
        } finally {
            if (speculative) {
                this.speculativeExpansionDepth -= 1;
            }
        }

        const baseDir = path.isAbsolute(sourcePath)
            ? ''
            : (isRelativeDirective ? path.dirname(currentFile) : srctreeRoot);
        const resolvedPattern = path.join(baseDir, sourcePath);

        if (this.pathHasGlobMagic(sourcePath)) {

            if (speculative) {
                return null;
            }
            try {
                const files = await this.resolveGlob(resolvedPattern);

                this.sourceGlobExpansions.set(resolvedPattern, files);

                if (files.length === 0 && !optional && !options?.suppressWarnings) {
                    Logger.warn(`Source directive matched zero files: ${resolvedPattern}`);
                    return null;
                }
                return { files, optional };
            } catch (error) {
                if (!optional && !options?.suppressWarnings) {
                    Logger.warn(`Failed to glob ${resolvedPattern}: ${error}`);
                }
                return null;
            }
        } else {

            return { files: [resolvedPattern], optional };
        }
    }

    private readDirCached(dir: string): Promise<fs.Dirent[] | null> {
        let pending = this.dirEntriesCache.get(dir);
        if (!pending) {
            pending = fs.promises.readdir(dir, { withFileTypes: true }).catch(() => null);
            this.dirEntriesCache.set(dir, pending);
        }
        return pending;
    }

    private async fastSimpleGlob(pattern: string): Promise<string[] | null> {
        if (process.platform === 'win32' && pattern.includes('/')) {
            return null;
        }
        if (/[?[\]{}!+@\\]/.test(pattern)) {
            return null;
        }
        const firstStar = pattern.indexOf('*');
        if (firstStar === -1 || pattern.indexOf('*', firstStar + 1) !== -1) {
            return null;
        }
        const dirEnd = pattern.lastIndexOf(path.sep);
        if (dirEnd <= 0) {
            return null;
        }
        const base = pattern.slice(0, dirEnd);
        const rest = pattern.slice(dirEnd + 1);
        if (rest.includes('*')) {
            const star = rest.indexOf('*');
            const prefix = rest.slice(0, star);
            const suffix = rest.slice(star + 1);
            const entries = await this.readDirCached(base);
            if (!entries) {
                return [];
            }
            const out: string[] = [];
            for (const entry of entries) {
                if (entry.name.startsWith('.')) {
                    continue;
                }
                if (
                    entry.name.length < prefix.length + suffix.length ||
                    !entry.name.startsWith(prefix) ||
                    !entry.name.endsWith(suffix)
                ) {
                    continue;
                }
                const fullPath = path.join(base, entry.name);
                if (entry.isFile()) {
                    out.push(fullPath);
                } else if (entry.isSymbolicLink()) {
                    try {
                        if (!(await fs.promises.stat(fullPath)).isDirectory()) {
                            out.push(fullPath);
                        }
                    } catch { /* intentionally empty */

                    }
                }
            }
            return out;
        }
        const starSep = pattern.indexOf(`${path.sep}*${path.sep}`);
        if (starSep <= 0) {
            return null;
        }
        const parent = pattern.slice(0, starSep);
        const tail = pattern.slice(starSep + 3);
        if (!tail || tail === '.' || tail === '..' || tail.includes(path.sep)) {
            return null;
        }
        const entries = await this.readDirCached(parent);
        if (!entries) {
            return [];
        }
        const out: string[] = [];
        await Promise.all(entries.map(async (entry) => {
            if (entry.name.startsWith('.')) {
                return;
            }
            if (!entry.isDirectory() && !entry.isSymbolicLink()) {
                return;
            }
            const fullPath = path.join(parent, entry.name, tail);
            try {
                if (!(await fs.promises.stat(fullPath)).isDirectory()) {
                    out.push(fullPath);
                }
            } catch { /* intentionally empty */

            }
        }));
        return out;
    }

    private async resolveGlob(resolvedPattern: string): Promise<string[]> {
        const matched = (await this.fastSimpleGlob(resolvedPattern)) ?? await glob(resolvedPattern, { nodir: true });

        return this.deduplicateSourceFiles(
            sortPathsDeterministically(matched.map((file) => path.normalize(file))),
            true
        );
    }

    private unquoteSourcePath(raw: string): string {
        const first = raw[0];
        if (first === '"' || first === "'") {
            if (raw.length >= 2 && raw[raw.length - 1] === first) {
                return unescapeKconfigString(raw.slice(1, -1)).trim();
            }
            return raw.slice(1).trim();
        }
        return raw;
    }

    private pathHasGlobMagic(sourcePath: string): boolean {
        if (!KconfigParser.GLOB_MAGIC_CHARS.test(sourcePath)) {
            return false;
        }
        const cached = this.globMagicCache.get(sourcePath);
        if (cached !== undefined) {
            return cached;
        }
        const result = hasMagic(sourcePath);
        this.globMagicCache.set(sourcePath, result);
        return result;
    }

    private collectSourceDirectives(lines: string[]): Array<{ keyword: string; argument: string }> {
        if (!lines || lines.length === 0) {
            return [];
        }

        const directives: Array<{ keyword: string; argument: string }> = [];
        for (const rawLine of lines) {

            if (rawLine.indexOf("source") === -1) {
                continue;
            }
            const line = rawLine.trim();

            const keyword = kconfigCommandKeyword(line);
            if (
                line &&
                keyword !== null &&
                SOURCE_KEYWORDS.has(keyword) &&
                !line.includes("$(")
            ) {
                directives.push({ keyword, argument: commandArgument(line, keyword) });
            }
        }
        return directives;
    }

    private scheduleSourcePrefetch(lines: string[], currentFile: string, depth: number): void {
        if (!this.allowBackgroundPrefetch) {
            return;
        }
        if (!lines || lines.length === 0 || depth >= KconfigParser.SOURCE_PREFETCH_MAX_DEPTH) {
            return;
        }

        const directives = this.collectSourceDirectives(lines);
        if (directives.length === 0) {
            return;
        }

        const task = (async () => {
            const nextDepth = depth + 1;
            for (const directive of directives) {
                const sourceResult = await this.parseSource(
                    directive.keyword,
                    directive.argument,
                    currentFile,

                    { suppressWarnings: true, speculative: true }
                );
                if (!sourceResult || !sourceResult.files || sourceResult.files.length === 0) {
                    continue;
                }
                for (const normalized of sourceResult.files) {
                    if (this.fileContentCache.has(normalized)) {
                        continue;
                    }
                    if (this.scheduledPrefetchFiles.has(normalized)) {
                        continue;
                    }
                    this.scheduledPrefetchFiles.add(normalized);
                    this.sourcePrefetchQueue.push({ filePath: normalized, depth: nextDepth });
                }
            }
            this.ensureSourcePrefetchWorker();
        })().catch(() => { /* intentionally empty */
        });

        this.prefetchTasks.add(task);
        task.finally(() => {
            this.prefetchTasks.delete(task);
        }).catch(() => undefined);
    }

    private ensureSourcePrefetchWorker(): void {
        if (this.sourcePrefetchWorkerRunning || !this.allowBackgroundPrefetch) {
            return;
        }

        const task = (async () => {
            this.sourcePrefetchWorkerRunning = true;
            try {
                while (
                    this.allowBackgroundPrefetch &&
                    this.sourcePrefetchQueueHead < this.sourcePrefetchQueue.length
                ) {
                    const batchEnd = Math.min(
                        this.sourcePrefetchQueueHead + KconfigParser.SOURCE_PREFETCH_BATCH_SIZE,
                        this.sourcePrefetchQueue.length
                    );
                    const filePaths: string[] = [];
                    const depthByFile = new Map<string, number>();
                    for (let i = this.sourcePrefetchQueueHead; i < batchEnd; i++) {
                        const entry = this.sourcePrefetchQueue[i];
                        this.sourcePrefetchQueue[i] = undefined;
                        if (!entry) {
                            continue;
                        }
                        filePaths.push(entry.filePath);
                        const previousDepth = depthByFile.get(entry.filePath);
                        if (previousDepth === undefined || entry.depth < previousDepth) {
                            depthByFile.set(entry.filePath, entry.depth);
                        }
                    }
                    this.sourcePrefetchQueueHead = batchEnd;
                    if (this.sourcePrefetchQueueHead === this.sourcePrefetchQueue.length) {
                        this.sourcePrefetchQueue.length = 0;
                        this.sourcePrefetchQueueHead = 0;
                    } else if (
                        this.sourcePrefetchQueueHead >= KconfigParser.SOURCE_PREFETCH_BATCH_SIZE &&
                        this.sourcePrefetchQueueHead * 2 >= this.sourcePrefetchQueue.length
                    ) {
                        this.sourcePrefetchQueue = this.sourcePrefetchQueue.slice(this.sourcePrefetchQueueHead);
                        this.sourcePrefetchQueueHead = 0;
                    }
                    if (filePaths.length === 0) {
                        continue;
                    }

                    const preloaded = await this.readFilesDeduplicated(filePaths);
                    if (!this.allowBackgroundPrefetch) {
                        break;
                    }
                    for (const [filePath, lines] of preloaded.entries()) {
                        const currentDepth = depthByFile.get(filePath) ?? KconfigParser.SOURCE_PREFETCH_MAX_DEPTH;
                        if (currentDepth < KconfigParser.SOURCE_PREFETCH_MAX_DEPTH) {
                            this.scheduleSourcePrefetch(lines, filePath, currentDepth);
                        }
                    }
                }
            } finally {
                this.sourcePrefetchWorkerRunning = false;
                if (
                    this.allowBackgroundPrefetch &&
                    this.sourcePrefetchQueueHead < this.sourcePrefetchQueue.length
                ) {
                    this.ensureSourcePrefetchWorker();
                }
            }
        })();

        this.prefetchTasks.add(task);
        task.finally(() => {
            this.prefetchTasks.delete(task);
        }).catch(() => undefined);
    }

    private deduplicateSourceFiles(files: string[], alreadyNormalized: boolean = false): string[] {
        if (!files || files.length <= 1) {
            return files;
        }
        const seen = new Set<string>();
        const deduped: string[] = [];
        for (const file of files) {
            const normalized = alreadyNormalized ? file : path.normalize(file);
            if (seen.has(normalized)) {
                continue;
            }
            seen.add(normalized);
            deduped.push(normalized);
        }
        return deduped;
    }

    private async preloadSourceFiles(files: string[], directive: string): Promise<void> {
        if (!files || files.length <= 1) {
            return;
        }
        const uncachedFiles = files.filter(file => !this.fileContentCache.has(file));
        if (uncachedFiles.length <= 1) {
            return;
        }
        try {
            const preloaded = await this.readFilesDeduplicated(uncachedFiles);
            preloaded.forEach((lines, filePath) => {
                this.scheduleSourcePrefetch(lines, filePath, 1);
            });
        } catch (error) {
            Logger.warn(`Failed to preload source files for directive "${directive}": ${error}`);
        }
    }

    private expandVariables(str: string): string {
        return expandStringLiteralEnvVars(
            this.expandKconfigString(str),
            this.lookupStringLiteralEnvVar,
            UNAME_RELEASE
        );
    }

    private readonly expandPromptText = (text: string): string => this.expandStringLiteralText(text);

    private expandStringLiteralText(text: string): string {
        const macroExpanded = this.expandKconfigString(text, undefined, true);
        return expandStringLiteralEnvVars(
            macroExpanded,
            this.lookupStringLiteralEnvVar,
            UNAME_RELEASE
        );
    }

    private readonly lookupStringLiteralEnvVar = (name: string): string | undefined => {
        const value = this.env[name];
        if (value === undefined) {
            return undefined;
        }
        const revalidated = resolveKconfigVariableValue(name, this.srctreeRoot, null, this.env);
        if (revalidated && revalidated.isExternal && revalidated.value === value) {
            this.recordConsumedExternalVariable(name, value);
        }
        return value;
    };

    private expandDefaultValue(value: string): string {
        if (!value) {
            return value;
        }

        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            const inner = value.substring(1, value.length - 1);

            const macroExpanded = this.expandKconfigString(unescapeKconfigString(inner));
            const expanded = expandStringLiteralEnvVars(
                macroExpanded,
                this.lookupStringLiteralEnvVar,
                UNAME_RELEASE
            );
            return `${value[0]}${expanded}${value[value.length - 1]}`;
        }

        return this.expandKconfigString(value);
    }

    private expandKconfigString(
        value: string,
        visited?: Set<string>,
        macrosOnly: boolean = false
    ): string {

        if (!value || value.indexOf('$') === -1) {
            return value;
        }

        const seen = visited ?? new Set<string>();

        const replace = (_match: string, p1?: string, p2?: string): string => {
            const varName = (p1 || p2 || '').trim();
            if (!varName) {
                return '';
            }

            if (seen.has(varName)) {
                Logger.warn(`Detected recursive variable expansion for ${varName}`);
                return '';
            }

            seen.add(varName);
            const resolved = this.resolveVariable(varName) ?? '';
            seen.delete(varName);
            return resolved;
        };

        if (macrosOnly) {
            return value.replace(/\$\(([^)]+)\)/g, replace);
        }

        const macroExpanded = value.replace(/\$\(([^)]+)\)/g, replace);

        return macroExpanded.replace(
            /\$([A-Za-z_][A-Za-z0-9_]*)/g,
            (match: string, name: string): string => {
                if (this.isKconfigVariableDefined(name)) {
                    return replace(match, undefined, name);
                }
                return match;
            }
        );
    }

    private isKconfigVariableDefined(name: string): boolean {
        const resolution = this.resolutionForVariable(name);
        return resolution !== undefined && resolution.value !== undefined;
    }

    private readonly expandNameMacro = (inner: string): string => {

        const parts = splitMacroArgs(inner);
        if (parts.length === 0) {
            return '';
        }
        const fn = parts[0].trim();

        if (!fn) {
            return '';
        }

        const builtin = KCONFIG_BUILTIN_FUNCTIONS[fn];
        if (builtin) {
            const args = parts.length > 1
                ? parts.slice(1).map((a) => this.expandMacroTextWithFunctions(a))
                : [];
            return builtin(args, this.env);
        }

        if (parts.length > 1) {
            for (let i = 1; i < parts.length; i++) {
                this.expandMacroTextWithFunctions(parts[i]);
            }
        }

        if (fn.indexOf(')') === -1) {
            return this.resolveVariable(fn) ?? '';
        }
        return this.expandKconfigString(`$(${fn})`, undefined, true);
    };

    private readonly expandConditionText = (text: string): string =>
        this.transformMForCondition(this.expandMacroTextWithFunctions(text));

    private readonly expandDefaultValueText = (text: string): string =>
        this.expandMacroTextWithFunctions(text);

    private transformMForCondition(condition: string): string {
        if (!condition || !condition.includes('m') || !HAS_STANDALONE_M_RE.test(condition)) {
            return condition;
        }
        return condition
            .replace(M_QUOTED_RE, M_CONST_PLACEHOLDER)
            .replace(
                M_BARE_RE,
                (_match, prefix: string) => `${prefix}(m && MODULES)`,
            )
            .split(M_CONST_PLACEHOLDER).join("(m && MODULES)");
    }

    private expandMacroTextWithFunctions(text: string, maxPasses = 20): string {
        return expandMacroText(text, this.expandNameMacro, maxPasses);
    }

    private resolutionForVariable(varName: string) {
        return resolveKconfigVariableValue(varName, this.srctreeRoot, (name) => {
            const variable = this.variables.get(name);
            if (!variable) {
                return undefined;
            }
            return variable.isRecursive
                ? this.expandMacroTextWithFunctions(variable.value)
                : variable.value;
        }, this.env);
    }

    private resolveVariable(varName: string): string | undefined {
        const resolution = this.resolutionForVariable(varName);

        if (!resolution) {

            this.recordConsumedExternalVariable(varName, '');
            return '';
        }

        if (resolution.isExternal) {
            this.recordConsumedExternalVariable(varName, resolution.value);
        } else if (resolution.externalValue !== undefined) {

            this.recordConsumedExternalVariable(varName, resolution.externalValue);
        }
        return resolution.value;
    }

    private recordConsumedExternalVariable(varName: string, value: string): void {

        if (this.speculativeExpansionDepth > 0) {
            return;
        }
        const existing = this.consumedExternalVariables.get(varName);
        if (existing === undefined) {
            this.consumedExternalVariables.set(varName, value);
            return;
        }
        if (existing !== value) {

            Logger.warn(
                `External variable ${varName} resolved to two different values in one parse ("${existing}" then "${value}"); keeping the first`
            );
        }
    }

    private buildSelectRelationships(
        menuMap: Map<string, Menu>,
        multiGroups: Map<string, Menu[]>,
        choiceMemberNames: ReadonlySet<string>,
        selectors: readonly Menu[]
    ): void {
        const warnEnabled = Logger.isWarnEnabled();

        let selectRelationshipsFound = 0;
        const selectedBySets = new Map<Menu, Set<string>>();
        const applyTarget = (targetMenu: Menu, _selectTarget: string, selectorName: string): void => {
            let seen = selectedBySets.get(targetMenu);
            if (!seen) {
                seen = new Set(targetMenu.selectedBy);
                selectedBySets.set(targetMenu, seen);
            }
            if (!seen.has(selectorName)) {
                seen.add(selectorName);
                targetMenu.selectedBy.push(selectorName);
                selectRelationshipsFound++;
            }

            if (!targetMenu.hasPrompt && targetMenu.selectedBy.length > 0) {
                targetMenu.isImplicitContainer = true;
            }
        };

        for (const menu of selectors) {

            for (const selectTarget of menu.select) {

                if (choiceMemberNames.has(selectTarget)) {
                    continue;
                }
                const peerGroup = multiGroups.get(selectTarget);
                if (peerGroup) {
                    for (const peer of peerGroup) {
                        applyTarget(peer, selectTarget, menu.name);
                    }
                    continue;
                }
                const targetMenu = menuMap.get(selectTarget);
                if (targetMenu && targetMenu.type === menuType.choice) {
                    continue;
                }
                if (targetMenu) {
                    applyTarget(targetMenu, selectTarget, menu.name);
                } else {
                    if (warnEnabled) {
                        Logger.warn(`[MENU_SELECT_RELATIONSHIPS] WARNING: Select target ${selectTarget} not found for selector ${menu.name}`);
                    }
                }
            }
        }
    }

    protected flattenMenus(menus: Menu[]): Menu[] {
        const result: Menu[] = [];

        const lists: Menu[][] = [menus];
        const cursors: number[] = [0];

        while (lists.length > 0) {
            const top = lists.length - 1;
            const list = lists[top];
            const index = cursors[top];
            if (index >= list.length) {
                lists.pop();
                cursors.pop();
                continue;
            }
            cursors[top] = index + 1;

            const menu = list[index];
            result.push(menu);
            if (menu.children && menu.children.length > 0) {
                lists.push(menu.children);
                cursors.push(0);
            }
        }

        return result;
    }
}
