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
import { computed, nextTick, onMounted, onUnmounted, provide, ref, shallowRef, watch } from "vue";
import { useMenuconfigStore } from "../../store";
import VirtualConfigRow from "./components/VirtualConfigRow.vue";
import SearchBar from "./components/SearchBar.vue";
import SettingsTree from "./components/SettingsTree.vue";
import ConfirmDialog from "../shared/ConfirmDialog.vue";
import { t, describeInitFailure } from "../../i18n";
import {
  buildFlatItems,
  computeEndIndex,
  computeHeightMeta,
  computeStartIndex,
  expandMenuPath,
  expandMenuPathByParent,
  resolveVisibleTopIndex,
  ROW_RESIZE_OBSERVER_KEY,
  FlatMenuItem
} from "./menuconfigLogic";

import { isSearchActive } from "../shared/searchKeyword";
import { Menu, menuType } from "../../../../menuconfig/Menu";

const store = useMenuconfigStore();
const storeWithPerf = store as typeof store & {
  treeVersion?: number;
  getMenuPathIds?: (targetId: string) => string[] | null;
  getParentMenu?: (id: string) => Menu | undefined;
};
const treeVersion = computed(() => storeWithPerf.treeVersion ?? 0);

const failureText = computed(() =>
  describeInitFailure(store.initialLoadFailure.reason, store.initialLoadFailure.detail)
);

const isDragging = ref(false);
const treeWidth = ref(300);
const minTreeWidth = 300;
const maxTreeWidth = 600;
const minContentWidth = 300;

const scrollContainer = ref<HTMLElement | null>(null);
const scrollTop = ref(0);
const viewportHeight = ref(0);
const resizeObserver = ref<ResizeObserver | null>(null);

const defaultRowHeight = 48;
const overscanPx = 200;
const overscanCount = 10;

const flatItems = computed<FlatMenuItem[]>(() => {
  void storeWithPerf.treeVersion;
  return buildFlatItems(store.items, store.searchString);
});

const flatIndexMap = computed(() => {
  const map = new Map<string, number>();
  flatItems.value.forEach((item, index) => {
    if (item.id) {
      map.set(item.id, index);
    }
  });
  return map;
});

const itemHeights = shallowRef(new Map<string, number>());
const pendingHeightUpdates = new Map<string, number>();
let heightFlushRaf = 0;

function flushHeightUpdates() {
  heightFlushRaf = 0;
  if (pendingHeightUpdates.size === 0) {
    return;
  }

  let nextMap: Map<string, number> | null = null;
  for (const [id, nextHeight] of pendingHeightUpdates.entries()) {
    const currentHeight = itemHeights.value.get(id);
    if (currentHeight === nextHeight) {
      continue;
    }
    if (!nextMap) {
      nextMap = new Map(itemHeights.value);
    }
    nextMap.set(id, nextHeight);
  }
  pendingHeightUpdates.clear();

  if (nextMap) {
    itemHeights.value = nextMap;
  }
}

function scheduleHeightFlush() {
  if (heightFlushRaf !== 0) {
    return;
  }
  heightFlushRaf = window.requestAnimationFrame(() => {
    flushHeightUpdates();
  });
}

function handleHeightChange(id: string, height: number) {
  if (!id || height <= 0) {
    return;
  }
  pendingHeightUpdates.set(id, height);
  scheduleHeightFlush();
}

const rowElementIds = new WeakMap<Element, string>();
let sharedRowResizeObserver: ResizeObserver | null = null;

function getSharedRowResizeObserver(): ResizeObserver | null {
  if (sharedRowResizeObserver) {
    return sharedRowResizeObserver;
  }
  if (typeof ResizeObserver === "undefined") {
    return null;
  }
  sharedRowResizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const id = rowElementIds.get(entry.target);
      if (!id) {
        continue;
      }
      const nextHeight = Math.max(1, Math.round(entry.contentRect.height));
      handleHeightChange(id, nextHeight);
    }
  });
  return sharedRowResizeObserver;
}

provide(ROW_RESIZE_OBSERVER_KEY, {
  observe(el: Element, id: string) {
    if (!id) {
      return;
    }
    rowElementIds.set(el, id);
    getSharedRowResizeObserver()?.observe(el);
  },
  unobserve(el: Element) {
    rowElementIds.delete(el);
    sharedRowResizeObserver?.unobserve(el);
  },
});

