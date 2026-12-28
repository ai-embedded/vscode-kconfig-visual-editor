// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//    http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import type { InjectionKey } from "vue";
import { Menu, menuType } from "../../../../menuconfig/Menu";
import { isMainMenuNode } from "../shared/collapseState";
import {
  normalizeSearchKeyword,
  isSearchActive,
  getMenuLowerSearchText,
} from "../shared/searchKeyword";

export interface RowResizeObserverContext {
  observe: (el: Element, id: string) => void;
  unobserve: (el: Element) => void;
}

export const ROW_RESIZE_OBSERVER_KEY: InjectionKey<RowResizeObserverContext> =
  Symbol("row-resize-observer");

export interface FlatMenuItem {
  id: string;
  config: Menu;
  depth: number;

  hasVisibleChildren?: boolean;
}

export interface HeightMeta {
  offsets: number[];
  totalHeight: number;
}

function isMainMenu(menu: Menu): boolean {
  return isMainMenuNode(menu);
}

function isImplicitContainerOf(menu: Menu): boolean {
  return menu.isImplicitContainer === true &&
    menu.isContainerVisible === true &&
    menu.isVisible === false;
}

function choiceNeedsExpand(menu: Menu): boolean {
  return (menu.children ?? []).some(child =>
    child.type === menuType.choice
    || (child.children && child.children.length > 0)
  );
}

function expandsNonSearch(menu: Menu, isImplicitContainer: boolean, isRootMainMenu: boolean): boolean {
  if (menu.type === menuType.choice) {
    return choiceNeedsExpand(menu);
  }
  if (isImplicitContainer || isRootMainMenu) {
    return true;
  }
  if ((menu.children ?? []).length === 0) {
    return false;
  }
  if (menu.type === menuType.menu || menu.isMenuconfig) {
    return !menu.isCollapsed;
  }
  return true;
}

function wouldRenderRow(node: Menu, nodeDepth: number): boolean {
  const nodeIsRootMainMenu = isMainMenu(node) && nodeDepth === 0;
  if (nodeIsRootMainMenu) {
    return true;
  }
  const nodeIsImplicitContainer = isImplicitContainerOf(node);
  if (!nodeIsImplicitContainer && (node.isVisible !== false || node.isContainerVisible === true)) {
    return true;
  }
  const nodeChildren = node.children ?? [];
  if (nodeChildren.length === 0) {
    return false;
  }
  if (!expandsNonSearch(node, nodeIsImplicitContainer, nodeIsRootMainMenu)) {
    return false;
  }
  const nodeChildDepth = (node.shouldIndentChildren || nodeIsRootMainMenu) ? nodeDepth + 1 : nodeDepth;
  const nextDepth = nodeIsImplicitContainer ? nodeDepth : nodeChildDepth;
  for (const child of nodeChildren) {
    if (node.type === menuType.choice && child.type !== menuType.choice) {
      for (const grandChild of child.children ?? []) {
        if (wouldRenderRow(grandChild, nextDepth)) {
          return true;
        }
      }
      continue;
    }
    if (wouldRenderRow(child, nextDepth)) {
      return true;
    }
  }
  return false;
}

