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

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { Menu, menuType } from "./Menu";
import { Logger } from "../logger/logger";
import { ensureRtThreadEnvironment } from "../rtthread/environment";
import { fileNameOf, isWatchedKconfigSourceFile } from "./fileWatcher";
import { KconfigParser, ParseSubPhases, SourceGlobExpansion } from "./KconfigParser";
import { ParsedTreeCache, ParsedTreeRevision, SourceGlobSnapshot, VerifiedParsedTreeHit } from "./ParsedTreeCache";
import type { SdkEnvironment } from "../sdk/types";
import type { ReadonlyDependencyGraph } from "./VisibilityManager";

export interface KconfigParsePhaseMetrics {

  cacheLookupMs: number;

  parseMs: number;
  subPhases?: ParseSubPhases;

  cacheSaveMs: number;

  cacheHit: boolean;

  nodeCount: number;
}

export interface KconfigMenuLoadResult {
  menus: Menu[];
  metrics: KconfigParsePhaseMetrics;

  cacheRevision?: ParsedTreeRevision;

  sharedDependencyGraph?: ReadonlyDependencyGraph;
}

export class KconfigMenuLoader {

  public static countMenuNodes(menus: Menu[]): number {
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

  private workspaceFolder: vscode.Uri;
  private targetFile?: vscode.Uri;

  private env?: Record<string, string | undefined>;

  private sdk?: SdkEnvironment;
  private prevalidatedHit?: VerifiedParsedTreeHit | null;
  private envAlreadyResolved = false;

  constructor(
    workspaceFolder: vscode.Uri,
    targetFile?: vscode.Uri,
    sdkEnv?: SdkEnvironment | Record<string, string | undefined>,
    private readonly cancelled?: () => boolean
  ) {
    this.workspaceFolder = workspaceFolder;
    this.targetFile = targetFile;

    if (sdkEnv && "vars" in sdkEnv && typeof sdkEnv.vars === "object") {
      this.sdk = sdkEnv as SdkEnvironment;
      this.env = (sdkEnv as SdkEnvironment).vars;
    } else {
      this.env = sdkEnv as Record<string, string | undefined> | undefined;
    }
  }

  public setPrevalidatedParsedHit(hit: VerifiedParsedTreeHit | null | undefined): void {
    this.prevalidatedHit = hit ?? null;
  }

  public static resolveEffectiveEnv(
    workspaceFolder: vscode.Uri,
    baseEnv?: Record<string, string | undefined>,
    logInjection = false
  ): Record<string, string | undefined> | undefined {
    const rtThread = ensureRtThreadEnvironment(workspaceFolder);
    if (rtThread.pkgsDir !== undefined || rtThread.root !== undefined) {
      const merged: Record<string, string | undefined> = { ...(baseEnv ?? process.env) };
      if (rtThread.pkgsDir !== undefined) {
        merged.PKGS_DIR = rtThread.pkgsDir;
        if (logInjection) {
          Logger.info(
            () => `[KCONFIG_LOADER] PKGS_DIR=${rtThread.pkgsDir} (来源: ${rtThread.source})，已显式注入本次解析`
          );
        }
      }
      if (rtThread.root !== undefined) {
        merged.RTT_DIR = rtThread.root;
        merged.RTT_ROOT = rtThread.root;
        if (logInjection) {
          Logger.info(
            () => `[KCONFIG_LOADER] RTT_DIR/RTT_ROOT=${rtThread.root}，已显式注入本次解析`
          );
        }
      }
      return merged;
    }
    if (baseEnv) {
      const merged: Record<string, string | undefined> = { ...baseEnv };
      delete merged.PKGS_DIR;
      return merged;
    }
    return undefined;
  }

  public setResolvedEnv(env: Record<string, string | undefined> | undefined): void {
    this.env = env;
    this.envAlreadyResolved = true;
  }

  public async loadKconfigMenus(): Promise<Menu[]> {
    const result = await this.loadKconfigMenusWithMetrics();
    return result.menus;
  }

  public resolveMainKconfigFile(): string | undefined {
    if (this.sdk?.mainKconfigFile) {
      return this.sdk.mainKconfigFile;
    }
    const kconfigFiles = this.findKconfigFiles();
    if (kconfigFiles.length === 0) {
      return undefined;
    }
    return kconfigFiles.find(f => path.basename(f) === "Kconfig") || kconfigFiles[0];
  }

  public async loadKconfigMenusWithMetrics(): Promise<KconfigMenuLoadResult> {

    if (!this.envAlreadyResolved) {
      this.env = KconfigMenuLoader.resolveEffectiveEnv(this.workspaceFolder, this.env, true);
      this.envAlreadyResolved = true;
    }

    if (this.targetFile) {
      const targetPath = this.targetFile.fsPath;
      if (fs.existsSync(targetPath)) {
        Logger.info(`Parsing specific Kconfig file: ${targetPath}`);

        try {
          const parsed = await this.parseMenusWithCache(targetPath);

          if (parsed.menus.length === 0) {
            Logger.warn("No menus parsed from target Kconfig file, using demo menus");
            return this.createDemoResult(parsed.metrics);
          }

          Logger.info(`Successfully parsed ${parsed.menus.length} menus from target Kconfig file`);
          return parsed;
        } catch (error) {
          Logger.error("Failed to parse target Kconfig file", error as Error);
          return this.createDemoResult();
        }
      } else {
        Logger.warn(`Target Kconfig file not found: ${targetPath}`);
      }
    }

    const mainKconfigFile = this.resolveMainKconfigFile();
    if (!mainKconfigFile) {

      Logger.warn("No Kconfig files found, using demo menus");
      return this.createDemoResult();
    }
    if (this.sdk) {
      const sdkKind = this.sdk.kind;
      Logger.info(
        () => `[KCONFIG_LOADER] SDK ${sdkKind}: using main Kconfig ${mainKconfigFile}`
      );
    }

    try {
      const parsed = await this.parseMenusWithCache(mainKconfigFile);

      if (parsed.menus.length === 0) {
        Logger.warn("No menus parsed from Kconfig files, using demo menus");
        return this.createDemoResult(parsed.metrics);
      }

      Logger.info(`Successfully parsed ${parsed.menus.length} menus from Kconfig files`);
      return parsed;
    } catch (error) {
      Logger.error("Failed to parse Kconfig files", error as Error);
      return this.createDemoResult();
    }
  }

  private async parseMenusWithCache(mainKconfigFile: string): Promise<KconfigMenuLoadResult> {
    const cacheLookupStartedAt = Date.now();
    const normalizedMain = path.normalize(mainKconfigFile);
    const prevalidated = this.prevalidatedHit;
    this.prevalidatedHit = null;

    let hit = prevalidated?.mainKconfigFile === normalizedMain ? prevalidated : null;
    let cachedMenus = hit?.cloneMenus() ?? null;
    if (!cachedMenus) {
      hit = await ParsedTreeCache.verifyHitWithEntry(mainKconfigFile, this.env, this.workspaceFolder.fsPath);
      cachedMenus = hit?.cloneMenus() ?? null;
    }
    const cacheLookupMs = Date.now() - cacheLookupStartedAt;

    if (cachedMenus && cachedMenus.length > 0) {
      const hitMetrics: KconfigParsePhaseMetrics = {
        cacheLookupMs,
        parseMs: 0,
        cacheSaveMs: 0,
        cacheHit: true,
        nodeCount: hit && hit.nodeCount > 0 ? hit.nodeCount : KconfigMenuLoader.countMenuNodes(cachedMenus)
      };
      Logger.info(() => `[PARSED_TREE_CACHE] Loaded ${cachedMenus.length} menus (${hitMetrics.nodeCount} nodes) from cache in ${cacheLookupMs}ms: ${mainKconfigFile}`);
      return {
        menus: cachedMenus,
        metrics: hitMetrics,
        cacheRevision: hit?.revision,
        sharedDependencyGraph: hit?.sharedDependencyGraph,
      };
    }

    const parser = new KconfigParser({
      workspaceFolder: this.workspaceFolder.fsPath,
      mainKconfigFile: mainKconfigFile,
      env: this.env
    });

    const parseEpoch = ParsedTreeCache.currentEpoch();

    let subPhases: ParseSubPhases | undefined;
    const parseStartedAt = Date.now();
    const parsedMenus = await parser.parse(metrics => {
      subPhases = metrics;
    });
    const parseMs = Date.now() - parseStartedAt;
    const parsedNodeCount = typeof parser.getLastParsedNodeCount === "function"
      ? parser.getLastParsedNodeCount()
      : 0;
    const nodeCount = parsedNodeCount > 0
      ? parsedNodeCount
      : KconfigMenuLoader.countMenuNodes(parsedMenus);

    let cacheSaveMs = 0;
    let cacheRevision: ParsedTreeRevision | undefined;
    if (parsedMenus.length > 0 && !this.cancelled?.()) {
      const cacheSaveStartedAt = Date.now();
      const parsedFiles = parser.getParsedFiles();
      const workspaceFolders = this.collectWorkspaceFolders();
      const { externalFiles, unwatchedWorkspaceFiles } = this.partitionWorkspaceFiles(parsedFiles, workspaceFolders);
      cacheRevision = ParsedTreeCache.set(mainKconfigFile, {
        menus: parsedMenus,

        externalFiles,
        unwatchedWorkspaceFiles,
        missingFiles: parser.getMissingFiles(),

        srctreeRoot: parser.getSrctreeRoot(),
        sourceGlobPatterns: this.selectExternalGlobExpansions(
          parser.getSourceGlobExpansions?.() ?? [],
          workspaceFolders
        ),

        readTimeStamps: parser.getReadTimeStamps?.(),
        envFingerprint: parser.getConsumedExternalVariables(),
        nodeCount,
        workspaceFolder: this.workspaceFolder.fsPath
      }, parseEpoch);
      cacheSaveMs = Date.now() - cacheSaveStartedAt;
    }

    const missMetrics: KconfigParsePhaseMetrics = {
      cacheLookupMs,
      parseMs,
      subPhases,
      cacheSaveMs,
      cacheHit: false,
      nodeCount
    };
    Logger.info(() => `[KCONFIG_LOAD] cache miss for ${mainKconfigFile}: cacheLookupMs=${cacheLookupMs} parseMs=${parseMs} cacheSaveMs=${cacheSaveMs} nodeCount=${nodeCount}`);
    return { menus: parsedMenus, metrics: missMetrics, cacheRevision };
  }

  private partitionWorkspaceFiles(
    files: string[],
    workspaceFolders?: string[]
  ): {
    externalFiles: string[];
    unwatchedWorkspaceFiles: string[];
  } {
    const folders = workspaceFolders ?? this.collectWorkspaceFolders();
    const isWin = process.platform === "win32";
    const matchers = folders.map((folder) => {
      const resolved = path.resolve(folder);
      const cmp = isWin ? resolved.toLowerCase() : resolved;
      return {
        raw: folder,
        prefix: cmp.endsWith(path.sep) ? cmp : cmp + path.sep,
      };
    });

    const externalFiles: string[] = [];
    const unwatchedWorkspaceFiles: string[] = [];

    for (let i = 0; i < files.length; i++) {
      const filePath = files[i];
      let inside = false;
      const canFastCompare = isWin
        ? path.isAbsolute(filePath) &&
          !filePath.includes("..") &&
          !filePath.includes("/") &&
          !filePath.includes(".\\") &&
          !filePath.includes("\\\\") &&
          !filePath.endsWith("\\.")
        : filePath.startsWith("/") &&
          !filePath.includes("..") &&
          !filePath.includes("/./") &&
          !filePath.includes("//") &&
          !filePath.endsWith("/.");

      if (canFastCompare) {
        const cmpFile = isWin ? filePath.toLowerCase() : filePath;
        for (let j = 0; j < matchers.length; j++) {
          const prefix = matchers[j].prefix;
          if (cmpFile.startsWith(prefix) && cmpFile.length > prefix.length) {
            inside = true;
            break;
          }
        }
      } else {
        for (let j = 0; j < matchers.length; j++) {
          if (KconfigMenuLoader.isInsideFolder(filePath, matchers[j].raw)) {
            inside = true;
            break;
          }
        }
      }

      if (!inside) {
        externalFiles.push(filePath);
      } else if (!isWatchedKconfigSourceFile(filePath)) {
        unwatchedWorkspaceFiles.push(filePath);
      }
    }

    return { externalFiles, unwatchedWorkspaceFiles };
  }

  private static readonly GLOB_MAGIC = /[*?[{]/;

  private selectExternalGlobExpansions(
    expansions: SourceGlobExpansion[],
    workspaceFolders?: string[]
  ): SourceGlobSnapshot[] {
    const folders = workspaceFolders ?? this.collectWorkspaceFolders();
    const snapshots: SourceGlobSnapshot[] = [];
    for (const expansion of expansions) {

      const magicMatch = KconfigMenuLoader.GLOB_MAGIC.exec(expansion.pattern);
      const fixedPrefix = magicMatch ? expansion.pattern.slice(0, magicMatch.index) : expansion.pattern;

      const endsWithSeparator = /[\\/]$/.test(fixedPrefix);
      const trimmedPrefix = fixedPrefix.replace(/[\\/]+$/, "");
      const prefixDir = trimmedPrefix === "" ? path.sep
        : endsWithSeparator ? trimmedPrefix
        : path.dirname(trimmedPrefix);

      const insideWorkspace = folders.some((folder) => {
        const relative = path.relative(folder, prefixDir);
        return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
      });
      if (!insideWorkspace) {

        snapshots.push({ pattern: expansion.pattern, matchedFiles: expansion.matchedFiles });
        continue;
      }

      const nameSegment = fileNameOf(expansion.pattern);
      const nameSegmentIsLiteralWatchedName =
        !KconfigMenuLoader.GLOB_MAGIC.test(nameSegment) && isWatchedKconfigSourceFile(nameSegment);
      if (!nameSegmentIsLiteralWatchedName) {
        snapshots.push({ pattern: expansion.pattern, matchedFiles: expansion.matchedFiles });
      }
    }
    return snapshots;
  }

  private collectWorkspaceFolders(): string[] {
    const folders = new Set<string>([this.workspaceFolder.fsPath]);

    for (const folder of vscode.workspace.workspaceFolders || []) {
      folders.add(folder.uri.fsPath);
    }
    return Array.from(folders);
  }

  private static isInsideFolder(filePath: string, folder: string): boolean {
    const relative = path.relative(folder, filePath);

    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  }

  private createDemoResult(attemptedMetrics?: KconfigParsePhaseMetrics): KconfigMenuLoadResult {
    const demoMenus = this.createDemoMenus();
    return {
      menus: demoMenus,
      metrics: {
        cacheLookupMs: attemptedMetrics?.cacheLookupMs ?? 0,
        parseMs: attemptedMetrics?.parseMs ?? 0,
        cacheSaveMs: attemptedMetrics?.cacheSaveMs ?? 0,
        cacheHit: false,
        nodeCount: KconfigMenuLoader.countMenuNodes(demoMenus)
      }
    };
  }

  private findKconfigFiles(): string[] {
    const kconfigFiles: string[] = [];

    const commonKconfigNames = [
      "Kconfig",
      "kconfig",
      "Config.in",
      "Kconfig.projbuild",
      "Kconfig.in"
    ];

    for (const filename of commonKconfigNames) {
      const filepath = path.join(this.workspaceFolder.fsPath, filename);
      if (fs.existsSync(filepath)) {
        kconfigFiles.push(filepath);
      }
    }

    const commonSubdirs = ["components", "main", "src"];
    for (const subdir of commonSubdirs) {
      const subdirPath = path.join(this.workspaceFolder.fsPath, subdir);
      if (fs.existsSync(subdirPath)) {
        for (const filename of commonKconfigNames) {
          const filepath = path.join(subdirPath, filename);
          if (fs.existsSync(filepath)) {
            kconfigFiles.push(filepath);
          }
        }
      }
    }

    return kconfigFiles;
  }

  private createDemoMenus(): Menu[] {
    const demoMenus: Menu[] = [];

    const mainMenu: Menu = {
      id: "main",
      name: "MAIN_MENU",
      title: "Main Menu",
      type: menuType.menu,
      isVisible: true,
      children: this.createDemoConfigItems(),
      help: "",
      range: [],
      isCollapsed: false,
      value: null,
      dependsOn: "",
      isMenuconfig: false,
      select: [],
      selectedBy: [],
      hasPrompt: true
    };

    demoMenus.push(mainMenu);

    return demoMenus;
  }

  private createDemoConfigItems(): Menu[] {
    const items: Menu[] = [];

    const boolConfig: Menu = {
      id: "bool-example",
      name: "CONFIG_EXAMPLE_BOOL",
      title: "Enable Example Feature",
      type: menuType.bool,
      value: true,
      help: "This is a demo boolean configuration option.",
      isVisible: true,
      children: [],
      range: [],
      isCollapsed: false,
      dependsOn: "",
      isMenuconfig: false,
      select: [],
      selectedBy: [],
      hasPrompt: true
    };
    items.push(boolConfig);

    const stringConfig: Menu = {
      id: "string-example",
      name: "CONFIG_EXAMPLE_STRING",
      title: "Example String Value",
      type: menuType.string,
      value: "default",
      help: "This is a demo string configuration option.",
      isVisible: true,
      children: [],
      range: [],
      isCollapsed: false,
      dependsOn: "",
      isMenuconfig: false,
      select: [],
      selectedBy: [],
      hasPrompt: true
    };
    items.push(stringConfig);

    const intConfig: Menu = {
      id: "int-example",
      name: "CONFIG_EXAMPLE_INT",
      title: "Example Integer Value",
      type: menuType.int,
      value: 100,
      range: ["1", "1000"],
      help: "This is a demo integer configuration option.",
      isVisible: true,
      children: [],
      isCollapsed: false,
      dependsOn: "",
      isMenuconfig: false,
      select: [],
      selectedBy: [],
      hasPrompt: true
    };
    items.push(intConfig);

    const hexConfig: Menu = {
      id: "hex-example",
      name: "CONFIG_EXAMPLE_HEX",
      title: "Example Hex Value",
      type: menuType.hex,
      value: "0x1000",
      help: "This is a demo hex configuration option.",
      isVisible: true,
      children: [],
      range: [],
      isCollapsed: false,
      dependsOn: "",
      isMenuconfig: false,
      select: [],
      selectedBy: [],
      hasPrompt: true
    };
    items.push(hexConfig);

    const choiceConfig: Menu = {
      id: "choice-example",
      name: "CONFIG_EXAMPLE_CHOICE",
      title: "Example Choice",
      type: menuType.choice,
      value: "option1",
      help: "This is a demo choice configuration option.",
      isVisible: true,
      children: [],
      range: [],
      isCollapsed: false,
      dependsOn: "",
      isMenuconfig: false,
      select: [],
      selectedBy: [],
      hasPrompt: true
    };

    const option1: Menu = {
      id: "choice-option1",
      name: "CONFIG_EXAMPLE_CHOICE_OPTION1",
      title: "Option 1",
      type: menuType.bool,
      value: true,
      isVisible: true,
      children: [],
      help: "",
      range: [],
      isCollapsed: false,
      dependsOn: "",
      isMenuconfig: false,
      select: [],
      selectedBy: [],
      hasPrompt: true
    };

    const option2: Menu = {
      id: "choice-option2",
      name: "CONFIG_EXAMPLE_CHOICE_OPTION2",
      title: "Option 2",
      type: menuType.bool,
      value: false,
      isVisible: true,
      children: [],
      help: "",
      range: [],
      isCollapsed: false,
      dependsOn: "",
      isMenuconfig: false,
      select: [],
      selectedBy: [],
      hasPrompt: true
    };

    choiceConfig.children = [option1, option2];
    items.push(choiceConfig);

    const submenu: Menu = {
      id: "submenu-example",
      name: "SUBMENU_EXAMPLE",
      title: "Example Submenu",
      type: menuType.menu,
      isVisible: true,
      children: this.createSubMenuItems(),
      help: "",
      range: [],
      isCollapsed: false,
      value: null,
      dependsOn: "",
      isMenuconfig: false,
      select: [],
      selectedBy: [],
      hasPrompt: true
    };
    items.push(submenu);

    return items;
  }

  private createSubMenuItems(): Menu[] {
    const items: Menu[] = [];

    const subBoolConfig: Menu = {
      id: "sub-bool-example",
      name: "CONFIG_SUB_EXAMPLE_BOOL",
      title: "Sub Example Bool",
      type: menuType.bool,
      value: false,
      help: "This is a demo boolean configuration in a submenu.",
      isVisible: true,
      children: [],
      range: [],
      isCollapsed: false,
      dependsOn: "",
      isMenuconfig: false,
      select: [],
      selectedBy: [],
      hasPrompt: true
    };
    items.push(subBoolConfig);

    const subStringConfig: Menu = {
      id: "sub-string-example",
      name: "CONFIG_SUB_EXAMPLE_STRING",
      title: "Sub Example String",
      type: menuType.string,
      value: "submenu-default",
      help: "This is a demo string configuration in a submenu.",
      isVisible: true,
      children: [],
      range: [],
      isCollapsed: false,
      dependsOn: "",
      isMenuconfig: false,
      select: [],
      selectedBy: [],
      hasPrompt: true
    };
    items.push(subStringConfig);

    return items;
  }
}
