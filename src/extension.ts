/*
 * Kconfig-editor for VSCode
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *    http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as fsSync from 'fs';
import * as path from 'path';

import * as vscode from 'vscode';
import { MenuconfigPanel } from './menuconfig/MenuconfigPanel';
import { KconfigServer } from './menuconfig/KconfigServer';
import { FileWatcher } from './menuconfig/fileWatcher';
import { ParsedTreeCache } from './menuconfig/ParsedTreeCache';
import { Logger } from './logger/logger';
import { t } from './i18n';
import { registerScenarioBridge } from './views/webview/e2e/bridge';
import { isKconfigDocument, shouldAutoOpen } from './menuconfig/autoOpen';
import { getConfiguredEspIdfPaths, getConfiguredZephyrBasePaths } from './menuconfig/espIdfSettings';
import { resolveSdkEnvironment, clearSdkEnvironmentCache } from './sdk';
import { findRtThreadRoot, hasRtThreadProjectMarkers } from './rtthread/pkgsDirResolver';

function tryAutoOpen(uri: vscode.Uri | undefined): void {
    if (!uri || !isKconfigDocument(uri.fsPath)) {
        return;
    }

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (!workspaceFolder) {

        return;
    }

    const enabled = vscode.workspace
        .getConfiguration()
        .get<boolean>('kconfig.autoOpen.enabled', false);
    if (!enabled) {
        return;
    }

    const resolved = resolveSdkEnvironment(workspaceFolder.uri.fsPath, {
        entryFile: uri.fsPath,
        espIdfPaths: getConfiguredEspIdfPaths(workspaceFolder.uri),
    });
    if (!shouldAutoOpen({
        filePath: uri.fsPath,
        sdk: resolved.ok ? resolved.env : undefined,
        enabled,
        fileExists: (p) => fsSync.existsSync(p),

        projectRoot: (resolved.ok ? resolved.env.projectRoot : undefined) ?? workspaceFolder.uri.fsPath,
    })) {
        return;
    }

    MenuconfigPanel.createOrShow(
        extensionUriOf(),
        workspaceFolder.uri,
        uri
    );
}

let cachedExtensionUri: vscode.Uri | undefined;
function extensionUriOf(): vscode.Uri {
    if (!cachedExtensionUri) {

        throw new Error('extensionUri not initialized');
    }
    return cachedExtensionUri;
}

function detectAnyEmbeddedSdkWorkspace(): boolean {
    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const folder of folders) {
        const folderPath = folder.uri.fsPath;
        const sdk = resolveSdkEnvironment(folderPath, {
            espIdfPaths: getConfiguredEspIdfPaths(folder.uri),
            zephyrBasePaths: getConfiguredZephyrBasePaths(folder.uri),
        });
        if (sdk.ok || sdk.kind !== 'generic') {
            return true;
        }
        if (hasRtThreadProjectMarkers(folderPath) || findRtThreadRoot(folderPath)) {
            return true;
        }
    }
    return false;
}

function updateSdkDetectedContext(): void {
    try {
        const detected = detectAnyEmbeddedSdkWorkspace();
        if (typeof vscode.commands?.executeCommand === 'function') {
            void Promise.resolve(
                vscode.commands.executeCommand('setContext', 'kconfig.sdkDetected', detected)
            ).catch(() => undefined);
        }
    } catch { /* intentionally empty */

    }
}

