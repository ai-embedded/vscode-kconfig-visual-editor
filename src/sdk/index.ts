import * as fs from "fs";
import * as path from "path";

import { resolveEspIdfEnvironment } from "./espIdf";
import {
    findNearestEspIdfRoots,
    isEspIdfSdkRoot,
    resolveEspIdfStaticEnvironment,
    resolveIdfPathFromHints,
} from "./espIdfStatic";
import { isDirectory, isRegularFile, resolveBuildDir, statSignature } from "./fsProbe";
import type { SdkResolveResult } from "./types";
import {
    isZephyrSdkRoot,
    resolveZephyrBaseFromHints,
    resolveZephyrEnvironment,
    resolveZephyrStaticEnvironment,
} from "./zephyr";

export type { SdkEnvironment, SdkKind, SdkResolveResult } from "./types";
export { resolveEspIdfEnvironment } from "./espIdf";
export {
    findNearestEspIdfRoots,
    isEspIdfProjectRoot,
    isEspIdfSdkRoot,
    resolveEspIdfStaticEnvironment,
    resolveIdfPathFromHints,
} from "./espIdfStatic";
export {
    isZephyrSdkRoot,
    resolveZephyrBaseFromHints,
    resolveZephyrEnvironment,
    resolveZephyrStaticEnvironment,
} from "./zephyr";

const DEFAULT_ESP_BUILD_DIR = "build";
const DEFAULT_ZEPHYR_BUILD_DIR = "build";

function cmakeCacheMentionsZephyrBase(cachePath: string): boolean {
    try {
        const text = fs.readFileSync(cachePath, "utf8");
        return /^ZEPHYR_BASE:[A-Za-z0-9_]+=/m.test(text);
    } catch {
        return false;
    }
}

export interface ResolveSdkOptions {
    espIdfBuildDir?: string;
    zephyrBuildDir?: string;
    entryFile?: string;

    espIdfPaths?: Array<string | undefined>;

    zephyrBasePaths?: Array<string | undefined>;

    env?: Record<string, string | undefined>;
}

export function resolveSdkEnvironment(
    workspaceFolder: string,
    options?: ResolveSdkOptions
): SdkResolveResult {
    const workspace = path.resolve(workspaceFolder);
    const espBuildDirName = options?.espIdfBuildDir ?? DEFAULT_ESP_BUILD_DIR;
    const zephyrBuildDir = options?.zephyrBuildDir ?? DEFAULT_ZEPHYR_BUILD_DIR;
    const espBuild = resolveBuildDir(workspace, espBuildDirName);
    const zephyrBuild = resolveBuildDir(workspace, zephyrBuildDir);
    const entryFile = options?.entryFile ? path.resolve(options.entryFile) : undefined;
    const explicitPaths = options?.espIdfPaths ?? [];
    const explicitZephyrPaths = options?.zephyrBasePaths ?? [];
    const env = options?.env ?? process.env;

    const probed = entryFile
        ? findNearestEspIdfRoots(entryFile, workspace, espBuildDirName)
        : findNearestEspIdfRoots(workspace, workspace, espBuildDirName);
    const cacheProjectScope = probed.projectRoot ?? (isEspIdfSdkRoot(workspace) ? workspace : "");
    const cacheExplicitScope = [...explicitPaths, ...explicitZephyrPaths].filter(Boolean).join("|");

    const cacheKey = [workspace, espBuild, zephyrBuild, cacheProjectScope, cacheExplicitScope].join("\u0000");
    const cached = CACHE.get(cacheKey);
    if (cached && cached.signature === signatureOf(cached.trackedFiles)) {
        return cached.result;
    }

    const resolved = detectAndResolve(
        workspace,
        espBuild,
        zephyrBuild,
        espBuildDirName,
        entryFile,
        explicitPaths,
        explicitZephyrPaths,
        env
    );
    const trackedFiles = resolved.ok
        ? resolved.env.trackedFiles
        : failureProbeFiles(espBuild, zephyrBuild);
    CACHE.set(cacheKey, {
        signature: signatureOf(trackedFiles),
        trackedFiles,
        result: resolved,
    });
    return resolved;
}

function failureProbeFiles(espBuild: string, zephyrBuild: string): string[] {
    return [
        path.join(espBuild, "config.env"),
        path.join(espBuild, "config", "config.env"),
        path.join(zephyrBuild, "build.ninja"),
        path.join(zephyrBuild, "CMakeCache.txt"),
        path.join(zephyrBuild, "zephyr"),
    ];
}

