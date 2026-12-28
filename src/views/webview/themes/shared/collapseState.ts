/*
 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License.
*/

export interface MenuLikeForCollapse {
  id?: string;
  name?: string;

  type?: string;
  isMenuconfig?: boolean;
  isMainMenu?: boolean;
  value?: unknown;
  isCollapsed?: unknown;
}

export interface ToggleCollapseResult {

  collapsed: boolean;

  changed: boolean;
}

export function isMainMenuNode(node: MenuLikeForCollapse): boolean {
  if (node.isMainMenu === true) {
    return true;
  }
  const id = node.id || "";
  if (typeof id === "string" && id.startsWith("mainmenu-")) {
    return true;
  }
  if (node.name === "__MAINMENU__") {
    return true;
  }
  return false;
}

export function isMenuOrMenuconfigNode(node: MenuLikeForCollapse): boolean {
  return node.type === "menu" || node.isMenuconfig === true;
}

export function isMenuconfigValueEnabled(value: unknown): boolean {
  return value === true || value === "y" || value === "m";
}

export function getInitialCollapsedState(node: MenuLikeForCollapse): boolean {
  if (isMainMenuNode(node)) {
    return false;
  }

  if (isMenuOrMenuconfigNode(node)) {
    if (typeof node.isCollapsed === "boolean") {
      return node.isCollapsed;
    }

    if (node.isMenuconfig === true && isMenuconfigValueEnabled(node.value)) {
      return false;
    }

    return true;
  }

  if (typeof node.isCollapsed === "boolean") {
    return node.isCollapsed;
  }
  return false;
}

export function computeToggleCollapse(
  node: MenuLikeForCollapse,
  currentCollapsed: boolean
): ToggleCollapseResult {
  if (isMainMenuNode(node)) {
    return { collapsed: currentCollapsed, changed: false };
  }

  if (node.isMenuconfig === true) {
    if (!isMenuconfigValueEnabled(node.value)) {
      return { collapsed: true, changed: true };
    }
    return { collapsed: !currentCollapsed, changed: true };
  }

  return { collapsed: !currentCollapsed, changed: true };
}