function scheduleSdkPrewarm(context: vscode.ExtensionContext): void {
    if (!vscode.workspace.isTrusted || vscode.workspace.workspaceFolders?.length !== 1) {
        return;
    }
    const folder = vscode.workspace.workspaceFolders[0].uri;
    if (folder.scheme !== 'file') {
        return;
    }
    const timer = setTimeout(() => {
        try {
            if (vscode.workspace.workspaceFolders?.length !== 1
                || vscode.workspace.workspaceFolders[0].uri.fsPath !== folder.fsPath
                || !vscode.workspace.getConfiguration('kconfig').get<boolean>('prewarm.enabled', false)
                || KconfigServer.getInstance() || MenuconfigPanel.currentPanel) {
                return;
            }
            const sdk = resolveSdkEnvironment(folder.fsPath, {
                espIdfPaths: getConfiguredEspIdfPaths(folder),
                zephyrBasePaths: getConfiguredZephyrBasePaths(folder),
            });
            if (sdk.ok && sdk.env.kind === 'zephyr'
                && sdk.env.trackedFiles.some(file => /[\\/](build\.ninja|CMakeCache\.txt)$/.test(file))
                && fsSync.existsSync(sdk.env.configFile) && fsSync.statSync(sdk.env.configFile).isFile()) {
                void KconfigServer.prewarm({
                    workspaceFolder: folder,
                    kconfigFile: sdk.env.mainKconfigFile,
                    sdkEnv: sdk.env,
                    prewarmSdkKind: 'zephyr',
                }).catch(error => Logger.warn(() => `Zephyr 预热失败：${error}`));
                return;
            }
            if (sdk.ok && sdk.env.kind === 'esp-idf'
                && fsSync.existsSync(sdk.env.mainKconfigFile) && fsSync.statSync(sdk.env.mainKconfigFile).isFile()
                && fsSync.existsSync(sdk.env.configFile) && fsSync.statSync(sdk.env.configFile).isFile()) {
                void KconfigServer.prewarm({
                    workspaceFolder: folder,
                    kconfigFile: sdk.env.mainKconfigFile,
                    sdkEnv: sdk.env,
                    prewarmSdkKind: 'esp-idf',
                }).catch(error => Logger.warn(() => `ESP-IDF 预热失败：${error}`));
                return;
            }
            if (!sdk.ok && sdk.kind === 'generic' && hasRtThreadProjectMarkers(folder.fsPath)) {
                const rootKconfig = path.join(folder.fsPath, 'Kconfig');
                const rootConfig = path.join(folder.fsPath, '.config');
                if (fsSync.existsSync(rootKconfig) && fsSync.statSync(rootKconfig).isFile()
                    && fsSync.existsSync(rootConfig) && fsSync.statSync(rootConfig).isFile()
                    && findRtThreadRoot(folder.fsPath)) {
                    void KconfigServer.prewarm({
                        workspaceFolder: folder,
                        kconfigFile: rootKconfig,
                        configFile: rootConfig,
                        prewarmSdkKind: 'rt-thread',
                    }).catch(error => Logger.warn(() => `RT-Thread 预热失败：${error}`));
                }
            }
        } catch (error) {
            Logger.warn(() => `跳过 SDK 预热：${error}`);
        }
    }, 1500);
    context.subscriptions.push({ dispose: () => clearTimeout(timer) });
}

