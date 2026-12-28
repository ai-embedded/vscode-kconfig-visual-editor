import * as path from "path";
import * as vscode from "vscode";

import { Logger } from "../logger/logger";
import { formatPkgsDirForConfig, type RtThreadPkgsDirSource } from "./pkgsDir";
import {
    directoryExists,
    findRtThreadRoot,
    HOST_PKGS_ENV,
    HOST_RTT_ENV,
    isRtThreadSdkRoot,
    pickAutoPkgsDir,
    pickAutoRtThreadRoot,
    resolvePath,
    type PkgsDirHostEnv,
    type RttRootHostEnv,
} from "./pkgsDirResolver";

export interface RtThreadEnvironmentInfo {
    pkgsDir?: string;
    source: RtThreadPkgsDirSource;
    root?: string;
}

export function ensureRtThreadEnvironment(
    workspace: vscode.Uri,

    hostEnv: PkgsDirHostEnv = HOST_PKGS_ENV,
    hostRttEnv: RttRootHostEnv = HOST_RTT_ENV
): RtThreadEnvironmentInfo {
    const workspacePath = path.resolve(workspace.fsPath);
    const configuration = vscode.workspace.getConfiguration("kconfig", workspace);
    const rtThreadRoot = resolveRtThreadRoot(workspacePath, configuration, hostRttEnv);

    const configured = readExplicitConfiguredPkgsDir(configuration);
    if (configured) {
        const resolved = resolvePath(configured.value, workspacePath);
        if (resolved && directoryExists(resolved)) {
            return { pkgsDir: resolved, source: "configuration", root: rtThreadRoot };
        }

        Logger.warn(
            `kconfig.rtThread.pkgsDir 指向的目录不存在: ${resolved ?? configured.value}` +
                `（来源: ${configured.originLabel}），已忽略该配置并回退到自动探测；` +
                `请修正或删除该设置项。`
        );
    }

    const envResolved = pickAutoPkgsDir(workspacePath, rtThreadRoot, hostEnv);
    if (envResolved) {
        const { path: resolved, source } = envResolved;
        persistWorkspaceValue(configuration, resolved, source);
        return { pkgsDir: resolved, source, root: rtThreadRoot };
    }

    if (rtThreadRoot) {
        Logger.warn("未能检测到 RT-Thread PKGS_DIR，相关包将无法加载。");
    }
    return { pkgsDir: undefined, source: "none", root: rtThreadRoot };
}

function resolveRtThreadRoot(
    workspacePath: string,
    configuration: vscode.WorkspaceConfiguration,
    hostRttEnv: RttRootHostEnv
): string | undefined {
    const configured = readExplicitConfiguredSetting(configuration, "rtThread.rttRoot");
    if (configured) {
        const resolved = resolvePath(configured.value, workspacePath);
        if (resolved && isRtThreadSdkRoot(resolved)) {
            return resolved;
        }
        Logger.warn(
            `kconfig.rtThread.rttRoot 指向的目录不是有效的 RT-Thread 根目录: ${resolved ?? configured.value}` +
                `（来源: ${configured.originLabel}），已忽略该配置并回退到自动探测；请修正或删除该设置项。`
        );
    }

    return pickAutoRtThreadRoot(workspacePath, hostRttEnv) ?? findRtThreadRoot(workspacePath);
}

function readExplicitConfiguredPkgsDir(
    configuration: vscode.WorkspaceConfiguration
): { value: string; originLabel: string } | undefined {
    return readExplicitConfiguredSetting(configuration, "rtThread.pkgsDir");
}

function readExplicitConfiguredSetting(
    configuration: vscode.WorkspaceConfiguration,
    key: string
): { value: string; originLabel: string } | undefined {
    const inspected = configuration.inspect<string>(key);

    const explicit = configuredOrigin(inspected?.workspaceFolderValue, "文件夹设置") ??
        configuredOrigin(inspected?.workspaceValue, "工作区设置") ??
        configuredOrigin(inspected?.globalValue, "用户全局设置");
    return explicit;
}

function configuredOrigin(value: string | undefined, originLabel: string): { value: string; originLabel: string } | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    const trimmed = value.trim();
    if (!trimmed) {
        return undefined;
    }
    return { value: trimmed, originLabel };
}

function persistWorkspaceValue(
    configuration: vscode.WorkspaceConfiguration,
    value: string,
    source: RtThreadPkgsDirSource
): void {
    const displayValue = formatPkgsDirForConfig(value, source);
    const inspected = configuration.inspect<string>("rtThread.pkgsDir");
    const hasUserValue = Boolean(
        inspected?.workspaceValue ??
        inspected?.workspaceFolderValue ??
        inspected?.globalValue
    );

    if (!hasUserValue && inspected?.defaultValue !== displayValue) {

        configuration
            .update("rtThread.pkgsDir", displayValue, vscode.ConfigurationTarget.WorkspaceFolder)
            .then(undefined, (error: unknown) => {
                Logger.warn(`更新工作区文件夹 PKGS_DIR 配置失败: ${String(error)}`);
            });
    }
}
