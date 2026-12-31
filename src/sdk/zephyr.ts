import * as path from "path";

import {
    dedupePaths,
    isDirectory,
    isRegularFile,
    readTextFile,
    resolveBuildDir,
} from "./fsProbe";
import type { SdkEnvironment, SdkResolveResult } from "./types";

const KCONFIG_SCRIPTS = ["menuconfig.py", "guiconfig.py", "hardenconfig.py"];

const CMAKE_CACHE_LINE_RE = /^([A-Za-z0-9_]+):([A-Za-z0-9_]+)=(.*)$/;
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

export function shellSplit(commandLine: string): string[] {
    const tokens: string[] = [];
    let current = "";
    let hasToken = false;
    let quote: '"' | "'" | null = null;

    for (let index = 0; index < commandLine.length; index += 1) {
        const ch = commandLine[index];

        if (quote === "'") {
            if (ch === "'") {
                quote = null;
            } else {
                current += ch;
            }
            continue;
        }
        if (quote === '"') {
            if (ch === '"') {
                quote = null;
            } else if (ch === "\\" && index + 1 < commandLine.length) {
                const next = commandLine[index + 1];
                if ('"\\$`'.includes(next)) {
                    current += next;
                    index += 1;
                } else {
                    current += ch;
                }
            } else {
                current += ch;
            }
            continue;
        }

        if (ch === "'" || ch === '"') {
            quote = ch;
            hasToken = true;
            continue;
        }
        if (ch === "\\" && index + 1 < commandLine.length) {
            current += commandLine[index + 1];
            hasToken = true;
            index += 1;
            continue;
        }
        if (/\s/.test(ch)) {
            if (hasToken) {
                tokens.push(current);
                current = "";
                hasToken = false;
            }
            continue;
        }
        current += ch;
        hasToken = true;
    }
    if (hasToken) {
        tokens.push(current);
    }
    return tokens;
}

export function extractEnvAssignments(tokens: string[]): Record<string, string> {
    let envIndex = -1;
    for (let index = 0; index < tokens.length; index += 1) {
        if (tokens[index] === "env" && index > 0 && tokens[index - 1] === "-E") {
            envIndex = index;
            break;
        }
    }
    if (envIndex < 0) {

        envIndex = tokens.indexOf("env");
    }
    if (envIndex < 0) {
        return {};
    }

    const vars: Record<string, string> = {};
    for (let index = envIndex + 1; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (!ASSIGNMENT_RE.test(token)) {
            break;
        }
        const separator = token.indexOf("=");
        vars[token.slice(0, separator)] = token.slice(separator + 1);
    }
    return vars;
}

function commandOfLine(line: string): string | undefined {
    const match = /\bCOMMAND\s*=\s*(.*)$/.exec(line);
    return match ? match[1] : undefined;
}

export function parseNinjaKconfigEnvironment(buildNinjaText: string): Record<string, string> | undefined {
    for (const script of KCONFIG_SCRIPTS) {
        let searchFrom = 0;
        while (searchFrom < buildNinjaText.length) {
            const hit = buildNinjaText.indexOf(script, searchFrom);
            if (hit < 0) {
                break;
            }
            const prevNewline = buildNinjaText.lastIndexOf("\n", hit);
            const lineStart = prevNewline < 0 ? 0 : prevNewline + 1;
            const nextNewline = buildNinjaText.indexOf("\n", hit + script.length);
            const lineEnd = nextNewline < 0 ? buildNinjaText.length : nextNewline;
            searchFrom = nextNewline < 0 ? buildNinjaText.length : nextNewline + 1;

            const line = buildNinjaText.slice(lineStart, lineEnd);
            const command = commandOfLine(line);
            if (command === undefined) {
                continue;
            }
            const vars = extractEnvAssignments(shellSplit(command));
            if (Object.keys(vars).length > 0) {
                return vars;
            }
        }
    }
    return undefined;
}

export function readCmakeCacheEntries(cachePath: string): Record<string, string> | undefined {
    const text = readTextFile(cachePath);
    if (text === undefined) {
        return undefined;
    }
    const entries: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
        if (line.startsWith("//") || line.startsWith("#")) {
            continue;
        }
        const match = CMAKE_CACHE_LINE_RE.exec(line);
        if (match) {
            entries[match[1]] = match[3];
        }
    }
    return entries;
}

export function splitBoardTarget(value: string): {
    name: string;
    qualifiers: string;
    revision: string;
} {
    let rest = value;
    let revision = "";
    const at = rest.indexOf("@");
    if (at >= 0) {
        const after = rest.slice(at + 1);
        const slashAfter = after.indexOf("/");
        if (slashAfter >= 0) {
            revision = after.slice(0, slashAfter);
            rest = rest.slice(0, at) + after.slice(slashAfter);
        } else {
            revision = after;
            rest = rest.slice(0, at);
        }
    }
    const slash = rest.indexOf("/");
    if (slash >= 0) {
        return { name: rest.slice(0, slash), qualifiers: rest.slice(slash), revision };
    }
    return { name: rest, qualifiers: "", revision };
}