export function activate(context: vscode.ExtensionContext) {

    Logger.reset();
    Logger.info('Kconfig-editor extension is now active');

    cachedExtensionUri = context.extensionUri;
    updateSdkDetectedContext();
    if (typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') {
        context.subscriptions.push(
            vscode.workspace.onDidChangeWorkspaceFolders(() => {
                KconfigServer.cancelPrewarm();
                updateSdkDetectedContext();
            })
        );
    }

    const menuconfigCommand = vscode.commands.registerCommand('kconfig.menuconfig.start', async (uri?: vscode.Uri) => {

        let targetFile: vscode.Uri | undefined = uri;
        let workspaceFolder: vscode.WorkspaceFolder | undefined;

        if (targetFile) {

            workspaceFolder = vscode.workspace.getWorkspaceFolder(targetFile);
            if (!workspaceFolder) {
                vscode.window.showErrorMessage(t('command.error.fileNotInWorkspace'));
                return;
            }
        } else {

            const activeEditor = vscode.window.activeTextEditor;
            if (activeEditor) {
                targetFile = activeEditor.document.uri;
                workspaceFolder = vscode.workspace.getWorkspaceFolder(targetFile);
            } else {
                workspaceFolder = vscode.workspace.workspaceFolders?.[0];
            }

            if (!workspaceFolder) {
                vscode.window.showErrorMessage(t('command.error.noWorkspace'));
                return;
            }
        }

        MenuconfigPanel.createOrShow(
            context.extensionUri,
            workspaceFolder.uri,
            targetFile
        );
    });

    const saveDefconfigCommand = vscode.commands.registerCommand('kconfig.saveDefconfig', async () => {

        interface PanelWorkspaceAccessor { curWorkspaceFolder?: vscode.Uri }
        const panelWorkspaceFolder: vscode.Uri | undefined = (
            MenuconfigPanel.currentPanel as PanelWorkspaceAccessor | undefined
        )?.curWorkspaceFolder;
        const baseFolder: vscode.Uri | undefined =
            panelWorkspaceFolder ?? vscode.workspace.workspaceFolders?.[0]?.uri;
        if (!baseFolder) {
            vscode.window.showErrorMessage(t('command.error.noWorkspace'));
            return;
        }

        const kconfigServer = KconfigServer.getInstance();
        if (!kconfigServer) {
            vscode.window.showErrorMessage(t('command.error.noEditor'));
            return;
        }

        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(`${baseFolder.fsPath}/defconfig`),
            filters: {
                'Defconfig files': ['defconfig'],
                'All files': ['*']
            }
        });

        if (uri) {
            try {
                await kconfigServer.saveDefconfig(uri.fsPath);
            } catch (error: any) {
                vscode.window.showErrorMessage(`${t('command.error.saveDefconfigFailed')}: ${error.message}`);
            }
        }
    });

    const showLogCommand = vscode.commands.registerCommand('kconfig.showLog', () => {
        Logger.show();
    });

    const reloadCommand = vscode.commands.registerCommand('kconfig.menuconfig.reload', () => {
        if (!MenuconfigPanel.currentPanel) {

            void vscode.window.showInformationMessage(t('reload.noPanel'));
            return;
        }
        MenuconfigPanel.reload(context.extensionUri);
    });

    context.subscriptions.push(menuconfigCommand);
    context.subscriptions.push(saveDefconfigCommand);
    context.subscriptions.push(showLogCommand);
    context.subscriptions.push(reloadCommand);

    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor((editor) => {
            tryAutoOpen(editor?.document.uri);
        })
    );

    const scenarioBridgeDisposable = registerScenarioBridge(context, {
        getPanel: () => MenuconfigPanel.currentPanel,
    });
    if (scenarioBridgeDisposable) {
        context.subscriptions.push(scenarioBridgeDisposable);
    }

    context.subscriptions.push(
        vscode.window.registerWebviewPanelSerializer(MenuconfigPanel.viewType, {
            deserializeWebviewPanel: async (webviewPanel: vscode.WebviewPanel, state: unknown) => {
                MenuconfigPanel.revive(webviewPanel, context.extensionUri, state);
            },
        })
    );

    const fileWatcher = new FileWatcher(context);
    fileWatcher.initialize();
    scheduleSdkPrewarm(context);

    const configChangeListener = vscode.workspace.onDidChangeConfiguration(e => {
        if (
            e.affectsConfiguration('kconfig.prewarm.enabled') ||
            e.affectsConfiguration('kconfig.zephyr.zephyrBase') ||
            e.affectsConfiguration('kconfig.espIdf.idfPath') ||
            e.affectsConfiguration('kconfig.rtThread.rttRoot') ||
            e.affectsConfiguration('kconfig.rtThread.pkgsDir')
        ) {
            KconfigServer.cancelPrewarm();
        }

        if (e.affectsConfiguration('kconfig.rtThread.pkgsDir')) {
            ParsedTreeCache.clearAll('kconfig.rtThread.pkgsDir changed');
        } else if (
            e.affectsConfiguration('kconfig.rtThread.rttRoot') ||
            e.affectsConfiguration('kconfig.espIdf.idfPath') ||
            e.affectsConfiguration('kconfig.zephyr.zephyrBase')
        ) {
            ParsedTreeCache.clearAll('sdk/rtthread path configuration changed');
            clearSdkEnvironmentCache();
            updateSdkDetectedContext();
        }

        if (e.affectsConfiguration('kconfig.uiTheme')) {
            vscode.window.showInformationMessage(t('config.uiThemeChanged'));
        }
    });

    context.subscriptions.push(configChangeListener);

    context.subscriptions.push({
        dispose: () => MenuconfigPanel.currentPanel?.disposeForHostShutdown(),
    });
    context.subscriptions.push({
        dispose: () => Logger.dispose(),
    });
}

export async function deactivate(): Promise<void> {
    Logger.info('Kconfig-editor extension is now deactivated');

    KconfigServer.cancelPrewarm();
    ParsedTreeCache.clearAll('deactivate');

    clearSdkEnvironmentCache();
}
