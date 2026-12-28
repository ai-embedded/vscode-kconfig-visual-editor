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

import { defineStore } from "pinia";
import { ref, Ref, computed, shallowRef, triggerRef } from "vue";
import { Menu } from "../../menuconfig/Menu";
import type { RangeBound } from "../../menuconfig/rangeBounds";
import { isMainMenuNode, isMenuOrMenuconfigNode } from "./themes/shared/collapseState";
import { isSearchActive } from "./themes/shared/searchKeyword";
import { t } from "./i18n";
import {
  buildUpdateValuePayload,
  collectCollapseStates,
  applyCollapseStates,
  appendToIndexMap,
  rebuildIndexMap,
  setCollapseInTree,
  createInitialChunkReceipt,
  findMissingInitialChunks,
  recordInitialChunkReceipt,
} from "./storeLogic";
import type { InitialChunkReceipt } from "./storeLogic";

type ColorThemeKindKey = "light" | "dark";

declare var acquireVsCodeApi: any;
let vscode: any;
try {

  vscode = acquireVsCodeApi();

} catch (error) {

  console.error("[STORE] Failed to acquire VSCode API:", error);
}

export function persistWebviewState(state: unknown): boolean {
  if (!state || !vscode || typeof vscode.setState !== "function") {
    return false;
  }
  try {
    vscode.setState(state);
    return true;
  } catch (error) {
    console.error("[STORE] setState failed", error);
    return false;
  }
}

export function postMessageSafely(message: any): void {
  if (!vscode || typeof vscode.postMessage !== "function") {
    console.error("[STORE] postMessage skipped: VSCode API unavailable", message?.command || message);
    return;
  }

  try {
    vscode.postMessage(message);
  } catch (error) {
    console.error("[STORE] postMessage failed", message?.command || message, error);
  }
}

