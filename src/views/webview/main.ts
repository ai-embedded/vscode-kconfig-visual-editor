/*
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
import { createApp } from "vue";
import { createPinia } from "pinia";
import { useMenuconfigStore, persistWebviewState } from "./store";
import { enabled, handleE2ERequest, postToHost } from "./e2e/executor";
import { decodePayloadChunks } from "../../menuconfig/initialPayloadDecode";

export interface BackendServerPhaseMetrics {
  loadMenusMs?: number;
  parse?: {
    cacheLookupMs?: number;
    parseMs?: number;
    cacheSaveMs?: number;
    subPhases?: {
      buildNodeTreeMs: number;
      sourceResolveMs?: number;
      readWaitMs?: number;
      postProcessMs: number;
      unifyDefaultsMs: number;
    };
  };
  saveDefaultValuesMs?: number;
  rebuildMenuCachesTotalMs?: number;
  loadConfigValuesMs?: number;
  visibilityInitMs?: number;
  forceTopLevelVisibleMs?: number;
  totalMs?: number;
  verifyHitMs?: number;
  convergedCacheLookupMs?: number;
  convergedCacheHit?: boolean;
  convergedCacheSaveMs?: number;
  visibilitySubPhases?: {
    rebuildIndexesMs?: number;
    dependencyGraphMs?: number;
    dependencyGraphReused?: boolean;
    evaluationIndexesMs?: number;
    initialDefaultsMs?: number;
    convergeMs?: number;
    finalizeVisibilityMs?: number;
  };
}

interface BackendStartupBeginMetrics {
  sessionId?: number;
  panelAgeMs?: number;
  serverInitMs?: number;
  getMenusMs?: number;

  collapseStateMs?: number;
  serializeMs?: number;
  transferPlanMs?: number;
  priorityChunkCount?: number;
  totalChunks?: number;
  totalTaskBatches?: number;

  server?: BackendServerPhaseMetrics;
}

interface BackendStartupEndMetrics {
  sessionId?: number;
  streamMs?: number;
  panelToEndMs?: number;
  serializeMs?: number;
}

let store: ReturnType<typeof useMenuconfigStore>;
let initialRequestRetry: InitialRequestRetryController | undefined;
let initialChunkFlushTimer: ReturnType<typeof setTimeout> | undefined;
let webviewBootAt = 0;
let startupPresentationEpoch = 0;
let startupFramePending = false;
let startupFrameNeedsRefresh = false;
let pendingStartupSummary: (() => void) | undefined;
export interface StartupTimingState {
  sessionId: number;
  beginAt: number;
  firstChunkAt: number;
  lastChunkAt: number;
  firstPaintMs: number;
  firstInteractiveMs: number;
  visibleTreeReadyMs: number;
  priorityChunksReceived: Set<number>;
  chunkCount: number;
  appliedChunkCount: number;
  flushCount: number;
  flushTotalMs: number;
  flushMaxMs: number;
  backendBegin: BackendStartupBeginMetrics | undefined;
  profileAlways: boolean;

  slowThresholdMs: number;
}

export function createStartupTimingState(): StartupTimingState {
  return {
    sessionId: 0,
    beginAt: 0,
    firstChunkAt: 0,
    lastChunkAt: 0,
    firstPaintMs: -1,
    firstInteractiveMs: -1,
    visibleTreeReadyMs: -1,
    priorityChunksReceived: new Set(),
    chunkCount: 0,
    appliedChunkCount: 0,
    flushCount: 0,
    flushTotalMs: 0,
    flushMaxMs: 0,
    backendBegin: undefined,
    profileAlways: false,
    slowThresholdMs: 1500,
  };
}

const startupTimingState = createStartupTimingState();

let compressedBatchQueue: Promise<void> = Promise.resolve();

let compressedBatchPending = 0;

const pendingInitialChunks: Array<{
  parentId: string;
  menus: any[];
  chunkIndex?: number;
  totalChunks?: number;
}> = [];

export function beginStartupSession(
  state: StartupTimingState,
  meta?: BackendStartupBeginMetrics,
  debugConfig?: { startup?: boolean; startupSlowThresholdMs?: number },
  now: () => number = () => performance.now()
): void {
  state.sessionId = typeof meta?.sessionId === "number" ? meta.sessionId : Date.now();
  state.beginAt = now();
  state.firstChunkAt = 0;
  state.lastChunkAt = 0;
  state.firstPaintMs = -1;
  state.firstInteractiveMs = -1;
  state.visibleTreeReadyMs = -1;
  state.priorityChunksReceived.clear();
  state.chunkCount = 0;
  state.appliedChunkCount = 0;
  state.flushCount = 0;
  state.flushTotalMs = 0;
  state.flushMaxMs = 0;
  state.backendBegin = meta;
  state.profileAlways = !!debugConfig?.startup;
  state.slowThresholdMs =
    typeof debugConfig?.startupSlowThresholdMs === "number" && debugConfig.startupSlowThresholdMs > 0
      ? debugConfig.startupSlowThresholdMs
      : 1500;
}

export function markStartupChunkReceived(
  state: StartupTimingState,
  chunkDelta: number,
  now: () => number = () => performance.now()
): void {
  if (state.firstChunkAt <= 0) {
    state.firstChunkAt = now();
  }
  state.lastChunkAt = now();
  state.chunkCount += chunkDelta;
}

export interface StartupSummary {
  sessionId: number;
  bootToEndMs: number;
  beginToEndMs: number;
  beginToFirstChunkMs: number;
  beginToLastChunkMs: number;
  firstPaintMs: number;
  firstInteractiveMs: number;
  visibleTreeReadyMs: number;
  receivedChunks: number;
  appliedChunks: number;
  flushCount: number;
  flushTotalMs: number;
  flushMaxMs: number;

  trigger: "always" | "slow";

  slowThresholdMs: number;
  backend: {
    panelAgeMs: number | undefined;
    serverInitMs: number | undefined;
    getMenusMs: number | undefined;

    collapseStateMs: number | undefined;
    serializeMs: number | undefined;
    transferPlanMs: number | undefined;
    totalChunks: number | undefined;
    totalTaskBatches: number | undefined;
    streamMs: number | undefined;
    panelToEndMs: number | undefined;

    server: BackendServerPhaseMetrics | undefined;
  };
}

export function buildStartupSummary(
  state: StartupTimingState,
  webviewBootAtMs: number,
  backendEnd?: BackendStartupEndMetrics,
  now: () => number = () => performance.now()
): StartupSummary | null {
  if (state.beginAt <= 0) {
    return null;
  }

  const endAt = now();
  const bootToEndMs = Math.round(endAt - webviewBootAtMs);
  const beginToEndMs = Math.round(endAt - state.beginAt);

  if (!state.profileAlways && beginToEndMs <= state.slowThresholdMs) {
    return null;
  }
  const beginToFirstChunkMs = state.firstChunkAt > 0 ? Math.round(state.firstChunkAt - state.beginAt) : -1;
  const beginToLastChunkMs = state.lastChunkAt > 0 ? Math.round(state.lastChunkAt - state.beginAt) : -1;

  return {
    sessionId: state.sessionId,
    bootToEndMs,
    beginToEndMs,
    beginToFirstChunkMs,
    beginToLastChunkMs,
    firstPaintMs: state.firstPaintMs,
    firstInteractiveMs: state.firstInteractiveMs,
    visibleTreeReadyMs: state.visibleTreeReadyMs,
    receivedChunks: state.chunkCount,
    appliedChunks: state.appliedChunkCount,
    flushCount: state.flushCount,
    flushTotalMs: Math.round(state.flushTotalMs),
    flushMaxMs: Math.round(state.flushMaxMs),
    trigger: state.profileAlways ? "always" : "slow",
    slowThresholdMs: state.slowThresholdMs,
    backend: {
      panelAgeMs: state.backendBegin?.panelAgeMs,
      serverInitMs: state.backendBegin?.serverInitMs,
      getMenusMs: state.backendBegin?.getMenusMs,
      collapseStateMs: state.backendBegin?.collapseStateMs,
      serializeMs: backendEnd?.serializeMs ?? state.backendBegin?.serializeMs,
      transferPlanMs: state.backendBegin?.transferPlanMs,
      totalChunks: state.backendBegin?.totalChunks,
      totalTaskBatches: state.backendBegin?.totalTaskBatches,
      streamMs: backendEnd?.streamMs,
      panelToEndMs: backendEnd?.panelToEndMs,
      server: state.backendBegin?.server,
    },
  };
}

function observeStartupPresentation(): boolean {
  if (
    startupTimingState.beginAt <= 0 ||
    (startupTimingState.firstPaintMs >= 0 && startupTimingState.firstInteractiveMs >= 0
      && (startupTimingState.backendBegin?.priorityChunkCount === undefined || startupTimingState.visibleTreeReadyMs >= 0)) ||
    typeof document === "undefined" ||
    document.visibilityState === "hidden" ||
    typeof requestAnimationFrame !== "function"
  ) {
    return false;
  }
  if (startupFramePending) {
    startupFrameNeedsRefresh = true;
    return true;
  }

  const epoch = startupPresentationEpoch;
  startupFramePending = true;
  requestAnimationFrame(() => {
    if (epoch !== startupPresentationEpoch) {
      return;
    }
    startupFrameNeedsRefresh = false;

    const priorityReady = startupTimingState.priorityChunksReceived.size === startupTimingState.backendBegin?.priorityChunkCount;
    const { clientWidth, clientHeight } = document.documentElement;
    const isInViewport = (element: Element): boolean => {
      const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
      return width > 0 && height > 0 && right > 0 && bottom > 0 && left < clientWidth && top < clientHeight;
    };
    const rows = document.querySelectorAll('[data-testid="config-row"]:not([data-main-menu])');
    let hasVisibleRow = false;
    let hasInteractiveControl = false;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!isInViewport(row)) {
        continue;
      }
      hasVisibleRow = true;
      if (!hasInteractiveControl) {
        const controls = row.querySelectorAll(
          'button:enabled, input:enabled:not([readonly]), select:enabled:has(option:enabled), [role="checkbox"]:not([aria-disabled="true"])'
        );
        for (let j = 0; j < controls.length; j += 1) {
          if (isInViewport(controls[j])) {
            hasInteractiveControl = true;
            break;
          }
        }
      }
      if (hasVisibleRow && hasInteractiveControl) {
        break;
      }
    }

    requestAnimationFrame(() => {
      if (epoch !== startupPresentationEpoch) {
        return;
      }
      startupFramePending = false;
      const elapsedMs = Math.round(performance.now() - startupTimingState.beginAt);
      if (hasVisibleRow && startupTimingState.firstPaintMs < 0) {
        startupTimingState.firstPaintMs = elapsedMs;
      }
      if (priorityReady && hasVisibleRow && startupTimingState.visibleTreeReadyMs < 0) {
        startupTimingState.visibleTreeReadyMs = elapsedMs;
      }
      if (hasInteractiveControl && startupTimingState.firstInteractiveMs < 0) {
        startupTimingState.firstInteractiveMs = elapsedMs;
      }
      if (!startupFrameNeedsRefresh || !observeStartupPresentation()) {
        pendingStartupSummary?.();
      }
    });
  });
  return true;
}

function maybeLogStartupSummary(backendEnd?: BackendStartupEndMetrics): void {
  const endAt = performance.now();
  if (!startupTimingState.profileAlways && Math.round(endAt - startupTimingState.beginAt) <= startupTimingState.slowThresholdMs) {
    return;
  }

  const logSummary = () => {
    const summary = buildStartupSummary(startupTimingState, webviewBootAt, backendEnd, () => endAt);
    if (summary) {
      console.warn(`[KCONFIG_STARTUP] ${JSON.stringify(summary)}`);
    }
  };
  if (!observeStartupPresentation()) {
    logSummary();
    return;
  }

  const finishSummary = () => {
    clearTimeout(summaryTimer);
    pendingStartupSummary = undefined;
    logSummary();
  };

  const summaryTimer = setTimeout(finishSummary, 100);
  pendingStartupSummary = finishSummary;
}

interface InitialChunkFlushDeps {
  store: Pick<WebviewMessageDeps["store"], "appendInitialChunks">;
  pendingChunks: WebviewMessageDeps["pendingChunks"];
}

function flushPendingInitialChunks(deps: InitialChunkFlushDeps): void {
  if (initialChunkFlushTimer !== undefined) {
    clearTimeout(initialChunkFlushTimer);
    initialChunkFlushTimer = undefined;
  }

  if (deps.pendingChunks.length === 0) {
    return;
  }

  const chunks = deps.pendingChunks.splice(0, deps.pendingChunks.length);
  const flushStartedAt = performance.now();
  const priorityCount = startupTimingState.backendBegin?.priorityChunkCount ?? 0;
  if (deps.store.appendInitialChunks(chunks) && startupTimingState.priorityChunksReceived.size < priorityCount) {
    for (const chunk of chunks) {
      if (chunk.chunkIndex !== undefined && Number.isInteger(chunk.chunkIndex)
        && chunk.chunkIndex >= 1 && chunk.chunkIndex <= priorityCount) {
        startupTimingState.priorityChunksReceived.add(chunk.chunkIndex);
      }
    }
  }
  const flushDuration = performance.now() - flushStartedAt;

  startupTimingState.flushCount += 1;
  startupTimingState.appliedChunkCount += chunks.length;
  startupTimingState.flushTotalMs += flushDuration;
  startupTimingState.flushMaxMs = Math.max(startupTimingState.flushMaxMs, flushDuration);
  observeStartupPresentation();
}

function clearPendingInitialChunks(deps: InitialChunkFlushDeps): void {
  deps.pendingChunks.length = 0;
  if (initialChunkFlushTimer !== undefined) {
    clearTimeout(initialChunkFlushTimer);
    initialChunkFlushTimer = undefined;
  }
}

function scheduleInitialChunkFlush(deps: InitialChunkFlushDeps): void {
  if (initialChunkFlushTimer !== undefined) {
    return;
  }
  initialChunkFlushTimer = setTimeout(() => {
    initialChunkFlushTimer = undefined;
    flushPendingInitialChunks(deps);
  }, 50);
}

export interface WebviewMessageDeps {
  store: ReturnType<typeof useMenuconfigStore>;

  pendingChunks: Array<{
    parentId: string;
    menus: any[];
    chunkIndex?: number;
    totalChunks?: number;
  }>;
  onInitialPayloadReceived: () => void;

  onInitFailed?: () => void;
}

export interface InitialLoadFailureState {
  initialLoadFailed: boolean;
  initialLoadFailure: { reason: string; detail: string };
}

export function markInitialLoadFailed(
  store: InitialLoadFailureState,
  reason = "backend_no_response",
  detail = ""
): void {
  store.initialLoadFailed = true;
  store.initialLoadFailure = { reason, detail };
}

export function clearInitialLoadFailure(store: InitialLoadFailureState): void {
  store.initialLoadFailed = false;
  store.initialLoadFailure = { reason: "", detail: "" };
}

function applyInitialBatch(message: { chunks?: unknown; flushEarly?: boolean }, deps: WebviewMessageDeps): void {
  if (Array.isArray(message.chunks) && message.chunks.length > 0) {
    markStartupChunkReceived(startupTimingState, message.chunks.length);
    for (const chunk of message.chunks) {
      if (!chunk || typeof chunk.parentId !== "string" || !Array.isArray(chunk.menus)) {
        continue;
      }
      deps.pendingChunks.push({
        parentId: chunk.parentId,
        menus: chunk.menus,
        chunkIndex: chunk.chunkIndex,
        totalChunks: chunk.totalChunks,
      });
    }
    if (message.flushEarly === true || deps.pendingChunks.length >= 256) {
      flushPendingInitialChunks(deps);
    } else {
      scheduleInitialChunkFlush(deps);
    }
  }
}

export function handleWebviewMessage(message: any, deps: WebviewMessageDeps): void {
  if (!message) {
    return;
  }

  switch (message.command) {
    case "load_initial_values_begin":
      deps.onInitialPayloadReceived();
      clearPendingInitialChunks(deps);

      compressedBatchPending = 0;
      compressedBatchQueue = Promise.resolve();
      pendingStartupSummary?.();
      startupPresentationEpoch += 1;
      startupFramePending = false;
      startupFrameNeedsRefresh = false;
      beginStartupSession(startupTimingState, message.meta?.startup, message.debugConfig);
      if (message.menus) {
        deps.store.beginInitialLoad(message.menus, message.meta);
        observeStartupPresentation();
      }
      break;
    case "load_initial_values_batch":
      if (typeof message.sessionId === "number" && message.sessionId !== startupTimingState.sessionId) {
        break;
      }

      if (typeof message.payloadEncoding === "string" || compressedBatchPending > 0) {
        const epoch = startupPresentationEpoch;
        compressedBatchPending += 1;

        const decodePromise = typeof message.payloadEncoding === "string"
          ? decodePayloadChunks(message.payloadEncoding, message.payloadData).catch(() => null)
          : Promise.resolve(message.chunks);
        compressedBatchQueue = compressedBatchQueue.then(async () => {
          if (epoch !== startupPresentationEpoch) {
            return;
          }
          const chunks = await decodePromise;
          if (chunks && epoch === startupPresentationEpoch) {
            applyInitialBatch({ chunks, flushEarly: message.flushEarly }, deps);
          }
        }).catch(() => { /* intentionally empty */

        }).finally(() => {
          if (epoch === startupPresentationEpoch) {
            compressedBatchPending -= 1;
          }
        });
      } else {
        applyInitialBatch(message, deps);
      }
      break;
    case "load_initial_values_end": {
      if (typeof message.startup?.sessionId === "number" && message.startup.sessionId !== startupTimingState.sessionId) {
        break;
      }

      if (compressedBatchPending === 0) {
        flushPendingInitialChunks(deps);
        deps.store.finishInitialLoad();
        maybeLogStartupSummary(message.startup);
        break;
      }
      const endEpoch = startupPresentationEpoch;
      compressedBatchQueue = compressedBatchQueue.then(() => {
        if (endEpoch !== startupPresentationEpoch) {
          return;
        }
        flushPendingInitialChunks(deps);
        deps.store.finishInitialLoad();
        maybeLogStartupSummary(message.startup);
      }).catch(() => undefined);
      break;
    }

    case "visibility_delta":
      if (message.changes) {
        deps.store.applyVisibilityDelta(message.changes);
      }
      break;
    case "menu_detail":
      if (typeof message.id === "string") {
        deps.store.applyMenuDetail(message.id, message.detail);
      }
      break;
    case "color_theme_changed":
      if (message.themeKind) {
        deps.store.setColorThemeKind(message.themeKind);
      }
      break;
    case "init_failed":

      markInitialLoadFailed(
        deps.store,
        typeof message.reason === "string" && message.reason !== "" ? message.reason : "parse_error",
        typeof message.detail === "string" ? message.detail : ""
      );
      deps.onInitFailed?.();
      break;
    default:
      break;
  }
}

