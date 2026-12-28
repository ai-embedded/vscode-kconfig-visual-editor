import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { dedupePaths, isDirectory, isRegularFile, readTextFile, resolveBuildDir } from "./fsProbe";
import type { SdkEnvironment, SdkResolveResult } from "./types";

const IDF_TARGET_RE = /^CONFIG_IDF_TARGET="([^"]+)"$/m;
const IDF_INIT_VERSION_RE = /^CONFIG_IDF_INIT_VERSION="([0-9]+\.[0-9]+\.[0-9]+)"$/;
const PROJECT_CMAKE_RE = /include\s*\(\s*[^)]*tools\/cmake\/project\.cmake/i;
const SKIP_SUBDIR_NAMES = new Set(["test", "tests", "test_apps", "examples", "private_include"]);

export function isEspIdfSdkRoot(dir: string): boolean {
    return (
        isRegularFile(path.join(dir, "Kconfig")) &&
        isDirectory(path.join(dir, "components")) &&
        isRegularFile(path.join(dir, "tools", "cmake", "project.cmake"))
    );
}

export function isEspIdfProjectRoot(dir: string, espBuildDir = "build"): boolean {
    const buildDir = resolveBuildDir(dir, espBuildDir);
    if (
        isRegularFile(path.join(buildDir, "config.env")) ||
        isRegularFile(path.join(buildDir, "config", "config.env"))
    ) {
        return true;
    }

    const cmakeText = readTextFile(path.join(dir, "CMakeLists.txt"));
    if (cmakeText && PROJECT_CMAKE_RE.test(cmakeText)) {
        return true;
    }

    return Boolean(cmakeText) && isRegularFile(path.join(dir, "sdkconfig"));
}

function isInsideOrEqual(target: string, boundary: string): boolean {
    const rel = path.relative(path.resolve(boundary), path.resolve(target));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveStartDirectory(startPath: string): string {
    const resolved = path.resolve(startPath);
    if (isDirectory(resolved)) {
        return resolved;
    }
    return path.dirname(resolved);
}

export function findNearestEspIdfRoots(
    startPath: string,
    boundaryDir?: string,
    espBuildDir = "build"
): { projectRoot?: string; idfRoot?: string } {
    let cur = resolveStartDirectory(startPath);
    const normalizedBoundary = boundaryDir ? path.resolve(boundaryDir) : undefined;
    let projectRoot: string | undefined;
    let idfRoot: string | undefined;

    for (let depth = 0; depth < 64; depth++) {
        if (
            !projectRoot &&
            (!normalizedBoundary || isInsideOrEqual(cur, normalizedBoundary)) &&
            !isEspIdfSdkRoot(cur) &&
            isEspIdfProjectRoot(cur, espBuildDir)
        ) {
            projectRoot = cur;
        }
        if (!idfRoot && isEspIdfSdkRoot(cur)) {
            idfRoot = cur;
        }
        if (projectRoot && idfRoot) {
            break;
        }
        const parent = path.dirname(cur);
        if (parent === cur) {
            break;
        }
        cur = parent;
    }

    return { projectRoot, idfRoot };
}

function expandHomeDir(p: string): string {
    const trimmed = p.trim();
    if (trimmed === "~") {
        return os.homedir();
    }
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
        return path.join(os.homedir(), trimmed.slice(2));
    }
    return trimmed;
}

