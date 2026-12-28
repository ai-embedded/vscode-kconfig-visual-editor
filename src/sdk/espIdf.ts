import * as path from "path";

import { dedupePaths, isRegularFile, readTextFile, resolveBuildDir } from "./fsProbe";
import type { SdkEnvironment, SdkResolveResult } from "./types";

const REQUIRED_KEYS = [
    "IDF_PATH",
    "IDF_TARGET",
    "COMPONENT_KCONFIGS_SOURCE_FILE",
    "COMPONENT_KCONFIGS_PROJBUILD_SOURCE_FILE",
] as const;

const RECONFIGURE_REMEDY = "请先运行一次 idf.py reconfigure";

function configEnvCandidates(buildDir: string): string[] {
    return [path.join(buildDir, "config.env"), path.join(buildDir, "config", "config.env")];
}

function toAbsolute(value: string, baseDir: string): string {
    return path.isAbsolute(value) ? path.normalize(value) : path.resolve(baseDir, value);
}

const IDF_INIT_VERSION_RE = /^CONFIG_IDF_INIT_VERSION="([0-9]+\.[0-9]+\.[0-9]+)"$/;

function readInitialIdfVersion(configFile: string): string | undefined {
    const text = readTextFile(configFile);
    if (text === undefined) {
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

function asNonEmptyString(value: unknown): string | undefined {
    if (typeof value === "number" || typeof value === "boolean") {
        return String(value);
    }
    if (typeof value !== "string") {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? value : undefined;
}

export function resolveEspIdfEnvironment(
    projectDir: string,
    buildDirName = "build"
): SdkResolveResult {
    const projectRoot = path.resolve(projectDir);
    const buildDir = resolveBuildDir(projectRoot, buildDirName);

    let configEnvPath: string | undefined;
    for (const candidate of configEnvCandidates(buildDir)) {
        if (isRegularFile(candidate)) {
            configEnvPath = candidate;
            break;
        }
    }
    if (!configEnvPath) {
        return {
            ok: false,
            kind: "esp-idf",
            reason: `未找到 ESP-IDF 的 config.env（已查找: ${configEnvCandidates(buildDir).join(", ")}）`,
            remedy: RECONFIGURE_REMEDY,
        };
    }

    const text = readTextFile(configEnvPath);
    if (text === undefined) {
        return {
            ok: false,
            kind: "esp-idf",
            reason: `无法读取 ${configEnvPath}`,
            remedy: RECONFIGURE_REMEDY,
        };
    }

    let parsed: unknown;
    try {

        parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch (error) {
        return {
            ok: false,
            kind: "esp-idf",
            reason: `config.env 不是合法 JSON: ${configEnvPath}（${String(error)}）`,
            remedy: RECONFIGURE_REMEDY,
        };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
            ok: false,
            kind: "esp-idf",
            reason: `config.env 的顶层内容不是对象: ${configEnvPath}`,
            remedy: RECONFIGURE_REMEDY,
        };
    }

    const raw = parsed as Record<string, unknown>;
    const readRequired = (key: (typeof REQUIRED_KEYS)[number]): string | undefined =>
        asNonEmptyString(raw[key]);
    const missing = REQUIRED_KEYS.filter((key) => readRequired(key) === undefined);
    if (missing.length > 0) {
        return {
            ok: false,
            kind: "esp-idf",
            reason: `config.env 缺少必需项: ${missing.join(", ")}（${configEnvPath}）`,
            remedy: RECONFIGURE_REMEDY,
        };
    }

    const idfPath = toAbsolute(readRequired("IDF_PATH") ?? "", projectRoot);
    const kconfigSource = toAbsolute(
        readRequired("COMPONENT_KCONFIGS_SOURCE_FILE") ?? "",
        projectRoot
    );
    const projbuildSource = toAbsolute(
        readRequired("COMPONENT_KCONFIGS_PROJBUILD_SOURCE_FILE") ?? "",
        projectRoot
    );

    const missingSources: string[] = [];
    if (!isRegularFile(kconfigSource)) {
        missingSources.push(kconfigSource);
    }
    if (!isRegularFile(projbuildSource)) {
        missingSources.push(projbuildSource);
    }
    if (missingSources.length > 0) {
        return {
            ok: false,
            kind: "esp-idf",
            reason: `config.env 引用的 Kconfig 入口文件不存在: ${missingSources.join(", ")}`,
            remedy: RECONFIGURE_REMEDY,
        };
    }

    const vars: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
        if (typeof value === "string") {
            vars[key] = value;
        } else if (typeof value === "number" || typeof value === "boolean") {
            vars[key] = String(value);
        }
    }

    vars.IDF_PATH = idfPath;
    vars.COMPONENT_KCONFIGS_SOURCE_FILE = kconfigSource;
    vars.COMPONENT_KCONFIGS_PROJBUILD_SOURCE_FILE = projbuildSource;

    vars.srctree = idfPath;

    const mainKconfigFile = path.join(idfPath, "Kconfig");
    const configFile = path.join(projectRoot, "sdkconfig");

    const versionFromSdkconfig = readInitialIdfVersion(configFile);
    const initialVersion = versionFromSdkconfig ?? vars.IDF_VERSION;
    if (initialVersion) {
        vars.IDF_INIT_VERSION = initialVersion;
    }

    const diagnostics: string[] = [
        `config.env: ${configEnvPath}`,
        `IDF_PATH: ${idfPath}`,
        `IDF_TARGET: ${vars.IDF_TARGET}`,
        `主 Kconfig: ${mainKconfigFile}`,
    ];
    if (configEnvPath !== configEnvCandidates(buildDir)[0]) {
        diagnostics.push(`主候选 config.env 不存在，已回退到: ${configEnvPath}`);
    }
    if (!isRegularFile(mainKconfigFile)) {

        diagnostics.push(`警告: IDF_PATH 下未找到顶层 Kconfig: ${mainKconfigFile}`);
    }
    if (!isRegularFile(configFile)) {

        diagnostics.push(`sdkconfig 尚未生成，写回时将创建: ${configFile}`);
    }

    if (initialVersion) {
        diagnostics.push(
            versionFromSdkconfig !== undefined
                ? `IDF_INIT_VERSION: ${initialVersion}（回读自 sdkconfig，IDF cmake 同口径）`
                : `IDF_INIT_VERSION: ${initialVersion}（sdkconfig 无该行，兜底用 IDF_VERSION）`
        );
    }

    const env: SdkEnvironment = {
        kind: "esp-idf",
        projectRoot,
        vars,
        mainKconfigFile,
        configFile,
        trackedFiles: dedupePaths([configEnvPath, kconfigSource, projbuildSource, configFile]),
        diagnostics,
    };
    return { ok: true, env };
}
