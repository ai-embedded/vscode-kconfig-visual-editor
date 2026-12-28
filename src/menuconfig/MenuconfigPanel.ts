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

import * as path from "path";
import * as vscode from "vscode";

import * as fs from "fs";
import { Menu } from "./Menu";
import type { RangeBound } from "./rangeBounds";
import { KconfigServer, KconfigServerStartupMetrics } from "./KconfigServer";
import {
  type MenuInitialPayload,
  type PlannedMenuChunk,
  groupChunkTasksForBatches,
  planInitialMenuTransfer,
  serializeInitialMenuChunk,
} from "./MenuTransferSerializer";
import { runUnsavedCloseFlow } from "./unsavedCloseFlow";
import { type EncodedPayload, encodePayload, encodePayloadAsync } from "./initialPayloadEncode";
import { Logger } from "../logger/logger";
import { ParsedTreeCache } from "./ParsedTreeCache";
import { t, getCurrentLanguage } from "../i18n";
import { ScenarioChannel, isRunningUnderTest } from "../views/webview/e2e/bridge";
import { isEspIdfSdkRoot, isZephyrSdkRoot, resolveSdkEnvironment } from "../sdk";
import type { SdkEnvironment } from "../sdk/types";
import { isKconfigDocument } from "./autoOpen";
import { getConfiguredEspIdfPaths, getConfiguredZephyrBasePaths } from "./espIdfSettings";
import { ensureRtThreadEnvironment } from "../rtthread/environment";
import { isRtThreadProjectMissingSdkRoot, isRtThreadSdkRoot } from "../rtthread/pkgsDirResolver";

type WebviewColorTheme = "light" | "dark";

interface InitialTransferStartupMeta {
  sessionId: number;
  panelAgeMs: number;

  serverInitMs: number;
  getMenusMs: number;

  collapseStateMs: number;
  transferPlanMs: number;
  totalChunks: number;
  totalTaskBatches: number;
  priorityChunkCount: number;

  server?: KconfigServerStartupMetrics;
}

interface InitialTransferProgress {
  chunkBatches: PlannedMenuChunk[][];
  transferToken: number;
  priorityChunkCount: number;
  totalChunks: number;
  sessionId: number;
  startedAt: number;
  serializeMs: number;

  compressMs: number;
}

interface PreparedInitialBatch {
  chunkPayload: Array<{
    parentId: string;
    menus: MenuInitialPayload[];
    chunkIndex: number;
    totalChunks: number;
  }>;
  encodedPromise: Promise<{ encoded: EncodedPayload; compressMs: number }>;
}

export interface MenuconfigPanelState {
  workspaceFolder: string;
  targetFile?: string;
}

export class MenuconfigPanel {
  public static currentPanel: MenuconfigPanel | undefined;
  private static panelSeq = 0;
  private _disposed = false;
  private static readonly supportedThemes = ["default", "modern"] as const;
  private static readonly initialPayloadChunkSize = 120;

  private static readonly initialPayloadTaskBatchSize = 256;
  private static readonly startupSlowThresholdMs = 1500;

  public static reload(extensionUri: vscode.Uri): boolean {
    const existing = MenuconfigPanel.currentPanel;
    if (!existing || existing.isDisposed()) {
      return false;
    }
    if (existing.kconfigServer?.hasUnsavedChanges()) {
      void vscode.window.showWarningMessage(t("reload.blockedByUnsaved"));
      return false;
    }
    const workspaceFolder = existing.curWorkspaceFolder;
    const targetFile = existing.targetFile;

    existing.disposeInternal(true);
    MenuconfigPanel.createOrShow(extensionUri, workspaceFolder, targetFile);
    return true;
  }

  public static createOrShow(
    extensionUri: vscode.Uri,
    curWorkspaceFolder: vscode.Uri,
    targetFile?: vscode.Uri
  ) {
    const column = vscode.window.activeTextEditor
      ? vscode.window.activeTextEditor.viewColumn
      : undefined;

    const existingPanel = MenuconfigPanel.currentPanel;
    if (existingPanel && !existingPanel.isDisposed()) {

      const sameTarget =
        existingPanel.curWorkspaceFolder.fsPath === curWorkspaceFolder.fsPath &&
        (existingPanel.targetFile?.fsPath ?? undefined) === (targetFile?.fsPath ?? undefined);
      if (sameTarget) {
        try {
          existingPanel.panel.reveal(column);
          return;
        } catch (error) {

          Logger.error('Failed to reveal existing panel, creating new one', error as Error);
          MenuconfigPanel.currentPanel = undefined;
        }
      } else if (existingPanel.kconfigServer?.hasUnsavedChanges()) {

        try {
          existingPanel.panel.reveal(column);
        } catch (error) {
          Logger.error('Failed to reveal existing panel with unsaved changes', error as Error);
        }

        vscode.window.showErrorMessage(t('open.blockedByUnsaved'));
        return;
      } else {

        existingPanel.dispose();
      }
    }

    MenuconfigPanel.currentPanel = new MenuconfigPanel(
      extensionUri,
      column || vscode.ViewColumn.One,
      curWorkspaceFolder,
      targetFile
    );
  }

  public static revive(panel: vscode.WebviewPanel, extensionUri: vscode.Uri, state: unknown): void {
    const restored = MenuconfigPanel.parsePanelState(state);
    if (!restored) {
      Logger.error(
        "[PANEL] deserializeWebviewPanel: restored webview carries no usable state; disposing it instead of showing a blank panel"
      );
      try {
        panel.dispose();
      } catch (error) {
        Logger.error("Error disposing unrestorable panel", error as Error);
      }
      return;
    }

    try {
      panel.webview.options = {
        enableScripts: true,
        localResourceRoots: [
          vscode.Uri.joinPath(extensionUri, "dist"),
          vscode.Uri.joinPath(extensionUri, "dist", "views"),
        ],
      };
    } catch (error) {
      Logger.error("Failed to re-apply webview options on revive", error as Error);
    }

    const existing = MenuconfigPanel.currentPanel;
    if (existing && !existing.isDisposed()) {
      existing.disposeForHostShutdown();
    }

    MenuconfigPanel.currentPanel = new MenuconfigPanel(
      extensionUri,
      panel.viewColumn ?? vscode.ViewColumn.One,
      vscode.Uri.file(restored.workspaceFolder),
      restored.targetFile ? vscode.Uri.file(restored.targetFile) : undefined,
      panel
    );
  }