function compareSemverDesc(a: string | undefined, b: string | undefined): number {
    const parse = (v?: string): number[] =>
        (v ?? "")
            .split(/[^0-9]+/)
            .filter(Boolean)
            .slice(0, 3)
            .map((n) => Number.parseInt(n, 10));
    const pa = parse(a);
    const pb = parse(b);
    for (let i = 0; i < 3; i++) {
        const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
}

function readIdfPathsFromManifests(env: Record<string, string | undefined>): string[] {
    const candidates: Array<{ path: string; version?: string; priority: number }> = [];

    const eimPath =
        env.EIM_IDF_JSON_PATH?.trim() ||
        (process.platform === "win32"
            ? path.join("C:", "Espressif", "tools", "eim_idf.json")
            : path.join(os.homedir(), ".espressif", "tools", "eim_idf.json"));
    const eimText = readTextFile(eimPath);
    if (eimText) {
        try {
            const parsed = JSON.parse(eimText) as {
                idfInstalled?: Array<{ path?: string; version?: string; status?: string }>;
            };
            if (Array.isArray(parsed.idfInstalled)) {
                for (const item of parsed.idfInstalled) {
                    if (item?.path && (!item.status || item.status.toLowerCase() === "finished")) {
                        candidates.push({ path: path.resolve(item.path), version: item.version, priority: 1 });
                    }
                }
            }
        } catch { /* intentionally empty */

        }
    }

    const toolsDir =
        env.IDF_TOOLS_PATH?.trim() ||
        (process.platform === "win32"
            ? path.join("C:", "Espressif")
            : path.join(os.homedir(), ".espressif"));
    const espIdfJsonText = readTextFile(path.join(toolsDir, "esp_idf.json"));
    if (espIdfJsonText) {
        try {
            const parsed = JSON.parse(espIdfJsonText) as {
                idfSelectedId?: string;
                idfInstalled?: Record<string, { path?: string; version?: string }>;
            };
            const installed = parsed.idfInstalled;
            if (installed && typeof installed === "object" && !Array.isArray(installed)) {
                for (const [id, item] of Object.entries(installed)) {
                    if (item?.path) {
                        const isSelected = Boolean(parsed.idfSelectedId && id === parsed.idfSelectedId);
                        candidates.push({
                            path: path.resolve(item.path),
                            version: item.version,
                            priority: isSelected ? 0 : 2,
                        });
                    }
                }
            }
        } catch { /* intentionally empty */

        }
    }

    return candidates
        .filter((c) => isEspIdfSdkRoot(c.path))
        .sort((a, b) => a.priority - b.priority || compareSemverDesc(a.version, b.version))
        .map((c) => c.path);
}

export function resolveIdfPathFromHints(
    candidates: Array<string | undefined>,
    env: Record<string, string | undefined> = process.env,
    explicitIdfPaths: Array<string | undefined> = []
): string | undefined {
    for (const explicit of explicitIdfPaths) {
        if (!explicit?.trim()) {
            continue;
        }
        const resolved = path.resolve(expandHomeDir(explicit));
        if (isEspIdfSdkRoot(resolved)) {
            return resolved;
        }
    }

    for (const candidate of candidates) {
        if (!candidate) {
            continue;
        }
        const { idfRoot } = findNearestEspIdfRoots(candidate);
        if (idfRoot) {
            return idfRoot;
        }
    }

    const envIdfPath = env.IDF_PATH?.trim();
    if (envIdfPath) {
        const resolved = path.resolve(expandHomeDir(envIdfPath));
        if (isEspIdfSdkRoot(resolved)) {
            return resolved;
        }
    }

    const fromManifests = readIdfPathsFromManifests(env);
    if (fromManifests.length > 0) {
        return fromManifests[0];
    }

    return undefined;
}

function readIdfVersion(idfPath: string, env: Record<string, string | undefined>): string | undefined {
    const versionCmake = readTextFile(path.join(idfPath, "tools", "cmake", "version.cmake"));
    if (versionCmake) {
        const major = /set\s*\(\s*IDF_VERSION_MAJOR\s+(\d+)\s*\)/.exec(versionCmake)?.[1];
        const minor = /set\s*\(\s*IDF_VERSION_MINOR\s+(\d+)\s*\)/.exec(versionCmake)?.[1];
        const patch = /set\s*\(\s*IDF_VERSION_PATCH\s+(\d+)\s*\)/.exec(versionCmake)?.[1];
        if (major && minor && patch) {
            return `${major}.${minor}.${patch}`;
        }
    }
    return env.IDF_VERSION?.trim() || undefined;
}

function readIdfTarget(projectRoot: string | undefined, env: Record<string, string | undefined>): string {
    if (projectRoot) {
        for (const filename of ["sdkconfig", "sdkconfig.defaults"]) {
            const text = readTextFile(path.join(projectRoot, filename));
            const match = text ? IDF_TARGET_RE.exec(text) : null;
            if (match?.[1]) {
                return match[1];
            }
        }
    }
    return env.IDF_TARGET?.trim() || "esp32";
}

function readInitialIdfVersion(configFile: string): string | undefined {
    const text = readTextFile(configFile);
    if (!text) {
        return undefined;
    }
    for (const rawLine of text.split(/\r?\n/)) {
        const match = IDF_INIT_VERSION_RE.exec(rawLine.trim());
        if (match) {
            return match[1];
        }
    }
    return undefined;
}

function collectKconfigPair(
    dir: string,
    kconfigs: string[],
    projbuilds: string[]
): void {
    const kconfig = path.join(dir, "Kconfig");
    if (isRegularFile(kconfig)) {
        kconfigs.push(kconfig);
    }
    const projbuild = path.join(dir, "Kconfig.projbuild");
    if (isRegularFile(projbuild)) {
        projbuilds.push(projbuild);
    }
}

function scanComponentDirectory(
    componentsRoot: string,
    kconfigs: string[],
    projbuilds: string[],
    maxDepth = 2
): void {
    if (!isDirectory(componentsRoot)) {
        return;
    }
    const visit = (dir: string, depth: number): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) {
                continue;
            }
            if (entry.name.startsWith(".") || SKIP_SUBDIR_NAMES.has(entry.name)) {
                continue;
            }
            const subDir = path.join(dir, entry.name);
            collectKconfigPair(subDir, kconfigs, projbuilds);
            if (depth < maxDepth) {
                visit(subDir, depth + 1);
            }
        }
    };
    visit(componentsRoot, 1);
}