export interface InitialRequestRetryOptions {
  sendRequest: () => void;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxAttempts?: number;
  onGiveUp?: () => void;
  schedule?: (fn: () => void, delayMs: number) => () => void;
}

export interface InitialRequestRetryController {
  start: () => void;
  stop: () => void;
  markReceived: () => void;
}

export function createInitialRequestRetry(options: InitialRequestRetryOptions): InitialRequestRetryController {
  const baseDelayMs = options.baseDelayMs ?? 300;
  const maxDelayMs = options.maxDelayMs ?? 5000;
  const maxAttempts = options.maxAttempts ?? 20;
  const schedule = options.schedule ?? ((fn: () => void, delayMs: number) => {
    const timer = setTimeout(fn, delayMs);
    return () => clearTimeout(timer);
  });

  let received = false;
  let attempts = 0;
  let cancelPending: (() => void) | undefined;

  const scheduleNext = (): void => {
    if (received) {
      return;
    }
    if (attempts >= maxAttempts) {

      const delay = Math.min(baseDelayMs * 2 ** Math.max(attempts - 1, 0), maxDelayMs);
      cancelPending = schedule(() => {
        cancelPending = undefined;
        if (received) {
          return;
        }
        options.onGiveUp?.();
      }, delay);
      return;
    }
    const delay = Math.min(baseDelayMs * 2 ** Math.max(attempts - 1, 0), maxDelayMs);
    cancelPending = schedule(() => {
      cancelPending = undefined;
      if (received) {
        return;
      }
      attempts += 1;
      options.sendRequest();
      scheduleNext();
    }, delay);
  };

  return {
    start: () => {
      if (received || attempts > 0) {
        return;
      }
      attempts = 1;
      options.sendRequest();
      scheduleNext();
    },
    stop: () => {
      if (cancelPending) {
        cancelPending();
        cancelPending = undefined;
      }
    },
    markReceived: () => {
      received = true;
      if (cancelPending) {
        cancelPending();
        cancelPending = undefined;
      }
    },
  };
}