const heightMeta = computed(() => computeHeightMeta(flatItems.value, itemHeights.value, defaultRowHeight));

const startIndex = computed(() =>
  computeStartIndex(heightMeta.value.offsets, scrollTop.value, overscanPx, overscanCount)
);

const endIndex = computed(() =>
  computeEndIndex(
    heightMeta.value.offsets,
    flatItems.value.length,
    scrollTop.value,
    viewportHeight.value,
    overscanPx,
    overscanCount,
    startIndex.value
  )
);

const visibleRows = computed(() => {
  if (flatItems.value.length === 0) {
    return [] as FlatMenuItem[];
  }
  return flatItems.value.slice(startIndex.value, endIndex.value);
});

const translateY = computed(() => {
  const offsets = heightMeta.value.offsets;
  if (offsets.length === 0) {
    return 0;
  }
  const start = Math.min(startIndex.value, offsets.length - 1);
  return offsets[start] ?? 0;
});

const totalHeight = computed(() => heightMeta.value.totalHeight);

watch(flatItems, () => {
  if (pendingHeightUpdates.size === 0 && itemHeights.value.size === 0) {
    return;
  }
  const validIndexMap = flatIndexMap.value;
  if (pendingHeightUpdates.size > 0) {
    for (const key of pendingHeightUpdates.keys()) {
      if (!validIndexMap.has(key)) {
        pendingHeightUpdates.delete(key);
      }
    }
  }
  if (itemHeights.value.size === 0) {
    return;
  }
  let hasStaleKey = false;
  for (const id of itemHeights.value.keys()) {
    if (!validIndexMap.has(id)) {
      hasStaleKey = true;
      break;
    }
  }
  if (!hasStaleKey) {
    return;
  }
  const nextMap = new Map<string, number>();
  itemHeights.value.forEach((height, id) => {
    if (validIndexMap.has(id)) {
      nextMap.set(id, height);
    }
  });
  itemHeights.value = nextMap;
});

watch(
  () => store.searchString,
  async (nextSearch) => {
    if (!isSearchActive(nextSearch)) {
      return;
    }

    await nextTick();

    const first = flatItems.value.find(
      (item) =>
        item.config.type !== menuType.menu &&
        item.config.isImplicitContainer !== true &&
        item.config.isMainMenu !== true
    );
    const container = scrollContainer.value;
    if (!first || !container) {
      return;
    }
    const index = flatIndexMap.value.get(first.id);
    if (index === undefined) {
      return;
    }
    const targetOffset = heightMeta.value.offsets[index] ?? 0;
    clearProgrammaticScroll();
    isProgrammaticScroll.value = true;
    programmaticScrollTarget = targetOffset;
    programmaticScrollResetTimer = window.setTimeout(() => {
      clearProgrammaticScroll();
    }, 1000);
    container.scrollTop = targetOffset;
  }
);

const isProgrammaticScroll = ref(false);

let programmaticScrollTarget: number | null = null;
let programmaticScrollResetTimer = 0;

function clearProgrammaticScroll(): void {
  isProgrammaticScroll.value = false;
  programmaticScrollTarget = null;
  if (programmaticScrollResetTimer !== 0) {
    window.clearTimeout(programmaticScrollResetTimer);
    programmaticScrollResetTimer = 0;
  }
}

let selectionSyncRaf = 0;
let pendingSelectionScrollTop = 0;

function flushSelectionSync() {
  selectionSyncRaf = 0;

  const topIndex = resolveVisibleTopIndex(heightMeta.value.offsets, pendingSelectionScrollTop);
  const current = flatItems.value[topIndex];
  if (current && store.selectedMenu !== current.id) {
    store.selectedMenu = current.id;
  }
}

function scheduleSelectionSync(nextScrollTop: number) {
  pendingSelectionScrollTop = nextScrollTop;
  if (selectionSyncRaf !== 0) {
    return;
  }
  selectionSyncRaf = window.requestAnimationFrame(() => {
    flushSelectionSync();
  });
}