  private static parsePanelState(state: unknown): MenuconfigPanelState | undefined {
    if (!state || typeof state !== "object") {
      return undefined;
    }
    const candidate = state as Partial<MenuconfigPanelState>;
    if (typeof candidate.workspaceFolder !== "string" || candidate.workspaceFolder === "") {
      return undefined;
    }
    return {
      workspaceFolder: candidate.workspaceFolder,
      targetFile:
        typeof candidate.targetFile === "string" && candidate.targetFile !== ""
          ? candidate.targetFile
          : undefined,
    };
  }

  public isDisposed(): boolean {

    return this._disposed || this.disposeFlowStarted;
  }

  public static readonly viewType = "kconfig-menuconfig";
  private readonly curWorkspaceFolder: vscode.Uri;
  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private kconfigServer: KconfigServer | null = null;
  private targetFile?: vscode.Uri;
  private kconfigServerReady = false;
  private pendingInitValuesRequest = false;
  private initialPayloadTransferToken = 0;
  private lastInitialValuesSentAt = 0;
  private initializationToken = 0;
  private readonly panelId: number;
  private readonly panelCreatedAt = Date.now();
  private kconfigServerInitDurationMs = 0;
  private kconfigServerStartupMetrics: KconfigServerStartupMetrics | null = null;
  private initialTransferSessionSeq = 0;
  private disposeFlowStarted = false;

  private scenarioChannel: ScenarioChannel | null = null;

  private webviewHandshakeSeen = false;

  private readonly testMode: boolean = isRunningUnderTest();

  private pendingInitFailure: { reason: string; detail: string } | null = null;

  private constructor(
    extensionUri: vscode.Uri,
    column: vscode.ViewColumn,
    curWorkspaceFolder: vscode.Uri,
    targetFile?: vscode.Uri,

    existingPanel?: vscode.WebviewPanel
  ) {
    this.panelId = ++MenuconfigPanel.panelSeq;
    this.curWorkspaceFolder = curWorkspaceFolder;
    this.targetFile = targetFile;
    this.trace(`constructor start target=${targetFile?.fsPath || "(active)"}`);

    const menuconfigPanelTitle = targetFile
      ? `Kconfig Visual Editor - ${path.basename(targetFile.fsPath)}`
      : "Kconfig Visual Editor";
    this.panel = existingPanel ?? vscode.window.createWebviewPanel(
      MenuconfigPanel.viewType,
      menuconfigPanelTitle,
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,

        localResourceRoots: [
          vscode.Uri.joinPath(extensionUri, "dist"),
          vscode.Uri.joinPath(extensionUri, "dist", "views"),
        ],
      }
    );