export function persistPanelState(
  readGlobal: () => unknown = () =>
    typeof window !== "undefined"
      ? (window as typeof window & { __KCONFIG_PANEL_STATE__?: unknown }).__KCONFIG_PANEL_STATE__
      : undefined,
  persist: (state: unknown) => boolean = persistWebviewState
): boolean {
  const injected = readGlobal();
  if (!injected || typeof injected !== "object") {
    return false;
  }
  const workspaceFolder = (injected as { workspaceFolder?: unknown }).workspaceFolder;
  if (typeof workspaceFolder !== "string" || workspaceFolder === "") {
    return false;
  }
  return persist(injected);
}

export function startWebview(): void {

  const { resolveTheme } = require("./themes") as typeof import("./themes");
  const requestedTheme = (window as typeof window & { __KCONFIG_THEME__?: string }).__KCONFIG_THEME__;
  const Menuconfig = resolveTheme(requestedTheme);

  const app = createApp(Menuconfig);
  const pinia = createPinia();
  app.use(pinia);
  app.mount("#menuconfig");

  store = useMenuconfigStore();
  webviewBootAt = performance.now();

  persistPanelState();

  window.addEventListener("error", (event) => {
    const messageText = String(event.message || "");
    if (messageText.includes("ResizeObserver loop completed with undelivered notifications.")) {
      return;
    }
    const location = `${event.filename || "unknown"}:${event.lineno || 0}:${event.colno || 0}`;
    const detail = `${event.message || "unknown error"} @ ${location}`;
    console.error("[WEBVIEW_FATAL]", detail, event.error);
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason instanceof Error
      ? `${event.reason.message}\n${event.reason.stack || ""}`
      : String(event.reason);
    console.error("[WEBVIEW_FATAL] unhandledrejection", reason);
  });

  initialRequestRetry = createInitialRequestRetry({
    sendRequest: () => store.requestInitValues(),
    onGiveUp: () => {

      console.error("[WEBVIEW_INIT] backend never answered requestInitValues; giving up");
      markInitialLoadFailed(store);
    },
  });

  if (enabled()) {
    console.error("[WEBVIEW-E2E] startWebview attached message listener");
  }
  window.addEventListener("message", (event: any) => {

    const data = event.data;
    if (data && typeof data === "object" && (data.type === "kconfigE2ERequest" || data.type === "kconfigE2EResult")) {
        console.error("[WEBVIEW-E2E] received", data.type, String(data.nonce).slice(0, 8));
      if (typeof data.nonce === "string" && data.nonce.length > 0) {
        void handleE2ERequest(data, postToHost);
      }
      return;
    }
    handleWebviewMessage(event.data, {
      store,
      pendingChunks: pendingInitialChunks,
      onInitialPayloadReceived: () => {
        initialRequestRetry?.markReceived();

        clearInitialLoadFailure(store);
      },
      onInitFailed: () => {

        initialRequestRetry?.markReceived();
      },
    });
  });

  initialRequestRetry.start();
}

if (typeof window !== "undefined") {
  startWebview();
}
