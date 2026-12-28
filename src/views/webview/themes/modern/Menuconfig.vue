<!--
 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License.
-->

<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from "vue";
import { storeToRefs } from "pinia";
import { useMenuconfigStore } from "../../store";
import { Menu } from "../../../../menuconfig/Menu";
import TableRow from "./components/TableRow.vue";
import ConfirmDialog from "../shared/ConfirmDialog.vue";
import { t, describeInitFailure } from "../../i18n";
import type { DisplayRow } from "./types";
import { isSearchActive } from "../shared/searchKeyword";
import { IconChevronDown, IconChevronUp, IconEyeClosed } from "@iconify-prerendered/vue-codicon";
import {
  buildDisplayRowsDirectly,
  isMainMenu,
} from "./menuconfigLogic";

const store = useMenuconfigStore();
const { textDictionary, colorThemeKind } = storeToRefs(store);

const treeVersion = computed(() => (store as { treeVersion?: number }).treeVersion ?? 0);

const failureText = computed(() =>
  describeInitFailure(store.initialLoadFailure.reason, store.initialLoadFailure.detail)
);

const searchKeyword = computed({
  get: () => store.searchString,
  set: (value: string) => {
    store.searchString = value;
  }
});

const searchActive = computed(() => isSearchActive(searchKeyword.value));

const displayRows = computed<DisplayRow[]>(() => {
  void treeVersion.value;
  return buildDisplayRowsDirectly(store.items, searchKeyword.value);
});

const VIRTUAL_SCROLL_THRESHOLD = 200;
const ESTIMATED_ROW_HEIGHT = 40;
const VIRTUAL_OVERSCAN = 25;

const tableBodyRef = ref<HTMLElement | null>(null);
const scrollTop = ref(0);
const viewportHeight = ref(0);
let scrollRafId: number | null = null;

function syncViewportHeight() {
  viewportHeight.value = tableBodyRef.value?.clientHeight ?? 0;
}

function onTableBodyScroll() {
  const el = tableBodyRef.value;
  if (!el) {
    return;
  }
  if (typeof requestAnimationFrame !== "function") {
    scrollTop.value = el.scrollTop;
    return;
  }
  if (scrollRafId !== null) {
    return;
  }
  scrollRafId = requestAnimationFrame(() => {
    scrollRafId = null;
    if (tableBodyRef.value) {
      scrollTop.value = tableBodyRef.value.scrollTop;
    }
  });
}

watch(
  searchKeyword,
  (keyword) => {
    if (isSearchActive(keyword)) {
      if (tableBodyRef.value) {
        tableBodyRef.value.scrollTop = 0;
      }
      scrollTop.value = 0;
    }
  },
  { flush: "post" }
);

watch(
  () => displayRows.value.length,
  (nextLength) => {
    const el = tableBodyRef.value;
    const domScrollTop = el?.scrollTop ?? 0;
    const maxScrollTop = Math.max(0, nextLength * ESTIMATED_ROW_HEIGHT - viewportHeight.value);
    const clampedTop = Math.min(domScrollTop, maxScrollTop);
    if (el && el.scrollTop !== clampedTop) {
      el.scrollTop = clampedTop;
    }
    scrollTop.value = clampedTop;
  },
  { flush: "post" }
);

watch(
  tableBodyRef,
  (el, _prev, onCleanup) => {
    if (!el) {
      viewportHeight.value = 0;
      return;
    }
    syncViewportHeight();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(() => {
        syncViewportHeight();
      });
      observer.observe(el);
      onCleanup(() => observer.disconnect());
    } else if (typeof window !== "undefined") {
      window.addEventListener("resize", syncViewportHeight);
      onCleanup(() => window.removeEventListener("resize", syncViewportHeight));
    }
  },
  { flush: "post" }
);

onBeforeUnmount(() => {
  if (scrollRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(scrollRafId);
    scrollRafId = null;
  }
});

const isVirtualized = computed(
  () => displayRows.value.length > VIRTUAL_SCROLL_THRESHOLD && viewportHeight.value > 0
);

const virtualRange = computed(() => {
  const total = displayRows.value.length;
  if (!isVirtualized.value) {
    return { start: 0, end: total, topSpacer: 0, bottomSpacer: 0 };
  }
  const visibleCount = Math.ceil(viewportHeight.value / ESTIMATED_ROW_HEIGHT);
  const rawStart = Math.floor(scrollTop.value / ESTIMATED_ROW_HEIGHT) - VIRTUAL_OVERSCAN;
  const maxStart = Math.max(0, total - visibleCount);
  const start = Math.max(0, Math.min(rawStart, maxStart));
  const end = Math.min(total, start + visibleCount + VIRTUAL_OVERSCAN * 2);
  return {
    start,
    end,
    topSpacer: start * ESTIMATED_ROW_HEIGHT,
    bottomSpacer: Math.max(0, total - end) * ESTIMATED_ROW_HEIGHT,
  };
});

const visibleRows = computed<DisplayRow[]>(() => {
  const rows = displayRows.value;
  if (!isVirtualized.value) {
    return rows;
  }
  const { start, end } = virtualRange.value;
  return rows.slice(start, end);
});