function handleScroll(event: Event) {
  const target = event.target as HTMLElement;
  scrollTop.value = target.scrollTop;
  if (isProgrammaticScroll.value) {

    if (programmaticScrollTarget !== null && Math.abs(target.scrollTop - programmaticScrollTarget) <= 1) {
      clearProgrammaticScroll();
    }
    return;
  }

  scheduleSelectionSync(scrollTop.value);
}

async function handleMenuSelect(value: string) {
  if (!value) {
    return;
  }

  const indexedPath =
    typeof storeWithPerf.getMenuPathIds === "function"
      ? storeWithPerf.getMenuPathIds(value)
      : null;
  if (indexedPath !== null && typeof storeWithPerf.getParentMenu === "function") {
    expandMenuPathByParent(value, storeWithPerf.getParentMenu, (ancestor) => {
      if (ancestor.id) {
        store.setMenuCollapseById(ancestor.id, false);
      } else {
        ancestor.isCollapsed = false;
      }
    });
  } else {
    expandMenuPath(store.items, value);
  }

  await nextTick();

  const targetIndex = flatIndexMap.value.get(value);
  if (targetIndex === undefined) {
    return;
  }

  const offsets = heightMeta.value.offsets;
  const targetOffset = offsets[targetIndex] ?? 0;

  if (scrollContainer.value) {
    clearProgrammaticScroll();
    isProgrammaticScroll.value = true;
    programmaticScrollTarget = targetOffset;

    programmaticScrollResetTimer = window.setTimeout(() => {
      clearProgrammaticScroll();
    }, 1000);
    scrollContainer.value.scrollTo({
      top: targetOffset,
      behavior: "smooth"
    });
  }

  store.selectedMenu = value;
}

function updateViewportHeight() {
  if (!scrollContainer.value) {
    return;
  }
  scheduleViewportHeightUpdate(scrollContainer.value.clientHeight);
}

let viewportHeightRaf = 0;
let pendingViewportHeight = 0;

function flushViewportHeightUpdate() {
  viewportHeightRaf = 0;
  if (pendingViewportHeight <= 0) {
    return;
  }
  if (viewportHeight.value !== pendingViewportHeight) {
    viewportHeight.value = pendingViewportHeight;
  }
}

function scheduleViewportHeightUpdate(nextHeight: number) {
  pendingViewportHeight = nextHeight;
  if (viewportHeightRaf !== 0) {
    return;
  }
  viewportHeightRaf = window.requestAnimationFrame(() => {
    flushViewportHeightUpdate();
  });
}

function handleMouseDown(e: MouseEvent) {
  isDragging.value = true;
  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  e.preventDefault();
}

function handleMouseMove(e: MouseEvent) {
  if (!isDragging.value) {
    return;
  }

  const mainElement = document.getElementById("main");
  if (!mainElement) {
    return;
  }

  const mainRect = mainElement.getBoundingClientRect();
  const newWidth = e.clientX - mainRect.left;

  if (newWidth >= minTreeWidth && newWidth <= maxTreeWidth) {
    treeWidth.value = newWidth;
  }
}

function handleMouseUp() {
  if (!isDragging.value) {
    return;
  }
  isDragging.value = false;
  document.body.style.cursor = "";
  document.body.style.userSelect = "";
}

onMounted(() => {
  void nextTick(() => {
    updateViewportHeight();
    if (scrollContainer.value) {
      const observer = new ResizeObserver((entries) => {
        for (const entry of entries) {
          scheduleViewportHeightUpdate(entry.contentRect.height);
        }
      });
      observer.observe(scrollContainer.value);
      resizeObserver.value = observer;
    }
  });

  window.addEventListener("resize", updateViewportHeight);
  window.addEventListener("mousemove", handleMouseMove);
  window.addEventListener("mouseup", handleMouseUp);
});

onUnmounted(() => {
  clearProgrammaticScroll();
  if (heightFlushRaf !== 0) {
    window.cancelAnimationFrame(heightFlushRaf);
    heightFlushRaf = 0;
  }
  if (viewportHeightRaf !== 0) {
    window.cancelAnimationFrame(viewportHeightRaf);
    viewportHeightRaf = 0;
  }

  if (selectionSyncRaf !== 0) {
    window.cancelAnimationFrame(selectionSyncRaf);
    selectionSyncRaf = 0;
  }
  if (resizeObserver.value && scrollContainer.value) {
    resizeObserver.value.unobserve(scrollContainer.value);
  }
  if (resizeObserver.value) {
    resizeObserver.value.disconnect();
  }
  if (sharedRowResizeObserver) {
    sharedRowResizeObserver.disconnect();
    sharedRowResizeObserver = null;
  }
  window.removeEventListener("resize", updateViewportHeight);
  window.removeEventListener("mousemove", handleMouseMove);
  window.removeEventListener("mouseup", handleMouseUp);
});
</script>

