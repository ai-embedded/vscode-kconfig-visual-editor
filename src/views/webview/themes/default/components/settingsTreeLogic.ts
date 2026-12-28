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

import { Menu } from "../../../../../menuconfig/Menu";
import { isMainMenuNode } from "../../shared/collapseState";

export interface TreeItem {
  id: string;
  label: string;
  value: string;
  open: boolean;
  hasChildren: boolean;
  subItems: TreeItem[];
  isVisible?: boolean;
  isMainMenu?: boolean;
}

export function isMainMenuItem(item: Menu): boolean {
  return isMainMenuNode(item);
}

export function getDefaultOpenState(item: Menu): boolean {
  return isMainMenuItem(item);
}

export function hasVisibleChildMenu(menu: Menu): boolean {
  if (!menu.children || menu.children.length === 0) {
    return false;
  }
  return menu.children.some((child) => child.type === "menu" && child.isVisible !== false);
}

export function getVisibleChildMenus(menu: Menu): Menu[] {
  if (!menu.children || menu.children.length === 0) {
    return [];
  }
  return menu.children.filter((child) => child.type === "menu" && child.isVisible !== false);
}

export function findMenuPath(
  menus: Menu[],
  targetId: string,
  ancestorMenuIds: string[] = []
): string[] | null {
  const stack = ancestorMenuIds.length > 0 ? [...ancestorMenuIds] : [];

  const walk = (nodes: Menu[]): string[] | null => {
    for (const menu of nodes) {
      const isMenuNode = menu.type === "menu" && menu.isVisible !== false;
      if (isMenuNode) {
        stack.push(menu.id);
      }

      if (menu.id === targetId) {
        return [...stack];
      }

      if (menu.children && menu.children.length > 0) {
        const found = walk(menu.children);
        if (found) {
          return found;
        }
      }

      if (isMenuNode) {
        stack.pop();
      }
    }
    return null;
  };

  return walk(menus);
}

export function collectOpenStates(
  items: Menu[],
  previousStates: Record<string, boolean>
): Record<string, boolean> {
  const nextStates: Record<string, boolean> = {};

  const traverse = (menus: Menu[]) => {
    if (!menus) {
      return;
    }
    menus.forEach((menu) => {
      if (!menu) {
        return;
      }
      if (menu.type === "menu" && menu.isVisible !== false) {
        const previous = previousStates[menu.id];
        nextStates[menu.id] = typeof previous === "boolean" ? previous : getDefaultOpenState(menu);
      }
      if (menu.children && menu.children.length > 0) {
        traverse(menu.children);
      }
    });
  };

  traverse(items);
  return nextStates;
}

export function buildTreeItems(items: Menu[], openStates: Record<string, boolean>): TreeItem[] {
  return items
    .filter((item) => item.type === "menu" && item.isVisible !== false)
    .map((item) => {
      const isMainMenu = isMainMenuItem(item);
      const open = isMainMenu ? true : (openStates[item.id] ?? false);
      const childMenus = open ? getVisibleChildMenus(item) : null;
      return {
        id: item.id,
        label: item.title,
        value: item.id,
        open,
        hasChildren: childMenus !== null ? childMenus.length > 0 : hasVisibleChildMenu(item),
        isVisible: item.isVisible,
        isMainMenu: isMainMenu,
        subItems: childMenus !== null ? buildTreeItems(childMenus, openStates) : [],
      };
    });
}