function applyBoardSplit(vars: Record<string, string>): void {
    const board = vars.BOARD;
    if (!board) {
        return;
    }
    const split = splitBoardTarget(board);
    if (!split.name) {
        return;
    }
    const needsNormalization = split.name !== board;
    if (needsNormalization) {
        vars.BOARD = split.name;
    }
    if (vars.BOARD_QUALIFIERS === undefined && split.qualifiers) {
        vars.BOARD_QUALIFIERS = split.qualifiers;
    }
    if (vars.BOARD_REVISION === undefined && split.revision) {
        vars.BOARD_REVISION = split.revision;
    }
}

function resolveMainKconfigFile(vars: Record<string, string>, zephyrBase: string): string {
    const applicationSourceDir = vars.APPLICATION_SOURCE_DIR;
    if (applicationSourceDir) {
        const candidate = path.join(applicationSourceDir, "Kconfig");
        if (isRegularFile(candidate)) {
            return candidate;
        }
    }
    return path.join(zephyrBase, "Kconfig");
}

export function resolveZephyrEnvironment(
    projectDir: string,
    buildDirName = "build"
): SdkResolveResult {
    const projectRoot = path.resolve(projectDir);
    const buildDir = resolveBuildDir(projectRoot, buildDirName);
    const buildNinjaPath = path.join(buildDir, "build.ninja");
    const cmakeCachePath = path.join(buildDir, "CMakeCache.txt");
    const configFile = path.join(buildDir, "zephyr", ".config");

    const diagnostics: string[] = [];
    let vars: Record<string, string> | undefined;
    let trackedSource: string;

    const buildNinjaText = readTextFile(buildNinjaPath);
    if (buildNinjaText !== undefined) {
        vars = parseNinjaKconfigEnvironment(buildNinjaText);
        if (vars) {
            diagnostics.push(`环境来源: ${buildNinjaPath} 的 kconfig 前端 COMMAND 行`);
        } else {
            diagnostics.push(
                `build.ninja 中未找到 menuconfig.py/guiconfig.py/hardenconfig.py 的 COMMAND 行，改用 CMakeCache.txt 降级推导`
            );
        }
    }

    if (!vars) {
        const cacheEntries = readCmakeCacheEntries(cmakeCachePath);
        if (!cacheEntries) {
            return {
                ok: false,
                kind: "zephyr",
                reason: `未找到 Zephyr 构建产物: ${buildNinjaPath} 与 ${cmakeCachePath} 均不可读`,
                remedy: "请先完成一次 Zephyr 构建（如 west build）",
            };
        }
        const zephyrBase = cacheEntries.ZEPHYR_BASE;
        if (!zephyrBase) {
            return {
                ok: false,
                kind: "zephyr",
                reason: `CMakeCache.txt 中没有 ZEPHYR_BASE: ${cmakeCachePath}`,
                remedy: "请先完成一次 Zephyr 构建（如 west build）",
            };
        }

        vars = {
            ZEPHYR_BASE: zephyrBase,
            srctree: zephyrBase,
        };
        for (const key of ["BOARD", "APPLICATION_SOURCE_DIR", "ZEPHYR_TOOLCHAIN_VARIANT"]) {
            const value = cacheEntries[key];
            if (value !== undefined) {
                vars[key] = value;
            }
        }

        const kconfigBinaryDir = path.join(buildDir, "Kconfig");
        vars.KCONFIG_BINARY_DIR = kconfigBinaryDir;
        vars.KCONFIG_BOARD_DIR = path.join(kconfigBinaryDir, "boards");
        vars.EDT_PICKLE = path.join(buildDir, "zephyr", "edt.pickle");
        vars.KCONFIG_CONFIG = configFile;

        vars.ARCH = "*";
        diagnostics.push(
            "未找到 build.ninja（或其中没有可解析的 kconfig 前端 COMMAND 行），已按 CMakeCache.txt 约定推导 KCONFIG_BINARY_DIR / KCONFIG_BOARD_DIR / EDT_PICKLE，可能缺少模块 Kconfig"
        );
        trackedSource = cmakeCachePath;
    } else {
        applyBoardSplit(vars);
        if (vars.srctree === undefined && vars.ZEPHYR_BASE) {
            vars.srctree = vars.ZEPHYR_BASE;
        }
        if (vars.ZEPHYR_BASE === undefined) {

            return {
                ok: false,
                kind: "zephyr",
                reason: `build.ninja 的 kconfig COMMAND 行里没有 ZEPHYR_BASE: ${buildNinjaPath}`,
                remedy: "请先完成一次 Zephyr 构建（如 west build）",
            };
        }
        trackedSource = buildNinjaPath;
    }

    applyBoardSplit(vars);

    const zephyrBase = vars.ZEPHYR_BASE;
    const mainKconfigFile = resolveMainKconfigFile(vars, zephyrBase);
    if (!isRegularFile(mainKconfigFile)) {
        diagnostics.push(`警告: 主 Kconfig 不存在: ${mainKconfigFile}`);
    }
    if (!isRegularFile(configFile)) {
        diagnostics.push(`警告: .config 尚未生成: ${configFile}`);
    }

    const env: SdkEnvironment = {
        kind: "zephyr",
        vars,
        mainKconfigFile,
        configFile,
        trackedFiles: dedupePaths([trackedSource, configFile]),
        diagnostics,
    };
    return { ok: true, env };
}