const mainTitle = computed(() => {
  void treeVersion.value;
  return deriveTitle(store.items);
});

const themeClass = computed(() => (colorThemeKind.value === "light" ? "theme-light" : "theme-dark"));

function deriveTitle(items: Menu[]): string {
  for (const item of items) {
    if (isMainMenu(item)) {
      return item.title || item.name || "Kconfig Configuration";
    }
    if (item.children && item.children.length > 0) {
      const nested = deriveTitle(item.children);
      if (nested) {
        return nested;
      }
    }
  }
  return items[0]?.title || "Kconfig Configuration";
}

function handleCollapseUpdate(id: string, value: boolean) {
  store.setMenuCollapseById(id, value);
}
</script>

<template>
  <div class="modern-app" :class="themeClass">

    <div
      v-if="store.initialLoadDone"
      data-testid="kconfig-ready"
      style="display: none"
    ></div>

    <div
      v-if="store.initialChunksIncomplete && !store.initialLoadFailed"
      class="chunks-warning"
      data-testid="initial-chunks-warning"
      role="status"
    >
      {{ t('init.chunksIncomplete') }}
    </div>
    <header class="modern-header">
      <div class="header-left">
        <h1 class="header-title">{{ mainTitle }}</h1>
      </div>
      <div class="header-center">
        <div class="search-group">
          <input
            v-model="searchKeyword"
            type="text"
            class="search-input"
            placeholder="Search configuration..."
          />
          <div class="toolbar-divider" />
          <div class="toolbar-group">

            <button
              class="toolbar-button"
              type="button"
              @click="store.expandAllMenus"
              :disabled="searchActive"
              :title="t('toolbar.expandAll')"
            >
              <IconChevronDown />
            </button>
            <button
              class="toolbar-button"
              type="button"
              @click="store.collapseAllMenus"
              :disabled="searchActive"
              :title="t('toolbar.collapseAll')"
            >
              <IconChevronUp />
            </button>
            <button
              class="toolbar-button"
              type="button"
              @click="store.closeAllHelp"
              :title="t('toolbar.closeAllHelp')"
            >
              <IconEyeClosed />
            </button>
          </div>
        </div>
      </div>
      <div class="header-right">
        <button class="header-btn primary" type="button" @click="store.saveGuiConfig">
          <span class="btn-icon">💾</span>
          <span>{{ textDictionary.save }}</span>
        </button>
        <button class="header-btn" type="button" @click="store.resetGuiConfig">
          <span class="btn-icon">🗑️</span>
          <span>{{ textDictionary.discard }}</span>
        </button>
        <button class="header-btn" type="button" @click="store.setDefaultConfig">
          <span class="btn-icon">⟲</span>
          <span>{{ textDictionary.reset }}</span>
        </button>
      </div>
    </header>

    <div v-if="!store.initialLoadFailed" class="table-wrapper">
      <div class="table-header">
        <div class="table-header-cell property-col">Property</div>
        <div class="table-header-cell value-col">Value</div>
      </div>
      <div ref="tableBodyRef" class="table-body" @scroll="onTableBodyScroll">
        <div
          v-if="virtualRange.topSpacer > 0"
          class="virtual-spacer"
          :style="{ height: `${virtualRange.topSpacer}px` }"
          aria-hidden="true"
        />
        <TableRow
          v-for="row in visibleRows"
          :key="row.id"
          :row="row"
          :collapsed="row.collapsed"
          :hidden="row.hidden"
          :tree-version="treeVersion"
          @update-collapse="handleCollapseUpdate"
        />
        <div
          v-if="virtualRange.bottomSpacer > 0"
          class="virtual-spacer"
          :style="{ height: `${virtualRange.bottomSpacer}px` }"
          aria-hidden="true"
        />
      </div>
    </div>
    <div v-else class="init-failure" role="alert">
      <h2>{{ t('init.failed.title') }}</h2>
      <p>{{ failureText }}</p>
    </div>

    <ConfirmDialog
      :visible="store.showDiscardConfirm"
      :title="t('discard.confirmTitle')"
      :message="t('discard.confirmMessage')"
      :confirm-text="t('common.confirm')"
      :cancel-text="t('common.cancel')"
      @confirm="store.confirmDiscard"
      @cancel="store.cancelDiscard"
    />

    <ConfirmDialog
      :visible="store.showResetConfirm"
      :title="t('reset.confirmTitle')"
      :message="t('reset.confirmMessage')"
      :confirm-text="t('common.confirm')"
      :cancel-text="t('common.cancel')"
      @confirm="store.confirmReset"
      @cancel="store.cancelReset"
    />
  </div>
</template>

<style scoped lang="scss">
@import "../../../commons/commons.scss";

.modern-app {
  display: flex;
  flex-direction: column;
  background-color: var(--bg-primary);
  color: var(--text-primary);
  width: 100%;
  height: 100vh;
  min-height: 0;
  font-family: var(--font-family);
  font-size: var(--font-size);
  font-weight: var(--font-weight);
  transition: background-color 0.2s ease, color 0.2s ease;
}