<template>
  <div class="app-container">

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
    <SearchBar v-if="!store.initialLoadFailed" />
    <div
      v-if="!store.initialLoadFailed"
      id="main"
      class="grid-container"
    >
      <div
        class="sidenav"
        :style="{ width: treeWidth + 'px', minWidth: treeWidth + 'px', maxWidth: treeWidth + 'px' }"
      >
        <SettingsTree :data="store.items" @select="handleMenuSelect" />
      </div>
      <div
        class="resize-handle"
        @mousedown="handleMouseDown"
        :class="{ dragging: isDragging }"
      ></div>
      <div
        id="scrollable"
        class="config-list"
        ref="scrollContainer"
        :style="{ minWidth: minContentWidth + 'px' }"
        @scroll="handleScroll"
      >
        <div class="virtual-spacer" :style="{ height: `${totalHeight}px` }">
          <div class="virtual-inner" :style="{ transform: `translateY(${translateY}px)` }">
            <VirtualConfigRow
              v-for="item in visibleRows"
              :key="item.id"
              :config="item.config"
              :depth="item.depth"
              :has-visible-children="item.hasVisibleChildren"
              :measure-enabled="!store.initialLoadInProgress"
              :on-height-change="handleHeightChange"
              :tree-version="treeVersion"
            />
          </div>
        </div>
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

<style lang="scss">
@import "../../../commons/commons.scss";

.app-container {
  width: 100%;
  height: 100vh;
  padding: 0;
  display: flex;
  flex-direction: column;
}

.grid-container {
  display: grid;
  grid-template-columns: auto 4px 1fr;
  height: 90vh;
  position: relative;
  overflow: hidden;
  width: 100%;
}

.chunks-warning {
  padding: 6px 16px;
  font-size: 12px;
  color: var(--vscode-editorWarning-foreground, #cca700);
  background-color: var(--vscode-editorWarning-background, rgba(204, 167, 0, 0.12));
  border-bottom: 1px solid var(--vscode-editorWarning-foreground, rgba(204, 167, 0, 0.4));
}

.resize-handle {
  width: 4px;
  background-color: transparent;
  cursor: col-resize;
  transition: background-color 0.1s;
  z-index: 1;
  position: relative;

  &:hover {
    background-color: var(--vscode-sash-hoverBorder);
  }

  &.dragging {
    background-color: var(--vscode-sash-activeBorder);
  }

  &::before {
    content: "";
    position: absolute;
    left: -4px;
    top: 0;
    width: 12px;
    height: 100%;
    cursor: col-resize;
  }
}

.config-list {
  position: relative;
  overflow: auto;
  color: var(--vscode-foreground);
  flex: 1;
  padding: 1rem 1.5rem;
}

.virtual-spacer {
  position: relative;
  width: 100%;
  min-height: 100%;
}

.virtual-inner {
  position: absolute;
  left: 0;
  right: 0;
}

.sidenav {
  overflow: auto;
  height: 90vh;
  border-right: 1px solid var(--vscode-panel-border);
  padding: 0 0.5rem;
}

.sidenav ul li {
  cursor: pointer;
}

.sidenav ul p {
  text-decoration: none;
  display: block;
}

.sidenav ul p:hover {
  color: var(--vscode-textLink-activeForeground);
}

p {
  color: var(--vscode-editor-foreground);
}

.help-kconfig-title {
  margin: 0;
  padding: 0;
  width: 100%;
  max-width: 100%;
  word-wrap: break-word;
  box-sizing: border-box;
}

ul > li {
  list-style-type: none;
}

.help-section span {
  color: rgb(231, 76, 60);
  border-style: solid;
  border-color: var(--vscode-settings-textInputForeground);
  border-width: 0.5px;
  padding: 3px;
  display: inline-flex;
}

.content ul li {
  list-style-type: disc;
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
