import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { type RtThreadPkgsDirSource } from "./pkgsDir";

export interface PkgsDirHostEnv {
    PKGS_DIR?: string;
    PKGS_ROOT?: string;
    ENV_ROOT?: string;
}

export const HOST_PKGS_ENV: PkgsDirHostEnv = {
    PKGS_DIR: process.env.PKGS_DIR,
    PKGS_ROOT: process.env.PKGS_ROOT,
    ENV_ROOT: process.env.ENV_ROOT,
};

export interface RttRootHostEnv {
    RTT_ROOT?: string;
    RTT_DIR?: string;
}

export const HOST_RTT_ENV: RttRootHostEnv = {
    RTT_ROOT: process.env.RTT_ROOT,
    RTT_DIR: process.env.RTT_DIR,
};

export function pickAutoPkgsDir(
    workspacePath: string,
    rtThreadRoot?: string,
    hostEnv: PkgsDirHostEnv = HOST_PKGS_ENV
): { path: string; source: RtThreadPkgsDirSource } | undefined {
    const candidates: Array<{ path: string; source: RtThreadPkgsDirSource }> = [];

    const envPkgsDir = (hostEnv.PKGS_DIR || "").trim();
    if (envPkgsDir) {
        candidates.push({ path: envPkgsDir, source: "environment" });
    }

    const envPkgsRoot = (hostEnv.PKGS_ROOT || "").trim();
    if (envPkgsRoot) {
        candidates.push({ path: envPkgsRoot, source: "environment" });
    }

    const envRoot = (hostEnv.ENV_ROOT || "").trim();
    if (envRoot) {
        candidates.push({ path: path.join(envRoot, "packages"), source: "environment" });
    }

    if (rtThreadRoot) {
        candidates.push({ path: path.join(rtThreadRoot, "packages"), source: "rt-thread" });
    }
    const defaultPkgs = path.join(os.homedir(), ".env", "packages");
    candidates.push({ path: defaultPkgs, source: "default" });

    for (const candidate of candidates) {
        const resolved = resolvePath(candidate.path, workspacePath);
        if (resolved && directoryExists(resolved)) {
            return { path: resolved, source: candidate.source };
        }
    }

    return undefined;
}

export function resolvePath(targetPath: string, basePath: string): string | undefined {
    if (!targetPath) {
        return undefined;
    }

    let expanded = targetPath.replace(/^~(?=$|[\\/])/, os.homedir());
    if (!path.isAbsolute(expanded)) {
        expanded = path.resolve(basePath, expanded);
    }
    return path.normalize(expanded);
}

export function findRtThreadRoot(start: string): string | undefined {
    let current = path.resolve(start);
    const visited = new Set<string>();

    while (!visited.has(current)) {
        if (rtThreadMarkersExist(current)) {
            return current;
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

export function directoryExists(target: string): boolean {
    try {
        return fs.statSync(target).isDirectory();
    } catch (error) {
        return false;
    }
}

export function isRtThreadSdkRoot(target: string): boolean {
    return Boolean(target) && rtThreadMarkersExist(target);
}

export function readEmbeddedStudioRtThreadRoot(workspacePath: string): string | undefined {
    const manifestPath = path.join(workspacePath, ".vscode", "embedded-studio.json");
    try {
        if (!fs.existsSync(manifestPath)) {
            return undefined;
        }
        const raw = fs.readFileSync(manifestPath, "utf8");
        const parsed = JSON.parse(raw) as { build?: { rtThreadRoot?: unknown } };
        const candidate = typeof parsed?.build?.rtThreadRoot === "string"
            ? parsed.build.rtThreadRoot.trim()
            : "";
        if (!candidate) {
            return undefined;
        }
        const resolved = resolvePath(candidate, workspacePath);
        if (resolved && isRtThreadSdkRoot(resolved)) {
            return resolved;
        }
    } catch {
        return undefined;
    }
    return undefined;
}

export function pickAutoRtThreadRoot(
    workspacePath: string,
    hostRttEnv: RttRootHostEnv = HOST_RTT_ENV
): string | undefined {
    const envCandidates = [hostRttEnv.RTT_ROOT, hostRttEnv.RTT_DIR];
    for (const raw of envCandidates) {
        const trimmed = (raw || "").trim();
        if (!trimmed) {
            continue;
        }
        const resolved = resolvePath(trimmed, workspacePath);
        if (resolved && isRtThreadSdkRoot(resolved)) {
            return resolved;
        }
    }

    return readEmbeddedStudioRtThreadRoot(workspacePath);
}

export function hasRtThreadProjectMarkers(workspacePath: string): boolean {
    const markers = ["rtconfig.py", "SConstruct", "SConscript", "rtconfig.h"];
    return markers.some((name) => fs.existsSync(path.join(workspacePath, name)));
}

export function isRtThreadProjectMissingSdkRoot(
    workspacePath: string,
    kconfigFile: string
): boolean {
    try {
        if (!hasRtThreadProjectMarkers(workspacePath)) {
            return false;
        }
        if (!fs.existsSync(kconfigFile) || !fs.statSync(kconfigFile).isFile()) {
            return false;
        }
        const content = fs.readFileSync(kconfigFile, "utf8");
        const lines = content.split(/\r?\n/).slice(0, 128);
        const referencesRttVar = lines.some((line) =>
            /^\s*(?:source|osource|rsource|gsource)\b.*(?:\$\((?:RTT_DIR|RTT_ROOT)\)|\$\{(?:RTT_DIR|RTT_ROOT)\}|\$(?:RTT_DIR|RTT_ROOT)\b)/.test(
                line
            )
        );
        if (!referencesRttVar) {
            return false;
        }

        const baseDir = path.dirname(kconfigFile);
        for (const line of lines) {
            const match = line.match(/^\s*(?:RTT_DIR|RTT_ROOT)\s*(?::=|=)\s*(.+?)\s*$/);
            if (!match) {
                continue;
            }
            const rawVal = match[1].trim().replace(/^["']|["']$/g, "");
            if (!rawVal || rawVal.includes("$")) {
                continue;
            }
            const resolved = resolvePath(rawVal, baseDir || workspacePath);
            if (resolved && isRtThreadSdkRoot(resolved)) {
                return false;
            }
        }
        return true;
    } catch {
        return false;
    }
}

function rtThreadMarkersExist(target: string): boolean {
    const toolsDir = path.join(target, "tools", "env_utility.py");
    const kconfigFile = path.join(target, "Kconfig");
    return fs.existsSync(toolsDir) && fs.existsSync(kconfigFile);
}
