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
import { computed, ref, watch } from 'vue';
import TreeNode from './TreeNode.vue';
import { useMenuconfigStore } from "../../../store";
import { Menu } from "../../../../../menuconfig/Menu";
import { TreeItem, findMenuPath, collectOpenStates, buildTreeItems, isMainMenuItem } from "./settingsTreeLogic";

const props = defineProps<{
  data: Menu[];
}>();

const emit = defineEmits<{
  (e: 'select', value: string): void;
}>();

const store = useMenuconfigStore();
const storeWithPath = store as typeof store & {
  treeVersion?: number;
  getMenuPathIds?: (targetId: string) => string[] | null;
  getMenuById?: (id: string) => Menu | undefined;
  getParentMenu?: (id: string) => Menu | undefined;
};
const openStates = ref<Record<string, boolean>>({});

const filterVisibleMenuPathIds = (ids: string[]): string[] | null => {
  const getById = typeof storeWithPath.getMenuById === 'function' ? storeWithPath.getMenuById : null;
  const getParent = typeof storeWithPath.getParentMenu === 'function' ? storeWithPath.getParentMenu : null;
  if (!getById && !getParent) {
    return null;
  }
  const menuIds: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    let node: Menu | undefined;
    if (getById) {
      node = getById(id);
    } else if (getParent) {
      if (i + 1 < ids.length) {
        node = getParent(ids[i + 1]);
      } else {
        const parent = getParent(id);
        const siblings = parent ? parent.children : props.data;
        node = siblings?.find((child: Menu) => child.id === id);
      }
    }
    if (node && node.type === 'menu' && node.isVisible !== false && !isMainMenuItem(node)) {
      menuIds.push(id);
    }
  }
  return menuIds;
};

const expandPathForSelection = (targetId: string) => {
  if (!targetId) {
    return;
  }
  const indexedPath =
    typeof storeWithPath.getMenuPathIds === 'function'
      ? storeWithPath.getMenuPathIds(targetId)
      : null;
  const filteredIndexedPath =
    indexedPath && indexedPath.length > 0 ? filterVisibleMenuPathIds(indexedPath) : null;
  const path =
    filteredIndexedPath !== null
      ? filteredIndexedPath
      : indexedPath && indexedPath.length === 0
        ? indexedPath
        : findMenuPath(props.data, targetId);
  if (!path || path.length === 0) {
    return;
  }
  const current = openStates.value;
  const missing = path.filter((id) => current[id] !== true);
  if (missing.length === 0) {

    return;
  }
  const nextStates = { ...current };
  missing.forEach((id) => {
    nextStates[id] = true;
  });
  openStates.value = nextStates;
};

function toggleItem(item: TreeItem) {
  if (!item) return;

  if (item.isMainMenu) return;
  openStates.value[item.id] = !openStates.value[item.id];
}

function selectItem(value: string) {
  store.selectedMenu = value;
  emit('select', value);
}

const treeData = computed(() => {
  void storeWithPath.treeVersion;
  if (!props.data) return [];
  return buildTreeItems(props.data, openStates.value);
});

const selectedMenu = computed(() => store.selectedMenu);

watch(
  () => props.data,
  (newItems) => {
    openStates.value = collectOpenStates(newItems || [], openStates.value);
    expandPathForSelection(store.selectedMenu);
  },
  { immediate: true }
);

watch(
  selectedMenu,
  (newSelectedId) => {
    expandPathForSelection(newSelectedId);
  }
);
</script>

<template>
  <div class="settings-tree">

    <ul class="tree-root" role="tree">
      <TreeNode
        v-for="item in treeData"
        :key="item.id"
        :item="item"
        :level="0"
        @toggle="toggleItem"
        @select="selectItem"
      />
    </ul>
  </div>
</template>

<style scoped>
.settings-tree {
  font-family: var(--vscode-font-family);
  font-size: 13px;
  color: var(--vscode-foreground);
  user-select: none;
  width: 100%;
  height: 100%;
  overflow: auto;
}

.tree-root {
  list-style: none;
  padding: 0;
  margin: 0;
}
</style>