function detectAndResolve(
    workspace: string,
    espBuild: string,
    zephyrBuild: string,
    espBuildDirName: string,
    entryFile?: string,
    explicitPaths: Array<string | undefined> = [],
    explicitZephyrPaths: Array<string | undefined> = [],
    env: Record<string, string | undefined> = process.env
): SdkResolveResult {
    if (isRegularFile(path.join(espBuild, "config.env"))) {
        return resolveEspIdfEnvironment(workspace, espBuild);
    }

    const cmakeCache = path.join(zephyrBuild, "CMakeCache.txt");
    const looksLikeZephyr =
        isRegularFile(cmakeCache) &&
        (isDirectory(path.join(zephyrBuild, "zephyr")) || cmakeCacheMentionsZephyrBase(cmakeCache));
    if (looksLikeZephyr) {
        return resolveZephyrEnvironment(workspace, zephyrBuild);
    }

    const probed = entryFile
        ? findNearestEspIdfRoots(entryFile, workspace, espBuildDirName)
        : findNearestEspIdfRoots(workspace, workspace, espBuildDirName);
    const projectRoot = probed.projectRoot;

    if (projectRoot) {
        const subBuild = resolveBuildDir(projectRoot, espBuildDirName);
        if (isRegularFile(path.join(subBuild, "config.env"))) {
            return resolveEspIdfEnvironment(projectRoot, espBuildDirName);
        }
    }

    const idfPath = resolveIdfPathFromHints([entryFile, projectRoot, workspace], env, explicitPaths);
    if (idfPath && (projectRoot || probed.idfRoot || isEspIdfSdkRoot(workspace))) {
        return resolveEspIdfStaticEnvironment({ idfPath, projectRoot, env });
    }

    const hint = sdkShapeHint(projectRoot ?? workspace);
    if (hint === "zephyr") {
        const zephyrBase = resolveZephyrBaseFromHints(
            [entryFile, projectRoot, workspace],
            env,
            explicitZephyrPaths
        );
        if (zephyrBase) {
            return resolveZephyrStaticEnvironment({
                zephyrBase,
                projectRoot: isZephyrSdkRoot(workspace) ? undefined : workspace,
                env,
            });
        }
    }
    if (hint) {
        return {
            ok: false,
            kind: hint,
            reason: `检测到 ${hint} 工程但缺少构建产物（需要 ${hint === "zephyr" ? "build/build.ninja 或 build/CMakeCache.txt" : "build/config.env 或定位到 ESP-IDF 根目录"}）`,
            remedy: hint === "zephyr"
                ? "请先完成一次构建（如 west build），或设置 kconfig.zephyr.zephyrBase / 选择 Zephyr 根目录"
                : "请设置 kconfig.espIdf.idfPath、选择 ESP-IDF 根目录，或运行一次 idf.py reconfigure",
        };
    }

    return {
        ok: false,
        kind: "generic",
        reason: "未检测到 ESP-IDF / Zephyr 构建目录",
    };
}

function sdkShapeHint(workspace: string): "zephyr" | "esp-idf" | null {

    if (isRegularFile(path.join(workspace, ".west", "config"))) {
        return "zephyr";
    }

    const cmakeLists = path.join(workspace, "CMakeLists.txt");
    let text: string;
    try {
        text = fs.readFileSync(cmakeLists, "utf8");
    } catch {
        text = "";
    }
    if (/find_package\s*\(\s*Zephyr/i.test(text)) {
        return "zephyr";
    }
    if (/project\s*\(\s*.*\)\s*$|include\s*\(\s*\$\{?IDF_PATH\}?\/tools\/cmake\/project\.cmake/i.test(text)) {
        return "esp-idf";
    }

    if (isRegularFile(path.join(workspace, "sdkconfig"))) {
        return "esp-idf";
    }
    return null;
}

interface CacheEntry {
    signature: string;
    trackedFiles: string[];
    result: SdkResolveResult;
}

const CACHE = new Map<string, CacheEntry>();

function signatureOf(files: string[]): string {
    return files.map((file) => `${file}:${statSignature(file)}`).join("|");
}

export function clearSdkEnvironmentCache(): void {
    CACHE.clear();
}