export function isZephyrSdkRoot(target: string): boolean {
    if (!target) {
        return false;
    }
    const resolved = path.resolve(target);
    return (
        isRegularFile(path.join(resolved, "Kconfig")) &&
        isRegularFile(path.join(resolved, "Kconfig.zephyr")) &&
        isDirectory(path.join(resolved, "kernel"))
    );
}

export function findWestZephyrBase(
    start: string,
    visited: Set<string> = new Set<string>()
): string | undefined {
    let current = path.resolve(start);
    while (!visited.has(current)) {
        if (isZephyrSdkRoot(current)) {
            return current;
        }
        const westConfig = path.join(current, ".west", "config");
        if (isRegularFile(westConfig)) {
            const candidate = path.join(current, "zephyr");
            if (isZephyrSdkRoot(candidate)) {
                return candidate;
            }
        }
        visited.add(current);
        const parent = path.dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }
    return undefined;
}

export function resolveZephyrBaseFromHints(
    hints: Array<string | undefined>,
    env: Record<string, string | undefined> = process.env,
    explicitPaths: Array<string | undefined> = []
): string | undefined {
    for (const candidate of explicitPaths) {
        const trimmed = candidate?.trim();
        if (trimmed && isZephyrSdkRoot(trimmed)) {
            return path.resolve(trimmed);
        }
    }

    const envBase = env.ZEPHYR_BASE?.trim();
    if (envBase && isZephyrSdkRoot(envBase)) {
        return path.resolve(envBase);
    }

    const visited = new Set<string>();
    for (const hint of hints) {
        if (!hint) {
            continue;
        }
        const dir = isRegularFile(hint) ? path.dirname(hint) : hint;
        const found = findWestZephyrBase(dir, visited);
        if (found) {
            return found;
        }
    }
    return undefined;
}

export function resolveZephyrStaticEnvironment(options: {
    zephyrBase: string;
    projectRoot?: string;
    env?: Record<string, string | undefined>;
}): SdkResolveResult {
    const zephyrBase = path.resolve(options.zephyrBase);
    if (!isZephyrSdkRoot(zephyrBase)) {
        return {
            ok: false,
            kind: "zephyr",
            reason: `无效的 Zephyr 根目录: ${zephyrBase}`,
        };
    }

    const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : undefined;
    const baseDir = projectRoot ?? zephyrBase;
    const builtConfig = path.join(baseDir, "build", "zephyr", ".config");
    const configFile = isRegularFile(builtConfig)
        ? builtConfig
        : path.join(baseDir, ".config");

    const vars: Record<string, string> = {
        ZEPHYR_BASE: zephyrBase,
        srctree: zephyrBase,
        ARCH: "*",
        KCONFIG_CONFIG: configFile,
    };
    if (projectRoot) {
        vars.APPLICATION_SOURCE_DIR = projectRoot;
    }

    const mainKconfigFile = resolveMainKconfigFile(vars, zephyrBase);
    const diagnostics = [
        "模式: 静态预览兜底（未找到 build/build.ninja 与 build/CMakeCache.txt，部分设备树/模块选项需先执行 west build）",
        `ZEPHYR_BASE: ${zephyrBase}`,
        `主 Kconfig: ${mainKconfigFile}`,
        `配置文件: ${configFile}`,
    ];

    const trackedFiles = dedupePaths([
        mainKconfigFile,
        configFile,
        ...(projectRoot
            ? [
                  path.join(projectRoot, "CMakeLists.txt"),
                  path.join(projectRoot, "prj.conf"),
                  path.join(projectRoot, ".west", "config"),
              ].filter(isRegularFile)
            : []),
    ]);

    return {
        ok: true,
        env: {
            kind: "zephyr",
            projectRoot,
            vars,
            mainKconfigFile,
            configFile,
            trackedFiles,
            diagnostics,
        },
    };
}

export function isZephyrStaticFallback(env: SdkEnvironment | undefined): boolean {
    if (!env || env.kind !== "zephyr") {
        return false;
    }
    return !env.trackedFiles.some((file) => /[\\/](build\.ninja|CMakeCache\.txt)$/.test(file));
}

export function readSysbuildDefaultDomain(buildDir: string): string | undefined {
    const domainsPath = path.join(buildDir, "domains.yaml");
    const text = readTextFile(domainsPath);
    if (!text) {
        return undefined;
    }
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) {
            continue;
        }
        const match = /^default(?:_domain)?\s*:\s*['"]?([A-Za-z0-9_.-]+)['"]?\s*(?:#.*)?$/.exec(line);
        if (match && match[1]) {
            return match[1];
        }
    }
    return undefined;
}