export const useMenuconfigStore = defineStore("menuconfig", () => {
  const items = shallowRef<Menu[]>([]);
  const treeVersion = ref(0);
  const menuIndex = shallowRef(new Map<string, Menu>());
  const parentIndex = new Map<string, Menu>();
  const _selectedMenu = ref("");

  function bumpTreeVersion(): void {
    treeVersion.value += 1;
    triggerRef(items);
  }
  const searchString = ref("");
  const showDiscardConfirm = ref(false);
  const showResetConfirm = ref(false);
  const closeAllHelpTimestamp = ref(0); // 用于触发关闭所有帮助信息

  const helpOpenById = ref<Record<string, boolean>>({});

  const initialLoadFailed = ref(false);
  const initialLoadFailure = ref<{ reason: string; detail: string }>({ reason: "", detail: "" });
  const initialLoadPhase = ref<"idle" | "loading" | "done">("idle");

  const initialLoadInProgress = computed(() => initialLoadPhase.value === "loading");

  const initialLoadDone = computed(
    () => initialLoadPhase.value === "done" || initialLoadFailed.value,
  );

  const initialChunksIncomplete = ref(false);

  let initialChunkReceipt: InitialChunkReceipt = createInitialChunkReceipt();

  let pendingCollapseStates: Map<string, boolean> | null = null;
  const pendingInitialVisibilityDeltas = new Map<string, Parameters<typeof applyVisibilityDelta>[0]>();
  const menuDetailLoadedIds = ref(new Set<string>());
  const menuDetailPendingIds = ref(new Set<string>());

  const textDictionary: Ref<{
    save: string;
    discard: string;
    reset: string;
  }> = ref({
    save: t("toolbar.save"),
    discard: t("toolbar.discard"),
    reset: t("toolbar.reset"),
  });

  const initialColorThemeKind: ColorThemeKindKey =
    typeof window !== "undefined" &&
    (window as typeof window & { __KCONFIG_VSCODE_COLOR_THEME__?: string }).__KCONFIG_VSCODE_COLOR_THEME__ === "light"
      ? "light"
      : "dark";

  const colorThemeKind = ref<ColorThemeKindKey>(initialColorThemeKind);

  const selectedMenu = computed({
    get: () => _selectedMenu.value,
    set: (value: string) => {
      _selectedMenu.value = value;
    }
  });

  function sendNewValue(newValue: any) {
    const message = {
      command: "updateValue",
      updated_value: JSON.stringify(buildUpdateValuePayload(newValue)),
      timestamp: Date.now()
    };

    postMessageSafely(message);
  }

  function saveGuiConfig() {

    postMessageSafely({
      command: "saveChanges",
    });
  }

  function resetGuiConfig() {

    showDiscardConfirm.value = true;
  }

  function confirmDiscard() {

    showDiscardConfirm.value = false;
    postMessageSafely({
      command: "discardChanges",
    });
  }

  function cancelDiscard() {

    showDiscardConfirm.value = false;
  }

  function requestInitValues() {

    postMessageSafely({
      command: "requestInitValues",
    });
  }

  function requestMenuDetail(id: string) {
    if (!id) {
      return;
    }
    if (menuDetailLoadedIds.value.has(id) || menuDetailPendingIds.value.has(id)) {
      return;
    }
    const nextPending = new Set(menuDetailPendingIds.value);
    nextPending.add(id);
    menuDetailPendingIds.value = nextPending;
    postMessageSafely({
      command: "requestMenuDetail",
      id,
    });
  }

  function toggleMenuHelp(id: string) {
    if (!id) {
      return;
    }
    const next = { ...helpOpenById.value };
    next[id] = !next[id];
    helpOpenById.value = next;
    if (next[id]) {
      requestMenuDetail(id);
    }
  }

  function beginInitialLoad(newMenus: Menu[], _meta?: { totalChunks?: number }) {
    initialLoadPhase.value = "loading";
    pendingInitialVisibilityDeltas.clear();

    initialChunksIncomplete.value = false;
    initialChunkReceipt = createInitialChunkReceipt();

    pendingCollapseStates = new Map<string, boolean>();
    collectCollapseStates(items.value, pendingCollapseStates);

    replaceItems(newMenus, { preserveCollapse: true, collapseStates: pendingCollapseStates });
  }

  function appendInitialChunks(chunks: Array<{
    parentId: string;
    menus: Menu[];
    chunkIndex?: number;
    totalChunks?: number;
  }>) {
    if (!Array.isArray(chunks) || chunks.length === 0) {
      return false;
    }

    let attached = true;
    let mutated = false;

    const targetIndex = menuIndex.value;

    for (const chunk of chunks) {
      if (!chunk || !chunk.parentId || !Array.isArray(chunk.menus)) {
        attached = false;
        initialChunkReceipt.skippedInvalid += 1;
        continue;
      }

      recordInitialChunkReceipt(initialChunkReceipt, chunk.chunkIndex, chunk.totalChunks);

      if (chunk.menus.length === 0) {
        attached = false;
        continue;
      }

      const parent = targetIndex.get(chunk.parentId);
      if (!parent) {

        attached = false;
        initialChunkReceipt.droppedUnknownParent += 1;
        console.warn(
          `[STORE] initial chunk dropped (unknown parent): parentId="${chunk.parentId}" menus=${chunk.menus.length} droppedTotal=${initialChunkReceipt.droppedUnknownParent}`
        );
        continue;
      }

      if (pendingCollapseStates) {
        applyCollapseStates(chunk.menus, pendingCollapseStates);
      }
      if (!Array.isArray(parent.children)) {
        parent.children = [];
      }
      const startIndex = parent.children.length;
      parent.children.push(...chunk.menus);
      mutated = true;
      appendToIndexMap(
        targetIndex,
        parent.children,
        pendingInitialVisibilityDeltas.size > 0 ? replayInitialVisibilityDeltas : undefined,
        startIndex,
        parentIndex,
        parent
      );
    }
    if (mutated) {
      bumpTreeVersion();
    }
    return attached;
  }

  function replayInitialVisibilityDeltas(menu: Menu): void {
    const changes = pendingInitialVisibilityDeltas.get(menu.id);
    if (changes) {
      pendingInitialVisibilityDeltas.delete(menu.id);
      applyVisibilityDelta(changes);
    }
  }

  function finishInitialLoad() {
    initialLoadPhase.value = "done";
    pendingInitialVisibilityDeltas.clear();

    pendingCollapseStates = null;

    const missing = findMissingInitialChunks(initialChunkReceipt);
    if (missing.length > 0 || initialChunkReceipt.droppedUnknownParent > 0) {
      initialChunksIncomplete.value = true;
      console.error(
        `[STORE] initial chunks incomplete: missing=[${missing.join(",")}]` +
          ` totalChunks=${initialChunkReceipt.totalChunks ?? "?"}` +
          ` droppedUnknownParent=${initialChunkReceipt.droppedUnknownParent}` +
          ` skippedInvalid=${initialChunkReceipt.skippedInvalid}`
      );
    }
  }

  function setDefaultConfig() {

    showResetConfirm.value = true;
  }

  function confirmReset() {

    showResetConfirm.value = false;
    postMessageSafely({
      command: "setDefault",
    });
  }

  function cancelReset() {

    showResetConfirm.value = false;
  }

  function setMenuCollapseById(id: string, collapsed: boolean) {
    const indexed = menuIndex.value.get(id);
    if (indexed) {
      indexed.isCollapsed = collapsed;
      bumpTreeVersion();
      return;
    }
    if (setCollapseInTree(items.value, id, collapsed)) {
      bumpTreeVersion();
    }
  }

  function setMenuValueById(id: string, value: unknown): boolean {
    if (!id) {
      return false;
    }
    const target = menuIndex.value.get(id);
    if (!target) {
      return false;
    }
    target.value = value;
    bumpTreeVersion();
    return true;
  }

  function setAllMenusCollapsed(collapsed: boolean, menus?: Menu[]): boolean {
    const isRootCall = menus === undefined;
    const menusToProcess = menus || items.value;
    let changed = false;
    menusToProcess.forEach(item => {

      const isMainMenu = isMainMenuNode(item);

      if (isMenuOrMenuconfigNode(item) && !isMainMenu) {
        if (item.isCollapsed !== collapsed) {
          item.isCollapsed = collapsed;
          changed = true;
        }
      }
      if (item.children && item.children.length > 0) {
        if (setAllMenusCollapsed(collapsed, item.children)) {
          changed = true;
        }
      }
    });
    if (isRootCall && changed) {
      bumpTreeVersion();
    }
    return changed;
  }

  function isCollapseAllBlocked(): boolean {
    return isSearchActive(searchString.value);
  }

  function collapseAllMenus() {
    if (isCollapseAllBlocked()) {
      return;
    }
    setAllMenusCollapsed(true);
  }

  function expandAllMenus() {
    if (isCollapseAllBlocked()) {
      return;
    }
    setAllMenusCollapsed(false);
  }

  function replaceItems(
    newMenus: Menu[],
    options?: {
      preserveCollapse?: boolean;

      collapseStates?: Map<string, boolean>;
    }
  ) {
    if (!Array.isArray(newMenus)) {
      items.value = [];
      menuIndex.value = new Map();
      parentIndex.clear();
      menuDetailLoadedIds.value = new Set();
      menuDetailPendingIds.value = new Set();
      initialLoadPhase.value = "done";
      bumpTreeVersion();
      return;
    }

    const preserveCollapse = options?.preserveCollapse ?? true;

    if (preserveCollapse) {
      let collapseMap = options?.collapseStates;
      if (!collapseMap && items.value && items.value.length > 0) {
        collapseMap = new Map<string, boolean>();
        collectCollapseStates(items.value, collapseMap);
      }

      if (collapseMap) {
        applyCollapseStates(newMenus, collapseMap);
      }
    }

    items.value = newMenus;
    rebuildIndex(items.value);
    menuDetailLoadedIds.value = new Set();
    menuDetailPendingIds.value = new Set();
    bumpTreeVersion();
  }

  function rebuildIndex(menus: Menu[]): void {
    menuIndex.value = rebuildIndexMap(menus, parentIndex);
  }

  function getMenuById(id: string): Menu | undefined {
    return menuIndex.value.get(id);
  }

  function getParentMenu(id: string): Menu | undefined {
    if (!id) {
      return undefined;
    }
    return parentIndex.get(id);
  }

  function getMenuPathIds(targetId: string): string[] | null {
    if (!targetId || !menuIndex.value.has(targetId)) {
      return null;
    }
    const path: string[] = [];
    const visited = new Set<string>();
    let currentId: string | undefined = targetId;
    while (currentId) {
      if (visited.has(currentId)) {
        break;
      }
      visited.add(currentId);
      path.push(currentId);
      const parent = parentIndex.get(currentId);
      currentId = parent?.id;
    }
    path.reverse();
    return path;
  }

  function applyVisibilityDelta(changes: Array<{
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
    if (!changes || changes.length === 0) {
      return;
    }

    let mutated = false;
    changes.forEach(change => {
      if (!change || !change.id) {
        return;
      }
      const target = getMenuById(change.id);
      if (!target) {
        if (initialLoadInProgress.value) {
          const pending = pendingInitialVisibilityDeltas.get(change.id);
          if (pending) {
            pending.push(change);
          } else {
            pendingInitialVisibilityDeltas.set(change.id, [change]);
          }
        }
        return;
      }

      mutated = true;
      if (typeof change.isVisible === 'boolean') {
        target.isVisible = change.isVisible;
      }
      if (typeof change.isContainerVisible === 'boolean') {
        (target as any).isContainerVisible = change.isContainerVisible;
      }
      if (typeof change.isReadonly === 'boolean') {
        target.isReadonly = change.isReadonly;
      }
      if (change.readonlyReason !== undefined) {
        target.readonlyReason = change.readonlyReason ?? undefined;
      }
      if (change.selectedBy !== undefined) {
        target.selectedBy = Array.isArray(change.selectedBy) ? [...change.selectedBy] : [];
      }
      if (change.autoSelectedValue !== undefined) {
        target.autoSelectedValue = change.autoSelectedValue ?? undefined;
      }
      if (change.autoImpliedValue !== undefined) {
        target.autoImpliedValue = change.autoImpliedValue ?? undefined;
      }

      if (change.allowedTristateValues !== undefined) {
        if (Array.isArray(change.allowedTristateValues)) {
          target.allowedTristateValues = [...change.allowedTristateValues];
        } else {
          delete target.allowedTristateValues;
        }
      }

      if (change.range !== undefined) {
        if (Array.isArray(change.range) && change.range.length > 0) {
          target.range = [...change.range];
        } else {
          (target as { range?: RangeBound[] }).range = undefined;
        }
      }
      if (change.value !== undefined) {
        target.value = change.value;
      }
    });
    if (mutated) {
      bumpTreeVersion();
    }
  }

  function applyMenuDetail(id: string, detail: Partial<Menu> | null | undefined) {
    if (!id) {
      return;
    }

    if (menuDetailPendingIds.value.has(id)) {
      const nextPending = new Set(menuDetailPendingIds.value);
      nextPending.delete(id);
      menuDetailPendingIds.value = nextPending;
    }

    if (!detail) {
      return;
    }

    const target = getMenuById(id);
    if (!target) {
      return;
    }

    Object.assign(target, detail);
    const nextLoaded = new Set(menuDetailLoadedIds.value);
    nextLoaded.add(id);
    menuDetailLoadedIds.value = nextLoaded;
    bumpTreeVersion();
  }

  function closeAllHelp() {

    closeAllHelpTimestamp.value = Date.now();

    helpOpenById.value = {};
  }

  function setColorThemeKind(kind: string) {
    colorThemeKind.value = kind === "light" ? "light" : "dark";
  }

  return {
    items,
    treeVersion,
    searchString,
    selectedMenu,
    textDictionary,
    showDiscardConfirm,
    showResetConfirm,
    closeAllHelpTimestamp,
    colorThemeKind,
    initialLoadInProgress,
    initialLoadDone,
    initialLoadFailed,
    initialLoadFailure,
    initialChunksIncomplete,
    sendNewValue,
    setDefaultConfig,
    saveGuiConfig,
    resetGuiConfig,
    confirmDiscard,
    cancelDiscard,
    confirmReset,
    cancelReset,
    requestInitValues,
    beginInitialLoad,
    appendInitialChunks,
    finishInitialLoad,
    requestMenuDetail,
    toggleMenuHelp,
    helpOpenById,
    collapseAllMenus,
    expandAllMenus,
    closeAllHelp,
    replaceItems,
    setMenuCollapseById,
    setMenuValueById,
    setColorThemeKind,
    applyVisibilityDelta,
    applyMenuDetail,
    getParentMenu,
    getMenuPathIds,
  };
});