    const scriptPath = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, "dist", "views", "webview-bundle.js")
    );
    const themeKey = this.resolveUiTheme();
    const colorThemeKind = this.mapColorThemeKind(vscode.window.activeColorTheme.kind);
    this.panel.webview.html = this.createMenuconfigHtml(scriptPath, themeKey, colorThemeKind);
    this.trace("webview html assigned");
    this.registerColorThemeSync();

    this.panel.onDidDispose(
      () => {
        void this.handlePanelDisposed();
      },
      null,
      this.disposables
    );

    this.panel.webview.onDidReceiveMessage(async (message) => {

      if (message && typeof message === "object"
          && (message as { type?: unknown }).type === "kconfigE2EResult") {
        this.scenarioChannel?.complete(message);
        return;
      }

      try {
        switch (message.command) {
          case "updateValue": {

            let updatedMenu: Menu | undefined;
            try {
              updatedMenu = JSON.parse(message.updated_value) as Menu;
            } catch (error) {
              Logger.error(
                `[PANEL] Failed to parse updateValue payload: ${String(message.updated_value)}`,
                error as Error
              );
              break;
            }

            if (!updatedMenu || typeof updatedMenu !== "object" || typeof updatedMenu.id !== "string" || updatedMenu.id === "") {
              Logger.error(`[PANEL] Ignored updateValue message without a valid menu id`);
              break;
            }

            if (this.kconfigServer) {
              this.kconfigServer.updateValue(updatedMenu);
            } else {
              Logger.error(`[PANEL] KconfigServer not available for updateValue`);
            }
            break;
          }
          case "saveChanges":
            if (this.kconfigServer) {
              try {
                await this.kconfigServer.saveConfig();

                vscode.window.setStatusBarMessage(`$(check) ${t('save.success')}`, 3000);
              } catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`${t('save.failed')}: ${errorMessage}`);
                Logger.error("Save configuration failed", error as Error);
              }
            } else {

              Logger.error(`[PANEL] KconfigServer not available for saveChanges`);
              vscode.window.showErrorMessage(t('save.failed'));
            }
            break;
          case "discardChanges":

            if (this.kconfigServer) {
              try {
                await this.kconfigServer.discardChanges();

                vscode.window.setStatusBarMessage(`$(discard) ${t('discard.success')}`, 3000);
              } catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`${t('discard.failed')}: ${errorMessage}`);
                Logger.error("Discard changes failed", error as Error);
              }
            } else {

              Logger.error(`[PANEL] KconfigServer not available for discardChanges`);
              vscode.window.showErrorMessage(t('discard.failed'));
            }
            break;
          case "requestInitValues": {
            this.trace(`requestInitValues received ready=${this.kconfigServerReady} hasServer=${!!this.kconfigServer}`);

            this.webviewHandshakeSeen = true;

            if (this.pendingInitFailure) {
              this.trace(`requestInitValues re-delivering init_failed reason=${this.pendingInitFailure.reason}`);
              this.tryPostWebviewMessage(
                {
                  command: "init_failed",
                  reason: this.pendingInitFailure.reason,
                  detail: this.pendingInitFailure.detail,
                },
                "init_failed(handshake)"
              );
              break;
            }
            if (!this.kconfigServerReady || !this.kconfigServer) {
              this.pendingInitValuesRequest = true;
              Logger.info("[PANEL] requestInitValues received before KconfigServer is ready; request queued.");
              break;
            }
            this.sendInitialValues();
            break;
          }
          case "setDefault":
            if (this.kconfigServer) {
              await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: t('reset.progress.title'),
                cancellable: false
              }, async (progress) => {
                try {
                  progress.report({ increment: 30, message: t('reset.progress.clearing') });
                  await this.kconfigServer!.resetToDefaults();

                  progress.report({ increment: 60, message: t('reset.progress.loading') });

                  progress.report({ increment: 100, message: t('reset.progress.complete') });

                  vscode.window.setStatusBarMessage(`$(refresh) ${t('reset.success')}`, 3000);
                } catch (error) {
                  const errorMessage = error instanceof Error ? error.message : String(error);
                  vscode.window.showErrorMessage(`${t('reset.failed')}: ${errorMessage}`);
                  Logger.error("Reset to defaults failed", error as Error);
                }
              });
            } else {

              Logger.error(`[PANEL] KconfigServer not available for setDefault`);
              vscode.window.showErrorMessage(t('reset.failed'));
            }
            break;
          case "requestMenuDetail": {
            if (!this.kconfigServer) {

              Logger.error(`[PANEL] KconfigServer not available for requestMenuDetail`);
              const unavailableId = typeof message.id === "string" ? message.id : "";
              if (unavailableId) {
                this.tryPostWebviewMessage(
                  { command: "menu_detail", id: unavailableId, detail: null },
                  "menu_detail(no server)"
                );
              }
              break;
            }
            const requestedId = typeof message.id === "string" ? message.id : "";
            if (!requestedId) {
              break;
            }
            try {
              const detail = this.kconfigServer.getMenuDetailById(requestedId);

              this.tryPostWebviewMessage(
                { command: "menu_detail", id: requestedId, detail },
                "menu_detail"
              );
            } catch (error) {
              Logger.error("Failed to send menu detail", error as Error);
            }
            break;
          }
          default:
            Logger.error(`Unrecognized command: ${message.command}`);
            break;
        }
      } catch (error) {
        Logger.error(
          `[PANEL] Unhandled error while processing '${message.command}' message`,
          error as Error
        );
      }
    }, null, this.disposables);

    void this.initializeKconfigServer();
  }

  public async runScenarioActions(actions: readonly unknown[]): Promise<unknown> {
    const channel = this.ensureScenarioChannel();
    return channel.request(actions);
  }

  public disposePanel(): void {
    this.dispose();
  }

  public queryTreeSymbols(): string[] {
    const names: string[] = [];
    const walk = (menus: Menu[]): void => {
      for (const menu of menus) {
        if (menu.name) {
          names.push(menu.name);
        }
        if (menu.children && menu.children.length > 0) {
          walk(menu.children);
        }
      }
    };
    walk(this.kconfigServer?.getMenus() ?? []);
    return names;
  }

  public async requestSave(): Promise<boolean> {
    if (!this.kconfigServer) {
      return false;
    }
    try {
      await this.kconfigServer.saveConfig();
      return true;
    } catch (error) {
      Logger.error("Failed to save config through the e2e bridge", error as Error);
      return false;
    }
  }

  public async requestSaveDefconfig(filepath?: string): Promise<boolean> {
    if (!this.kconfigServer) {
      return false;
    }
    try {
      await this.kconfigServer.saveDefconfig(filepath);
      return true;
    } catch (error) {
      Logger.error("Failed to save defconfig through the e2e bridge", error as Error);
      return false;
    }
  }

  public getScenarioSnapshot(): {
    panelId: number;
    disposed: boolean;
    kconfigServerReady: boolean;

    cacheHit: boolean | null;

    cacheEpoch: number;

    webviewHandshakeSeen: boolean;
    webviewVisible: boolean;
    targetFile?: string;
  } {
    return {
      panelId: this.panelId,
      disposed: this._disposed,
      kconfigServerReady: this.kconfigServerReady,
      cacheHit: this.kconfigServerStartupMetrics?.parse?.cacheHit ?? null,
      cacheEpoch: ParsedTreeCache.currentEpoch(),
      webviewHandshakeSeen: this.webviewHandshakeSeen,
      webviewVisible: this.panel.visible,
      targetFile: this.targetFile?.fsPath,
    };
  }

  private ensureScenarioChannel(): ScenarioChannel {
    if (!this.testMode) {
      throw new Error("scenario channel unavailable: the extension is not running under ExtensionMode.Test");
    }
    if (!this.scenarioChannel) {
      this.scenarioChannel = new ScenarioChannel(this.panel.webview);
    }
    return this.scenarioChannel;
  }

  public dispose() {
    if (this._disposed) {
      return;
    }
    this.trace("dispose requested");
    try {
      this.panel.dispose();
    } catch (error) {
      Logger.error("Error disposing panel", error as Error);
      this.disposeInternal(true);
    }
  }

  public disposeForHostShutdown(): void {
    if (this._disposed) {
      return;
    }
    this.trace("disposeForHostShutdown requested (synchronous, unsaved prompt skipped)");
    this.disposeFlowStarted = true;
    this.disposeInternal(true);
  }

  private async handlePanelDisposed(): Promise<void> {
    if (this.disposeFlowStarted) {
      return;
    }
    this.disposeFlowStarted = true;

    if (MenuconfigPanel.currentPanel === this) {
      MenuconfigPanel.currentPanel = undefined;
    }
    this.trace("onDidDispose fired");

    try {
      await runUnsavedCloseFlow({
        hasUnsavedChanges: this.kconfigServer?.hasUnsavedChanges() ?? false,
        saveConfig: async () => {
          if (!this.kconfigServer) {
            throw new Error("KconfigServer is gone");
          }
          await this.kconfigServer.saveConfig();
        },
        showWarningMessage: async (message, options, ...items) =>
          vscode.window.showWarningMessage(message, options, ...items),
        showErrorMessage: (message) => {
          vscode.window.showErrorMessage(message);
        },
        setStatusBarMessage: (message, hideAfterTimeout) => {
          if (typeof hideAfterTimeout === "number") {
            vscode.window.setStatusBarMessage(message, hideAfterTimeout);
            return;
          }
          vscode.window.setStatusBarMessage(message);
        },
        text: {
          unsavedMessage: t("close.unsavedMessage"),
          saveButton: t("close.saveButton"),
          noSaveButton: t("close.noSaveButton"),
          saveSuccess: t("close.saveSuccess"),
          saveFailed: t("close.saveFailed"),
          retryMessage: t("close.retryMessage"),
          retryButton: t("close.retryButton"),
        },
      });
    } finally {
      this.disposeInternal(false);
    }
  }

  private disposeInternal(disposePanel: boolean): void {
    if (this._disposed) {
      return;
    }

    this.trace(`disposeInternal disposePanel=${disposePanel}`);
    this._disposed = true;
    this.initializationToken += 1;
    this.initialPayloadTransferToken += 1;

    if (MenuconfigPanel.currentPanel === this) {
      MenuconfigPanel.currentPanel = undefined;
    }

    if (this.kconfigServer) {
      this.kconfigServer.dispose();
      this.kconfigServer = null;
    }

    this.scenarioChannel?.abort("panel disposed");
    this.scenarioChannel = null;

    if (disposePanel) {
      try {
        this.panel.dispose();
      } catch (error) {
        Logger.error('Error disposing panel', error as Error);
      }
    }

    while (this.disposables.length) {
      const disposable = this.disposables.pop();
      if (disposable) {
        try {
          disposable.dispose();
        } catch (error) {
          Logger.error('Error disposing disposable', error as Error);
        }
      }
    }
  }
  private async initializeKconfigServer(): Promise<void> {
    const initToken = ++this.initializationToken;
    const initStartedAt = Date.now();
    try {
      this.trace("initializeKconfigServer start");
      let kconfigFile: string | undefined;

      let sdkEnv: SdkEnvironment | undefined;

      let sdkResult = resolveSdkEnvironment(this.curWorkspaceFolder.fsPath, {
        entryFile: this.targetFile?.fsPath,
        espIdfPaths: getConfiguredEspIdfPaths(this.curWorkspaceFolder),
        zephyrBasePaths: getConfiguredZephyrBasePaths(this.curWorkspaceFolder),
      });
      if (!sdkResult.ok && sdkResult.kind === "esp-idf") {
        const picked = await this.promptSelectEspIdfRoot(sdkResult.reason, sdkResult.remedy);
        if (picked) {
          sdkResult = resolveSdkEnvironment(this.curWorkspaceFolder.fsPath, {
            entryFile: this.targetFile?.fsPath,
            espIdfPaths: [picked],
          });
        }
      } else if (!sdkResult.ok && sdkResult.kind === "zephyr") {
        const picked = await this.promptSelectZephyrRoot(sdkResult.reason, sdkResult.remedy);
        if (picked) {
          sdkResult = resolveSdkEnvironment(this.curWorkspaceFolder.fsPath, {
            entryFile: this.targetFile?.fsPath,
            zephyrBasePaths: [picked],
          });
        }
      }
      if (sdkResult.ok) {
        sdkEnv = sdkResult.env;
        kconfigFile = sdkResult.env.mainKconfigFile;
        this.trace(
          `initializeKconfigServer sdk=${sdkEnv.kind} main=${kconfigFile} config=${sdkEnv.configFile} `
          + `entry=${this.targetFile?.fsPath ?? "(none)"}`
        );
      } else {

        if (this.targetFile && isKconfigDocument(this.targetFile.fsPath) && fs.existsSync(this.targetFile.fsPath)) {
          kconfigFile = this.targetFile.fsPath;
        } else {

          const kconfigPath = path.join(this.curWorkspaceFolder.fsPath, "Kconfig");
          const kconfigAltPath = path.join(this.curWorkspaceFolder.fsPath, "kconfig");

          if (require("fs").existsSync(kconfigPath)) {
            kconfigFile = kconfigPath;
          } else if (require("fs").existsSync(kconfigAltPath)) {
            kconfigFile = kconfigAltPath;
          }
        }

        if (
          kconfigFile &&
          sdkResult.kind === "generic" &&
          isRtThreadProjectMissingSdkRoot(this.curWorkspaceFolder.fsPath, kconfigFile)
        ) {
          const rtEnv = ensureRtThreadEnvironment(this.curWorkspaceFolder);
          if (!rtEnv.root) {
            await this.promptSelectRtThreadRoot();
          }
        }
      }

      if (kconfigFile && require("fs").existsSync(kconfigFile)) {
        this.trace(`initializeKconfigServer init target=${kconfigFile}`);
        const server = await KconfigServer.init({
          workspaceFolder: this.curWorkspaceFolder,
          kconfigFile: kconfigFile,
          sdkEnv,
        });
        if (this._disposed || initToken !== this.initializationToken) {
          this.trace(`initializeKconfigServer stale result dropped token=${initToken}`);
          server.dispose();
          return;
        }
        this.kconfigServer = server;

        this.kconfigServerInitDurationMs = Date.now() - initStartedAt;
        this.kconfigServerStartupMetrics = server.getStartupMetrics();
        this.trace("initializeKconfigServer init done");
        this.trace(() => `serverInit breakdown serverInitMs=${this.kconfigServerInitDurationMs} ${JSON.stringify(this.kconfigServerStartupMetrics)}`);

        this.kconfigServer.on("configReset", (menus: Menu[]) => {
          this.safelySendMenuData("load_initial_values", menus);
        });

        this.kconfigServer.on("changesDiscarded", (menus: Menu[]) => {

          for (let i = 0; i < Math.min(menus.length, 5); i++) {
            const menu = menus[i];
            if (menu.name) { /* intentionally empty */

            }
          }

          this.safelySendMenuData("load_initial_values", menus);

        });

        this.kconfigServer.on("visibilityChanged", (changes: Array<{
          id: string;
          isVisible?: boolean;
          isContainerVisible?: boolean;
          isReadonly?: boolean;
          readonlyReason?: string | null;
          selectedBy?: string[] | null;
          autoSelectedValue?: boolean | 'y' | 'm' | null;
          autoImpliedValue?: 'y' | 'm' | boolean | null;
          allowedTristateValues?: Array<'n' | 'm' | 'y'> | null;

          range?: RangeBound[] | null;
          value?: any;
        }>) => {
          if (!changes || changes.length === 0) {
            return;
          }
          this.sendVisibilityDelta(changes);
        });

        this.kconfigServerReady = true;

        this.pendingInitFailure = null;
        this.trace(`kconfigServer ready pendingInit=${this.pendingInitValuesRequest}`);
        if (this.pendingInitValuesRequest) {
          this.pendingInitValuesRequest = false;
          this.sendInitialValues();
        }
      } else {

        this.notifyInitFailed("kconfig_not_found", this.curWorkspaceFolder.fsPath, initToken);
      }
    } catch (error) {
      this.kconfigServerInitDurationMs = Date.now() - initStartedAt;
      const reason = error instanceof Error ? error.message : String(error);
      this.trace(`initializeKconfigServer failed: ${reason}`);
      Logger.error("Failed to initialize KconfigServer", error as Error);

      this.notifyInitFailed("parse_error", reason, initToken);
    }
  }

  private notifyInitFailed(reason: string, detail: string, initToken: number): void {
    if (this.isDisposed() || initToken !== this.initializationToken) {
      this.trace(`notifyInitFailed skipped disposed=${this.isDisposed()} staleToken=${initToken !== this.initializationToken} reason=${reason}`);
      return;
    }
    this.trace(`notifyInitFailed reason=${reason}`);

    this.pendingInitFailure = { reason, detail };
    try {
      void this.panel.webview.postMessage({
        command: "init_failed",
        reason,
        detail,
      });
    } catch (error) {
      Logger.error("Failed to send init_failed to webview", error as Error);
    }
    const text = reason === "kconfig_not_found"
      ? t("init.failed.notFound")
      : `${t("init.failed.parse")}: ${detail}`;
    vscode.window.showErrorMessage(text);
  }

  private sendInitialValues(): void {

    if (this.isDisposed() || !this.kconfigServer) {
      this.trace("sendInitialValues skipped no server");
      return;
    }
    const now = Date.now();
    if (now - this.lastInitialValuesSentAt < 250) {
      this.trace("sendInitialValues throttled");
      return;
    }
    this.lastInitialValuesSentAt = now;
    this.trace("sendInitialValues dispatch");
    const getMenusStartedAt = Date.now();
    const loadedMenus = this.kconfigServer.getMenus();
    const getMenusDurationMs = Date.now() - getMenusStartedAt;

    const debugConfigSection = vscode.workspace.getConfiguration('kconfig.debug');
    const debugConfig = {
      startup: debugConfigSection.get('startup', false),
      startupSlowThresholdMs: debugConfigSection.get('startupSlowThresholdMs', MenuconfigPanel.startupSlowThresholdMs)
    };

    this.safelySendMenuData("load_initial_values", loadedMenus, {
      debugConfig,
      startupMetrics: {
        sessionId: ++this.initialTransferSessionSeq,
        panelAgeMs: Date.now() - this.panelCreatedAt,
        serverInitMs: this.kconfigServerInitDurationMs,
        getMenusMs: getMenusDurationMs,
        collapseStateMs: 0,
        server: this.kconfigServerStartupMetrics ?? undefined,
      },
    });
  }

  private safelySendMenuData(command: string, menus: Menu[], additionalData: any = {}) {

    if (this.isDisposed()) {
      this.trace(`safelySendMenuData skipped disposed command=${command}`);
      return;
    }
    this.trace(`safelySendMenuData command=${command} menus=${menus?.length || 0}`);

    if (menus.length > 0 && command === "load_initial_values") { /* intentionally empty */

    }
    try {
      if (command === "load_initial_values") {
        const planStartedAt = Date.now();
        const { skeletonMenus, chunks, priorityChunkCount } = planInitialMenuTransfer(
          menus,
          MenuconfigPanel.initialPayloadChunkSize,
          { readonlyArrays: true, defaultCollapseMenus: true }
        );
        const batchSize = MenuconfigPanel.initialPayloadTaskBatchSize;
        const chunkBatches = [
          ...groupChunkTasksForBatches(chunks.slice(0, priorityChunkCount), batchSize),
          ...groupChunkTasksForBatches(chunks.slice(priorityChunkCount), batchSize),
        ];
        const startupMetrics = (additionalData?.startupMetrics || {}) as Partial<InitialTransferStartupMeta>;
        const startupMeta: InitialTransferStartupMeta = {
          sessionId: typeof startupMetrics.sessionId === "number" ? startupMetrics.sessionId : ++this.initialTransferSessionSeq,
          panelAgeMs: typeof startupMetrics.panelAgeMs === "number" ? startupMetrics.panelAgeMs : Date.now() - this.panelCreatedAt,
          serverInitMs: typeof startupMetrics.serverInitMs === "number" ? startupMetrics.serverInitMs : this.kconfigServerInitDurationMs,
          getMenusMs: typeof startupMetrics.getMenusMs === "number" ? startupMetrics.getMenusMs : 0,
          collapseStateMs: typeof startupMetrics.collapseStateMs === "number" ? startupMetrics.collapseStateMs : 0,
          transferPlanMs: Date.now() - planStartedAt,
          totalChunks: chunks.length,
          priorityChunkCount,
          totalTaskBatches: chunkBatches.length,
          server: startupMetrics.server ?? this.kconfigServerStartupMetrics ?? undefined,
        };
        this.trace(() => `startup meta ${JSON.stringify(startupMeta)}`);
        const restAdditionalData = { ...(additionalData || {}) } as Record<string, unknown>;
        delete restAdditionalData.startupMetrics;
        const transferToken = ++this.initialPayloadTransferToken;
        this.trace(`initial payload begin token=${transferToken} roots=${skeletonMenus.length} chunks=${chunks.length} taskBatches=${chunkBatches.length}`);

        this.panel.webview.postMessage({
          command: "load_initial_values_begin",
          menus: skeletonMenus,
          meta: {
            totalChunks: chunks.length,
            chunkSize: MenuconfigPanel.initialPayloadChunkSize,
            totalTaskBatches: chunkBatches.length,
            taskBatchSize: MenuconfigPanel.initialPayloadTaskBatchSize,
            startup: startupMeta,
          },
          ...restAdditionalData
        });

        this.streamInitialPayloadChunks({
          chunkBatches,
          transferToken,
          priorityChunkCount,
          totalChunks: chunks.length,
          sessionId: startupMeta.sessionId,
          startedAt: Date.now(),
          serializeMs: 0,
          compressMs: 0,
        });
        return;
      }

      const messageData = {
        command,
        menus,
        ...additionalData
      };

      this.panel.webview.postMessage(messageData);
    } catch (error) {
      Logger.error(`Failed to send ${command} data to webview`, error as Error);
      vscode.window.showErrorMessage(
        `${t('panel.updateDisplayFailed')} ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  private tryPostWebviewMessage(message: Record<string, unknown>, context: string): boolean {
    if (this.isDisposed()) {
      this.trace(`${context} skipped disposed`);
      return false;
    }
    try {
      void this.panel.webview.postMessage(message);
      return true;
    } catch (error) {
      Logger.error(`Failed to send ${context} to webview`, error as Error);
      return false;
    }
  }

  private isInitialTransferCancelled(transferToken: number): boolean {
    return !this.panel || this.isDisposed() || transferToken !== this.initialPayloadTransferToken;
  }

  private serializeInitialBatch(
    transfer: InitialTransferProgress,
    batchIndex: number,
    sentChunkCount: number
  ): PreparedInitialBatch["chunkPayload"] {
    const currentBatch = transfer.chunkBatches[batchIndex];
    const serializeStartedAt = Date.now();
    const chunkPayload = currentBatch.map((chunk, localIndex) => {
      const { parentId, children } = serializeInitialMenuChunk(chunk, {
        readonlyArrays: true,
        defaultCollapseMenus: true,
      });
      return {
        parentId,
        menus: children,
        chunkIndex: sentChunkCount + localIndex + 1,
        totalChunks: transfer.totalChunks,
      };
    });
    transfer.serializeMs += Date.now() - serializeStartedAt;
    return chunkPayload;
  }

  private buildInitialBatchMessage(
    transfer: InitialTransferProgress,
    batchIndex: number,
    batchLength: number,
    sentChunkCount: number,
    chunkPayload: PreparedInitialBatch["chunkPayload"],
    encoded: EncodedPayload
  ): Record<string, unknown> {
    const messageBase = {
      command: "load_initial_values_batch",
      sessionId: transfer.sessionId,
      batchIndex: batchIndex + 1,
      totalBatches: transfer.chunkBatches.length,
      flushEarly: transfer.priorityChunkCount > 0
        && (batchIndex === 0 || sentChunkCount + batchLength === transfer.priorityChunkCount),
    };
    if (encoded.encoding) {

      return {
        ...messageBase,
        payloadEncoding: encoded.encoding,
        payloadData: encoded.data,
      };
    }
    return { ...messageBase, chunks: chunkPayload };
  }

  private sendInitialPayloadEnd(transfer: InitialTransferProgress): void {
    this.trace(`initial payload end token=${transfer.transferToken} chunks=${transfer.totalChunks}`);
    this.tryPostWebviewMessage({
      command: "load_initial_values_end",
      totalChunks: transfer.totalChunks,
      startup: {
        sessionId: transfer.sessionId,
        streamMs: Date.now() - transfer.startedAt,
        panelToEndMs: Date.now() - this.panelCreatedAt,
        serializeMs: transfer.serializeMs,
      },
    }, "load_initial_values_end");
  }

  private prepareInitialPayloadBatch(
    transfer: InitialTransferProgress,
    batchIndex: number,
    sentChunkCount: number
  ): PreparedInitialBatch {
    const chunkPayload = this.serializeInitialBatch(transfer, batchIndex, sentChunkCount);
    const compressStartedAt = Date.now();
    const encodedPromise = encodePayloadAsync(chunkPayload).then((encoded) => ({
      encoded,
      compressMs: Date.now() - compressStartedAt,
    }));

    return { chunkPayload, encodedPromise };
  }

  private streamInitialPayloadChunks(transfer: InitialTransferProgress): void {
    const { chunkBatches, transferToken } = transfer;
    if (this.isInitialTransferCancelled(transferToken)) {
      this.trace(`streamInitialPayloadChunks cancelled token=${transferToken} current=${this.initialPayloadTransferToken} disposed=${this.isDisposed()}`);
      return;
    }

    if (chunkBatches.length === 0) {
      this.sendInitialPayloadEnd(transfer);
      return;
    }

    const firstBatch = chunkBatches[0];
    const firstChunkPayload = this.serializeInitialBatch(transfer, 0, 0);
    const firstCompressStartedAt = Date.now();
    const firstEncoded = encodePayload(firstChunkPayload);
    transfer.compressMs += Date.now() - firstCompressStartedAt;

    const firstMessage = this.buildInitialBatchMessage(
      transfer,
      0,
      firstBatch.length,
      0,
      firstChunkPayload,
      firstEncoded
    );

    if (!this.tryPostWebviewMessage(firstMessage, "load_initial_values_batch")) {
      return;
    }

    const sentAfterFirst = firstBatch.length;
    if (chunkBatches.length === 1) {
      this.sendInitialPayloadEnd(transfer);
      return;
    }

    setTimeout(() => {
      void this.streamRemainingInitialPayloadChunks(transfer, 1, sentAfterFirst);
    }, 0);
  }

  private async streamRemainingInitialPayloadChunks(
    transfer: InitialTransferProgress,
    startBatchIndex: number,
    startSentChunkCount: number
  ): Promise<void> {
    const { chunkBatches, transferToken } = transfer;
    try {
      if (this.isInitialTransferCancelled(transferToken)) {
        this.trace(`streamInitialPayloadChunks cancelled token=${transferToken} current=${this.initialPayloadTransferToken} disposed=${this.isDisposed()}`);
        return;
      }

      let sentChunkCount = startSentChunkCount;
      let currentPrepared: PreparedInitialBatch | undefined =
        this.prepareInitialPayloadBatch(transfer, startBatchIndex, sentChunkCount);

      for (let batchIndex = startBatchIndex; batchIndex < chunkBatches.length; batchIndex++) {
        if (this.isInitialTransferCancelled(transferToken)) {
          this.trace(`streamInitialPayloadChunks cancelled token=${transferToken} current=${this.initialPayloadTransferToken} disposed=${this.isDisposed()}`);
          return;
        }

        const currentBatch = chunkBatches[batchIndex];
        const prepared = currentPrepared ?? this.prepareInitialPayloadBatch(transfer, batchIndex, sentChunkCount);

        const { encoded, compressMs } = await prepared.encodedPromise;
        if (this.isInitialTransferCancelled(transferToken)) {
          this.trace(`streamInitialPayloadChunks cancelled after compress token=${transferToken} current=${this.initialPayloadTransferToken} disposed=${this.isDisposed()}`);
          return;
        }
        transfer.compressMs += compressMs;

        const batchMessage = this.buildInitialBatchMessage(
          transfer,
          batchIndex,
          currentBatch.length,
          sentChunkCount,
          prepared.chunkPayload,
          encoded
        );

        if (!this.tryPostWebviewMessage(batchMessage, "load_initial_values_batch")) {
          return;
        }

        sentChunkCount += currentBatch.length;
        const nextBatchIndex = batchIndex + 1;
        if (nextBatchIndex < chunkBatches.length) {
          if (this.isInitialTransferCancelled(transferToken)) {
            this.trace(`streamInitialPayloadChunks cancelled before prefetch token=${transferToken} current=${this.initialPayloadTransferToken} disposed=${this.isDisposed()}`);
            return;
          }

          currentPrepared = this.prepareInitialPayloadBatch(transfer, nextBatchIndex, sentChunkCount);
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
          if (this.isInitialTransferCancelled(transferToken)) {
            this.trace(`streamInitialPayloadChunks cancelled after yield token=${transferToken} current=${this.initialPayloadTransferToken} disposed=${this.isDisposed()}`);
            return;
          }
        } else {
          currentPrepared = undefined;
        }
      }

      if (this.isInitialTransferCancelled(transferToken)) {
        this.trace(`streamInitialPayloadChunks cancelled before end token=${transferToken} current=${this.initialPayloadTransferToken} disposed=${this.isDisposed()}`);
        return;
      }

      this.sendInitialPayloadEnd(transfer);
    } catch (error) {
      Logger.error("Failed to stream initial payload chunks", error as Error);
    }
  }

  private trace(message: string | (() => string)): void {
    Logger.debug(() => `[PANEL:${this.panelId}] ${typeof message === "function" ? message() : message}`);
  }

  private sendVisibilityDelta(changes: Array<{
    id: string;
    isVisible?: boolean;
    isContainerVisible?: boolean;
    isReadonly?: boolean;
    readonlyReason?: string | null;
    selectedBy?: string[] | null;
    autoSelectedValue?: boolean | 'y' | 'm' | null;
    autoImpliedValue?: 'y' | 'm' | boolean | null;
    allowedTristateValues?: Array<'n' | 'm' | 'y'> | null;

    range?: RangeBound[] | null;
    value?: any;
  }>): void {

    if (this.isDisposed()) {
      this.trace("sendVisibilityDelta skipped disposed");
      return;
    }
    try {
      this.panel.webview.postMessage({
        command: "visibility_delta",
        changes
      });
    } catch (error) {
      Logger.error("Failed to send visibility delta", error as Error);
    }
  }

  private resolveUiTheme(): string {
    const configured = vscode.workspace
      .getConfiguration("kconfig")
      .get<string>("uiTheme", MenuconfigPanel.supportedThemes[0]);

    if (configured && MenuconfigPanel.supportedThemes.includes(configured as typeof MenuconfigPanel.supportedThemes[number])) {
      return configured;
    }
    return MenuconfigPanel.supportedThemes[0];
  }

  private mapColorThemeKind(kind: vscode.ColorThemeKind): WebviewColorTheme {
    switch (kind) {
      case vscode.ColorThemeKind.Light:
      case vscode.ColorThemeKind.HighContrastLight:
        return "light";
      case vscode.ColorThemeKind.Dark:
      case vscode.ColorThemeKind.HighContrast:
      default:
        return "dark";
    }
  }

  private registerColorThemeSync(): void {
    const disposable = vscode.window.onDidChangeActiveColorTheme((theme) => {
      const mapped = this.mapColorThemeKind(theme.kind);
      try {
        this.panel.webview.postMessage({
          command: "color_theme_changed",
          themeKind: mapped,
        });
      } catch (error) {
        Logger.error("Failed to notify webview about color theme change", error as Error);
      }
    });

    this.disposables.push(disposable);
  }

  private createMenuconfigHtml(scriptPath: vscode.Uri, themeKey: string, colorThemeKind: WebviewColorTheme) {
    const nonce = this.getNonce();
    const sanitizedTheme = themeKey.replace(/"/g, "&quot;");
    const sanitizedColorKind = colorThemeKind.replace(/"/g, "&quot;");

    const sanitizedLanguage = getCurrentLanguage().replace(/"/g, "&quot;");

    const panelState: MenuconfigPanelState = {
      workspaceFolder: this.curWorkspaceFolder.fsPath,
      targetFile: this.targetFile?.fsPath,
    };
    const serializedPanelState = JSON.stringify(panelState).replace(/</g, "\\u003c");

    const scenarioFlagScript = this.testMode
      ? `window.__KCONFIG_E2E_ENABLED = true;`
      : "";

    return `<!DOCTYPE html>
        <html lang="${sanitizedLanguage}">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">

            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${this.panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${this.panel.webview.cspSource} https: data:; connect-src ${this.panel.webview.cspSource};">
            <title>Kconfig Visual Editor</title>
            <style>
              body {
                margin: 0;
                padding: 0;
                width: 100%;
                height: 100vh;
                overflow: hidden;
              }
              #menuconfig {
                width: 100%;
                height: 100%;
              }
            </style>
            </head>
            <body>
              <div id="menuconfig">Loading...</div>
              <script nonce="${nonce}">window.__KCONFIG_THEME__ = "${sanitizedTheme}";window.__KCONFIG_VSCODE_COLOR_THEME__ = "${sanitizedColorKind}";window.__KCONFIG_LANG__ = "${sanitizedLanguage}";window.__KCONFIG_PANEL_STATE__ = ${serializedPanelState};${scenarioFlagScript}</script>
              <script nonce="${nonce}" src="${scriptPath}"></script>
            </body>
        </html>`;
  }

  private async promptSelectEspIdfRoot(reason: string, _remedy?: string): Promise<string | undefined> {
    return this.promptSelectSdkRoot({
      logLabel: `SDK esp-idf detected but IDF_PATH unresolved: ${reason}`,
      message: t("sdk.espIdf.notReadyMessage"),
      selectButton: t("sdk.espIdf.selectFolderButton"),
      openLabel: t("sdk.espIdf.selectFolderLabel"),
      validate: isEspIdfSdkRoot,
      invalidMessage: t("sdk.espIdf.invalidRoot"),
      settingKey: "espIdf.idfPath",
    });
  }

  private async promptSelectZephyrRoot(reason: string, _remedy?: string): Promise<string | undefined> {
    return this.promptSelectSdkRoot({
      logLabel: `SDK zephyr detected but ZEPHYR_BASE unresolved: ${reason}`,
      message: t("sdk.zephyr.notReadyMessage"),
      selectButton: t("sdk.zephyr.selectFolderButton"),
      openLabel: t("sdk.zephyr.selectFolderLabel"),
      validate: isZephyrSdkRoot,
      invalidMessage: t("sdk.zephyr.invalidRoot"),
      settingKey: "zephyr.zephyrBase",
    });
  }

  private async promptSelectRtThreadRoot(): Promise<string | undefined> {
    return this.promptSelectSdkRoot({
      logLabel: "RT-Thread separated project detected but RTT_ROOT/RTT_DIR unresolved",
      message: t("sdk.rtThread.notReady"),
      selectButton: t("sdk.rtThread.selectFolderButton"),
      openLabel: t("sdk.rtThread.selectFolderLabel"),
      validate: isRtThreadSdkRoot,
      invalidMessage: t("sdk.rtThread.invalidRoot"),
      settingKey: "rtThread.rttRoot",
    });
  }

  private async promptSelectSdkRoot(options: {
    logLabel: string;
    message: string;
    selectButton: string;
    openLabel: string;
    validate: (dirPath: string) => boolean;
    invalidMessage: string;
    settingKey: string;
  }): Promise<string | undefined> {
    Logger.info(() => `[PANEL] ${options.logLabel}`);
    const pickedAction = await vscode.window.showWarningMessage(options.message, options.selectButton);
    if (pickedAction !== options.selectButton) {
      return undefined;
    }

    const uris = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: options.openLabel,
    });
    const selected = uris?.[0]?.fsPath;
    if (!selected) {
      return undefined;
    }
    if (!options.validate(selected)) {
      vscode.window.showErrorMessage(`${options.invalidMessage}: ${selected}`);
      return undefined;
    }

    try {
      const conf = vscode.workspace.getConfiguration("kconfig", this.curWorkspaceFolder);
      await conf.update(options.settingKey, selected, vscode.ConfigurationTarget.Workspace);
    } catch {
      try {
        await vscode.workspace.getConfiguration("kconfig").update(
          options.settingKey,
          selected,
          vscode.ConfigurationTarget.Global
        );
      } catch { /* intentionally empty */

      }
    }
    return selected;
  }

  private getNonce(): string {
    const bytes = new Uint8Array(32);
    const webcrypto = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => void } }).crypto;
    if (webcrypto && typeof webcrypto.getRandomValues === "function") {
      webcrypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    }
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) {
      text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
  }
}