export function buildFlatItems(items: Menu[], searchStringRaw: string | null | undefined): FlatMenuItem[] {
  const result: FlatMenuItem[] = [];

  const searchTerm = normalizeSearchKeyword(searchStringRaw);

  const searchActive = isSearchActive(searchStringRaw);

  const matchesSearch = (menu: Menu) => {
    if (!searchActive) {
      return true;
    }
    const { name, title } = getMenuLowerSearchText(menu);
    return name.includes(searchTerm) || title.includes(searchTerm);
  };

  const traverseMenu = (
    menu: Menu,
    depth: number,
    ancestorMatched = false
  ): boolean => {
    const isImplicitContainer = isImplicitContainerOf(menu);
    const isRootMainMenu = isMainMenu(menu) && depth === 0;
    const matchesNode = matchesSearch(menu);
    const childDepth = (menu.shouldIndentChildren || isRootMainMenu) ? depth + 1 : depth;
    const childAncestorMatched = searchActive && (ancestorMatched || (matchesNode && !isRootMainMenu));
    const isChoiceMenu = menu.type === menuType.choice;
    const children = menu.children ?? [];
    const nonSearchExpandChildren =
      !searchActive && expandsNonSearch(menu, isImplicitContainer, isRootMainMenu);

    const isVisible = menu.isVisible !== false;
    const isContainerVisible = menu.isContainerVisible === true;
    const visibilityOk = isRootMainMenu || (!isImplicitContainer && (isVisible || isContainerVisible));

    if (!searchActive && !nonSearchExpandChildren) {
      let hasVisibleChildren = false;
      if (children.length > 0) {
        const nextDepth = isImplicitContainer ? depth : childDepth;
        for (const child of children) {
          if (isChoiceMenu && child.type !== menuType.choice) {
            for (const grandChild of child.children ?? []) {
              if (wouldRenderRow(grandChild, nextDepth)) {
                hasVisibleChildren = true;
                break;
              }
            }
            if (hasVisibleChildren) {
              break;
            }
            continue;
          }
          if (wouldRenderRow(child, nextDepth)) {
            hasVisibleChildren = true;
            break;
          }
        }
      }
      if (visibilityOk) {
        result.push({
          id: menu.id,
          config: menu,
          depth,
          hasVisibleChildren,
        });
      }
      return visibilityOk;
    }

    const selfIndex = result.length;
    let selfItem: FlatMenuItem | null = null;
    if (visibilityOk) {
      selfItem = {
        id: menu.id,
        config: menu,
        depth,
        hasVisibleChildren: false,
      };
      result.push(selfItem);
    }
    const childrenStartIndex = result.length;

    let childHasMatch = false;
    if (children.length > 0) {
      const nextDepth = isImplicitContainer ? depth : childDepth;
      for (const child of children) {
        if (isChoiceMenu && child.type !== menuType.choice) {
          if (searchActive && matchesSearch(child)) {
            childHasMatch = true;
          }
          if (child.children && child.children.length > 0) {
            for (const grandChild of child.children) {
              if (traverseMenu(grandChild, nextDepth, childAncestorMatched)) {
                childHasMatch = true;
              }
            }
          }
          continue;
        }
        if (traverseMenu(child, nextDepth, childAncestorMatched)) {
          childHasMatch = true;
        }
      }
    }

    const hasVisibleChildren = result.length > childrenStartIndex;
    const shouldRender = searchActive
      ? (visibilityOk && (matchesNode || childHasMatch || ancestorMatched))
      : visibilityOk;

    const computeExpandChildren = (): boolean => {
      if (menu.type === menuType.choice) {
        return choiceNeedsExpand(menu);
      }
      if (isImplicitContainer || isRootMainMenu) {
        return true;
      }
      if (children.length === 0) {
        return false;
      }
      return searchActive ? (matchesNode || childHasMatch) : nonSearchExpandChildren;
    };

    if (!shouldRender) {

      if (selfItem !== null) {
        result.length = selfIndex;
      } else if (!(isImplicitContainer || computeExpandChildren())) {
        result.length = childrenStartIndex;
      }
      return childHasMatch || (searchActive && matchesNode);
    }

    if (selfItem !== null && hasVisibleChildren) {
      selfItem.hasVisibleChildren = true;
    }

    if (!(isImplicitContainer || computeExpandChildren())) {
      result.length = childrenStartIndex;
    }

    return true;
  };

  for (const menu of items) {
    traverseMenu(menu, 0);
  }
  return result;
}

export function computeHeightMeta(
  items: FlatMenuItem[],
  heights: Map<string, number>,
  defaultHeight: number
): HeightMeta {
  const offsets: number[] = [];
  let total = 0;
  for (const item of items) {
    offsets.push(total);
    const measured = heights.get(item.id) ?? defaultHeight;
    total += measured;
  }
  return { offsets, totalHeight: total };
}

export function findIndexByOffset(target: number, offsets: number[]): number {
  if (offsets.length === 0) {
    return 0;
  }
  let low = 0;
  let high = offsets.length - 1;
  let ans = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (offsets[mid] <= target) {
      ans = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return ans;
}

export function computeStartIndex(
  offsets: number[],
  scrollTop: number,
  overscanPx: number,
  overscanCount: number
): number {
  if (offsets.length === 0) {
    return 0;
  }
  const target = Math.max(0, scrollTop - overscanPx);
  let idx = findIndexByOffset(target, offsets);
  idx = Math.max(0, idx - overscanCount);
  return idx;
}

export function resolveVisibleTopIndex(offsets: number[], scrollTop: number): number {
  return findIndexByOffset(Math.max(0, scrollTop), offsets);
}

export function computeEndIndex(
  offsets: number[],
  totalItems: number,
  scrollTop: number,
  viewportHeight: number,
  overscanPx: number,
  overscanCount: number,
  startIndex: number
): number {
  if (totalItems === 0) {
    return 0;
  }
  const maxOffset = scrollTop + viewportHeight + overscanPx;
  let idx = findIndexByOffset(maxOffset, offsets);
  while (idx < totalItems && offsets[idx] < maxOffset) {
    idx++;
  }
  idx = Math.min(totalItems, idx + overscanCount);
  return Math.max(startIndex + 1, idx);
}

export function expandMenuPath(items: Menu[], targetId: string, path: Menu[] = []): boolean {
  const stack = path.length > 0 ? [...path] : [];

  const walk = (nodes: Menu[]): boolean => {
    for (const item of nodes) {
      if (item.id === targetId) {
        for (const menu of stack) {
          if (menu.type === "menu" || menu.isMenuconfig) {
            menu.isCollapsed = false;
          }
        }
        return true;
      }
      if (item.children && item.children.length > 0) {
        stack.push(item);
        if (walk(item.children)) {
          return true;
        }
        stack.pop();
      }
    }
    return false;
  };

  return walk(items);
}

export function expandMenuPathByParent(
  targetId: string,
  getParentMenu: (id: string) => Menu | undefined,
  onExpand?: (menu: Menu) => void
): boolean {
  if (!targetId) {
    return false;
  }
  let expanded = false;
  let currentId = targetId;
  const visited = new Set<string>();
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const parent = getParentMenu(currentId);
    if (!parent) {
      break;
    }
    if ((parent.type === "menu" || parent.isMenuconfig) && parent.isCollapsed !== false) {
      if (onExpand) {
        onExpand(parent);
      } else {
        parent.isCollapsed = false;
      }
      expanded = true;
    }
    currentId = parent.id;
  }
  return expanded;
}