function expandPathVars(rawPath: string, idfPath: string, projectRoot: string): string {
    return rawPath
        .replace(/\$\{?ENV\{IDF_PATH\}\}?|\$\{IDF_PATH\}|\$IDF_PATH/g, idfPath)
        .replace(/\$\{CMAKE_CURRENT_SOURCE_DIR\}|\$\{PROJECT_DIR\}/g, projectRoot);
}

function collectExtraComponentDirs(projectRoot: string, idfPath: string): string[] {
    const dirs: string[] = [];

    const cmakeText = readTextFile(path.join(projectRoot, "CMakeLists.txt"));
    if (cmakeText) {
        const extraRe = /set\s*\(\s*EXTRA_COMPONENT_DIRS\s+([^)]+)\)/gi;
        let match: RegExpExecArray | null;
        while ((match = extraRe.exec(cmakeText)) !== null) {
            const tokens = match[1]
                .split(/\s+/)
                .map((t) => t.replace(/^["']|["']$/g, "").trim())
                .filter(Boolean);
            for (const token of tokens) {
                const expanded = expandPathVars(token, idfPath, projectRoot);
                const resolved = path.isAbsolute(expanded)
                    ? path.normalize(expanded)
                    : path.resolve(projectRoot, expanded);
                if (isDirectory(resolved)) {
                    dirs.push(resolved);
                }
            }
        }
    }

    const manifestCandidates = [path.join(projectRoot, "main", "idf_component.yml")];
    const projComponents = path.join(projectRoot, "components");
    if (isDirectory(projComponents)) {
        try {
            for (const entry of fs.readdirSync(projComponents, { withFileTypes: true })) {
                if (entry.isDirectory()) {
                    manifestCandidates.push(path.join(projComponents, entry.name, "idf_component.yml"));
                }
            }
        } catch { /* intentionally empty */

        }
    }
    const pathLineRe = /^\s*path:\s*["']?([^"'\r\n#]+)["']?/gm;
    for (const manifest of manifestCandidates) {
        const text = readTextFile(manifest);
        if (!text) {
            continue;
        }
        let m: RegExpExecArray | null;
        while ((m = pathLineRe.exec(text)) !== null) {
            const expanded = expandPathVars(m[1].trim(), idfPath, projectRoot);
            const resolved = path.isAbsolute(expanded)
                ? path.normalize(expanded)
                : path.resolve(path.dirname(manifest), expanded);
            if (isDirectory(resolved)) {
                dirs.push(resolved);
            }
        }
    }

    return dedupePaths(dirs);
}

function writeSourceFileIfChanged(filePath: string, sourcePaths: string[]): void {
    const normalized = dedupePaths(sourcePaths.map((p) => path.resolve(p))).sort();
    const content = normalized.map((p) => `source "${p.replace(/\\/g, "/")}"`).join("\n");
    const existing = readTextFile(filePath);
    if (existing === content) {
        return;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
}

export function resolveEspIdfStaticEnvironment(options: {
    idfPath: string;
    projectRoot?: string;
    env?: Record<string, string | undefined>;
}): SdkResolveResult {
    const idfPath = path.resolve(options.idfPath);
    if (!isEspIdfSdkRoot(idfPath)) {
        return {
            ok: false,
            kind: "esp-idf",
            reason: `无效的 ESP-IDF 根目录: ${idfPath}`,
        };
    }

    const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : undefined;
    const processEnv = options.env ?? process.env;

    const kconfigs: string[] = [];
    const projbuilds: string[] = [];

    scanComponentDirectory(path.join(idfPath, "components"), kconfigs, projbuilds, 2);

    if (projectRoot) {
        collectKconfigPair(path.join(projectRoot, "main"), kconfigs, projbuilds);
        scanComponentDirectory(path.join(projectRoot, "components"), kconfigs, projbuilds, 2);
        scanComponentDirectory(path.join(projectRoot, "managed_components"), kconfigs, projbuilds, 2);
        for (const extraDir of collectExtraComponentDirs(projectRoot, idfPath)) {
            collectKconfigPair(extraDir, kconfigs, projbuilds);
            scanComponentDirectory(extraDir, kconfigs, projbuilds, 1);
        }
    }

    const cacheKeyHash = crypto
        .createHash("sha1")
        .update(`${idfPath}\0${projectRoot ?? "<sdk-only>"}`)
        .digest("hex")
        .slice(0, 12);
    const synthDir = path.join(os.tmpdir(), "vscode-kconfig-espidf", cacheKeyHash);
    const kconfigSource = path.join(synthDir, "kconfigs.in");
    const projbuildSource = path.join(synthDir, "kconfigs_projbuild.in");

    writeSourceFileIfChanged(kconfigSource, kconfigs);
    writeSourceFileIfChanged(projbuildSource, projbuilds);

    const mainKconfigFile = path.join(idfPath, "Kconfig");
    const configFile = projectRoot
        ? path.join(projectRoot, "sdkconfig")
        : path.join(synthDir, "sdkconfig");

    const idfTarget = readIdfTarget(projectRoot, processEnv);
    const idfToolchain = processEnv.IDF_TOOLCHAIN?.trim() || "gcc";
    const idfVersion = readIdfVersion(idfPath, processEnv);
    const versionFromSdkconfig = readInitialIdfVersion(configFile);
    const initialVersion = versionFromSdkconfig ?? idfVersion;

    const vars: Record<string, string> = {
        IDF_PATH: idfPath,
        IDF_TARGET: idfTarget,
        IDF_TOOLCHAIN: idfToolchain,
        IDF_ENV_FPGA: processEnv.IDF_ENV_FPGA ?? "",
        COMPONENT_KCONFIGS_SOURCE_FILE: kconfigSource,
        COMPONENT_KCONFIGS_PROJBUILD_SOURCE_FILE: projbuildSource,
        srctree: idfPath,
    };
    if (idfVersion) {
        vars.IDF_VERSION = idfVersion;
    }
    if (initialVersion) {
        vars.IDF_INIT_VERSION = initialVersion;
    }

    const diagnostics: string[] = [
        "模式: 静态扫描兜底（未找到 build/config.env）",
        `IDF_PATH: ${idfPath}`,
        `IDF_TARGET: ${idfTarget}`,
        `主 Kconfig: ${mainKconfigFile}`,
        projectRoot ? `工程根: ${projectRoot}` : "工程根: <纯 SDK 视图>",
        `扫描组件 Kconfig: ${kconfigs.length} 个, Kconfig.projbuild: ${projbuilds.length} 个`,
    ];

    const trackedFiles = dedupePaths([
        kconfigSource,
        projbuildSource,
        ...(projectRoot
            ? [
                  path.join(projectRoot, "CMakeLists.txt"),
                  path.join(projectRoot, "sdkconfig"),
                  path.join(projectRoot, "sdkconfig.defaults"),
              ].filter(isRegularFile)
            : []),
    ]);

    const env: SdkEnvironment = {
        kind: "esp-idf",
        projectRoot,
        vars,
        mainKconfigFile,
        configFile,
        trackedFiles,
        diagnostics,
    };
    return { ok: true, env };
}
