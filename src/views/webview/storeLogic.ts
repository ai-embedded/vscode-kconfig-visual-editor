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

import { Menu } from "../../menuconfig/Menu";

export function buildUpdateValuePayload(newValue: any): { id: string; value: any } {
  if (!newValue || typeof newValue !== "object") {
    return { id: "", value: newValue };
  }
  return {
    id: typeof newValue.id === "string" ? newValue.id : "",
    value: newValue.value,
  };
}

export function collectCollapseStates(menus: Menu[] | undefined, map: Map<string, boolean>): void {
  if (!menus) {
    return;
  }
  menus.forEach(menu => {
    if (!menu) {
      return;
    }
    const key = menu.id || menu.name;
    if (key && typeof menu.isCollapsed === "boolean") {
      map.set(key, menu.isCollapsed);
    }
    if (menu.children && menu.children.length > 0) {
      collectCollapseStates(menu.children, map);
    }
  });
}

export function applyCollapseStates(menus: Menu[] | undefined, map: Map<string, boolean>): void {
  if (!menus || map.size === 0) {
    return;
  }
  menus.forEach(menu => {
    if (!menu) {
      return;
    }
    const key = menu.id || menu.name;
    if (key && map.has(key)) {
      menu.isCollapsed = map.get(key)!;
    }
    if (menu.children && menu.children.length > 0) {
      applyCollapseStates(menu.children, map);
    }
  });
}

export function appendToIndexMap(
  nextIndex: Map<string, Menu>,
  menus: Menu[],
  onIndexed?: (_menu: Menu) => void,
  startIndex = 0,
  parentIndex?: Map<string, Menu>,
  parent?: Menu
): void {
  const stack: Menu[] = [];
  const parentStack: Array<Menu | undefined> | undefined = parentIndex ? [] : undefined;
  for (let i = startIndex; i < menus.length; i++) {
    stack.push(menus[i]);
    parentStack?.push(parent);
  }
  while (stack.length > 0) {
    const menu = stack.pop();
    const currentParent = parentStack?.pop();
    if (!menu) {
      continue;
    }
    if (menu.id) {
      nextIndex.set(menu.id, menu);
      if (parentIndex) {
        if (currentParent) {
          parentIndex.set(menu.id, currentParent);
        } else {
          parentIndex.delete(menu.id);
        }
      }
      onIndexed?.(menu);
    }
    if (menu.children && menu.children.length > 0) {
      for (let i = 0; i < menu.children.length; i++) {
        stack.push(menu.children[i]);
        parentStack?.push(menu);
      }
    }
  }
}

export function rebuildIndexMap(
  menus: Menu[],
  parentIndex?: Map<string, Menu>
): Map<string, Menu> {
  const newIndex = new Map<string, Menu>();
  parentIndex?.clear();
  appendToIndexMap(newIndex, menus, undefined, 0, parentIndex);
  return newIndex;
}

export function setCollapseInTree(menus: Menu[], id: string, collapsed: boolean): boolean {
  for (const item of menus) {
    const matchesId = item.id === id;
    const matchesName = !item.id && item.name === id;
    if (matchesId || matchesName) {
      item.isCollapsed = collapsed;
      return true;
    }
    if (item.children && item.children.length > 0) {
      if (setCollapseInTree(item.children, id, collapsed)) {
        return true;
      }
    }
  }
  return false;
}

export interface InitialChunkReceipt {
  receivedIndexes: Set<number>;
  totalChunks?: number;

  droppedUnknownParent: number;

  skippedInvalid: number;
}

export function createInitialChunkReceipt(): InitialChunkReceipt {
  return {
    receivedIndexes: new Set<number>(),
    totalChunks: undefined,
    droppedUnknownParent: 0,
    skippedInvalid: 0,
  };
}

export function recordInitialChunkReceipt(
  receipt: InitialChunkReceipt,
  chunkIndex?: number,
  totalChunks?: number
): void {
  if (typeof chunkIndex === "number" && Number.isFinite(chunkIndex)) {
    receipt.receivedIndexes.add(chunkIndex);
  }
  if (
    receipt.totalChunks === undefined &&
    typeof totalChunks === "number" &&
    Number.isFinite(totalChunks) &&
    totalChunks > 0
  ) {
    receipt.totalChunks = totalChunks;
  }
}

export function findMissingInitialChunks(receipt: InitialChunkReceipt): number[] {
  if (receipt.totalChunks === undefined) {
    return [];
  }
  const missing: number[] = [];
  for (let index = 1; index <= receipt.totalChunks; index += 1) {
    if (!receipt.receivedIndexes.has(index)) {
      missing.push(index);
    }
  }
  return missing;
}