.modern-app.theme-dark {
  --bg-primary: #1e1e1e;
  --bg-secondary: #252526;
  --bg-tertiary: #2d2d30;
  --bg-hover: #3c3c3c;
  --bg-selected: #37373d;
  --border-color: #3c3c3c;
  --text-primary: #e2e2e2;
  --text-secondary: #bcbcbc;
  --text-muted: #7a7a7a;
  --accent-blue: #007acc;
  --button-bg: #0e639c;
  --button-hover: #1177bb;
  --input-bg: #3c3c3c;
  --input-border: #5a5a5a;
  --input-focus: #3794ff;
  --font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
  --font-size: 13px;
  --font-weight: 400;
}

.modern-app.theme-light {
  --bg-primary: #f3f3f3;
  --bg-secondary: #ffffff;
  --bg-tertiary: #f8f8f8;
  --bg-hover: #dbeafe;
  --bg-selected: #cfe8ff;
  --border-color: #c8c8c8;
  --text-primary: #1f1f1f;
  --text-secondary: #3a3a3a;
  --text-muted: #6a6a6a;
  --accent-blue: #0067c0;
  --button-bg: #0067c0;
  --button-hover: #0059a5;
  --input-bg: #ffffff;
  --input-border: #b5b5b5;
  --input-focus: #0067c0;
  --font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
  --font-size: 13px;
  --font-weight: 400;
}

.modern-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 20px;
  background-color: var(--bg-secondary);
  border-bottom: 1px solid var(--border-color);
  gap: 16px;
}

.chunks-warning {
  padding: 6px 20px;
  font-size: 12px;
  color: var(--vscode-editorWarning-foreground, #cca700);
  background-color: var(--vscode-editorWarning-background, rgba(204, 167, 0, 0.12));
  border-bottom: 1px solid var(--vscode-editorWarning-foreground, rgba(204, 167, 0, 0.4));
}

.header-left {
  flex: 0 0 auto;
}

.header-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}

.header-center {
  flex: 1;
  display: flex;
  justify-content: center;
  align-items: center;
}

.search-group {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  max-width: 420px;
}

.search-input {
  flex: 1;
  padding: 6px 12px;
  background-color: var(--input-bg);
  border: 1px solid var(--input-border);
  border-radius: 4px;
  color: var(--text-primary);
  outline: none;
  transition: border-color 0.15s ease-in-out;
}

.search-input:focus {
  border-color: var(--input-focus);
}

.search-input::placeholder {
  color: var(--text-secondary);
}

.toolbar-divider {
  width: 1px;
  height: 26px;
  background-color: var(--border-color);
  flex-shrink: 0;
}

.toolbar-group {
  display: flex;
  gap: 6px;
  align-items: center;
}

.toolbar-button {
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: transparent;
  border: 1px solid transparent;
  border-radius: 4px;
  color: var(--text-primary);
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}

.toolbar-button:hover:not(:disabled),
.toolbar-button:focus-visible:not(:disabled) {
  background-color: var(--bg-hover);
  border-color: var(--border-color);
}

.toolbar-button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.header-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.header-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 14px;
  background-color: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  border-radius: 4px;
  color: var(--text-primary);
  cursor: pointer;
  font-size: 12px;
  transition: background-color 0.2s ease, border-color 0.2s ease;
}

.header-btn:hover {
  background-color: var(--bg-hover);
}

.header-btn.primary {
  background-color: var(--button-bg);
  border-color: var(--button-bg);
  color: #ffffff;
}

.header-btn.primary:hover {
  background-color: var(--button-hover);
}

.btn-icon {
  font-size: 12px;
  line-height: 12px;
}

.table-wrapper {
  flex: 1;
  display: flex;
  flex-direction: column;
  background-color: var(--bg-primary);
  min-height: 0;
}

.table-header {
  display: flex;
  background-color: var(--bg-secondary);
  border-bottom: 1px solid var(--border-color);
  position: sticky;
  top: 0;
  z-index: 5;
}

.table-header-cell {
  padding: 8px 12px;
  font-weight: 600;
  color: var(--text-primary);
  border-right: 1px solid var(--border-color);
}

.table-header-cell.property-col {
  flex: 1;
}

.table-header-cell.value-col {
  flex: 2;
  min-width: 180px;
}

.table-body {
  flex: 1;
  overflow-y: auto;
  background-color: var(--bg-primary);
  min-height: 0;
}

.virtual-spacer {
  flex-shrink: 0;
  width: 100%;
  pointer-events: none;
}

.init-failure {
  margin: 2.5rem auto;
  max-width: 560px;
  padding: 1rem 1.25rem;
  border: 1px solid var(--vscode-inputValidation-errorBorder, #be1100);
  background-color: var(--vscode-inputValidation-errorBackground, rgba(190, 17, 0, 0.1));

  h2 {
    margin: 0 0 0.5rem;
    font-size: 14px;
    color: var(--vscode-errorForeground, #f48771);
  }

  p {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
  }
}
</style>
