import { Menu, menuType } from "../../../../menuconfig/Menu";
import type { DisplayRow, RowType } from "./types";
import { isMainMenuNode, getInitialCollapsedState } from "../shared/collapseState";
import {
  getMenuLowerSearchText,
  normalizeSearchKeyword,
  isSearchActive,
} from "../shared/searchKeyword";

export function isMainMenu(item: Menu): boolean {
  return isMainMenuNode(item);
}

function withFilteredChildren(item: Menu, children: Menu[]): Menu {
  return new Proxy(item, {
    get(target, prop) {
      if (prop === "children") {
        return children;
      }
      return Reflect.get(target, prop, target);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === "children") {
        return {
          configurable: true,
          enumerable: true,
          writable: true,
          value: children,
        };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

export function filterItems(items: Menu[], searchString: string): Menu[] {
  const filteredItems: Menu[] = [];
  items.forEach((item) => {
    const passesVisibility = item.isVisible !== false || item.isContainerVisible === true;
    if (!passesVisibility) {
      return;
    }

    const { name, title } = getMenuLowerSearchText(item);
    const matchesNode =
      (name !== "" && name.indexOf(searchString) >= 0) ||
      (title !== "" && title.indexOf(searchString) >= 0);

    if (matchesNode) {

      filteredItems.push(item);
      return;
    }

    const filteredChildren = filterItems(item.children || [], searchString);
    if (filteredChildren.length > 0) {

      const nextChildren = item.type === menuType.choice ? (item.children || []) : filteredChildren;
      filteredItems.push(withFilteredChildren(item, nextChildren));
    }
  });
  return filteredItems;
}

const EMPTY_ANCESTORS = Object.freeze([]) as unknown as string[];

export function filterItemsByVisibility(items: Menu[]): Menu[] {
  const visibleItems: Menu[] = [];

  for (const item of items) {
    const rawChildren = item.children;
    const hasRawChildren = rawChildren !== undefined && rawChildren.length > 0;
    const filteredChildren = hasRawChildren
      ? filterItemsByVisibility(rawChildren)
      : [];

    const isImplicitContainer =
      item.isImplicitContainer &&
      item.isContainerVisible === true &&
      item.isVisible === false;

    if (isImplicitContainer) {
      if (filteredChildren.length > 0) {
        visibleItems.push(...filteredChildren);
      }
      continue;
    }

    const isMainMenuItem = item.isMainMenu === true;
    const isVisible = item.isVisible !== false;
    const isContainer = item.isContainerVisible === true;

    if (hasRawChildren) {
      if (!isVisible && !isContainer && !isMainMenuItem) {
        continue;
      }

      if (filteredChildren.length === 0 && !isVisible && !isMainMenuItem) {
        continue;
      }

      const childrenUnchanged =
        filteredChildren.length === rawChildren.length &&
        filteredChildren.every((child, index) => child === rawChildren[index]);

      if (childrenUnchanged) {
        visibleItems.push(item);
      } else {

        visibleItems.push(withFilteredChildren(item, filteredChildren));
      }
      continue;
    }

    if (isVisible) {
      visibleItems.push(item);
    }
  }

  return visibleItems;
}

export function getRowType(item: Menu): RowType {
  if (item.type === menuType.choice) {
    return "choice";
  }

  if (item.type === menuType.menu || item.isMenuconfig) {
    return "menu";
  }

  switch (item.type) {
    case menuType.bool:
      return "bool";
    case menuType.tristate:
      return "tristate";
    case menuType.string:
      return "string";
    case menuType.int:
      return "int";
    case menuType.hex:
      return "hex";
    case menuType.comment:
      return "comment";
    default:
      return item.type === "comment" ? "comment" : "other";
  }
}

function hasRenderedDescendant(items: Menu[] | undefined, choiceChildren: Set<string>): boolean {
  if (!items || items.length === 0) {
    return false;
  }
  for (const child of items) {
    if (child.name && choiceChildren.has(child.name) && child.type !== menuType.choice) {
      if (hasRenderedDescendant(child.children, choiceChildren)) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

export function buildRows(
  items: Menu[],
  level: number,
  _ancestors: string[],
  ancestorCollapsed: boolean,
  acc: DisplayRow[],
  choiceChildren: Set<string>,
  searchActive = false,
  pruneCollapsed = false
): void {
  if (pruneCollapsed && !searchActive && ancestorCollapsed) {
    return;
  }
  items.forEach((item, index) => {
    const isRootMainMenu = level === 0 && isMainMenu(item);
    if (isRootMainMenu) {
      if (item.children && item.children.length > 0) {
        buildRows(
          item.children,
          level,
          EMPTY_ANCESTORS,
          ancestorCollapsed,
          acc,
          choiceChildren,
          searchActive,
          pruneCollapsed
        );
      }
      return;
    }

    if (item.name && choiceChildren.has(item.name) && item.type !== menuType.choice) {

      if (item.children && item.children.length > 0) {
        buildRows(
          item.children,
          level,
          EMPTY_ANCESTORS,
          ancestorCollapsed,
          acc,
          choiceChildren,
          searchActive,
          pruneCollapsed
        );
      }
      return;
    }

    const id = item.id || `${item.name || "config"}-${level}-${index}`;
    const type = getRowType(item);

    const collapsed =
      type === "menu" && !searchActive ? getInitialCollapsedState(item) : false;
    const hidden = ancestorCollapsed;

    const row: DisplayRow = {
      id,
      item,
      level,
      type,
      ancestors: EMPTY_ANCESTORS,
      collapsed,
      hidden,
      hasChildren: false,
    };
    acc.push(row);

    const children = item.children;
    if (pruneCollapsed && !searchActive && type === "menu" && collapsed) {
      row.hasChildren = hasRenderedDescendant(children, choiceChildren);
      return;
    }

    const beforeChildrenLength = acc.length;
    const nextAncestorCollapsed = ancestorCollapsed || (type === "menu" ? collapsed : false);

    if (children && children.length > 0) {
      if (type === "menu") {
        buildRows(
          children,
          level + 1,
          EMPTY_ANCESTORS,
          nextAncestorCollapsed,
          acc,
          choiceChildren,
          searchActive,
          pruneCollapsed
        );
      } else {

        const childLevel =
          type === "choice" || (!item.isImplicitContainer && item.shouldIndentChildren)
            ? level + 1
            : level;
        buildRows(
          children,
          childLevel,
          EMPTY_ANCESTORS,
          ancestorCollapsed,
          acc,
          choiceChildren,
          searchActive,
          pruneCollapsed
        );
      }
    }

    if (type === "menu") {
      row.hasChildren = acc.length > beforeChildrenLength;
    }
  });
}

export function collectChoiceChildNames(items: Menu[], set: Set<string> = new Set()): Set<string> {
  items.forEach(item => {
    if (item.type === menuType.choice && item.children) {
      item.children.forEach(child => {
        if (child.name) {
          set.add(child.name);
        }
      });
    }
    if (item.children && item.children.length > 0) {
      collectChoiceChildNames(item.children, set);
    }
  });
  return set;
}

function isImplicitContainerNode(item: Menu): boolean {
  return (
    item.isImplicitContainer === true &&
    item.isContainerVisible === true &&
    item.isVisible === false
  );
}

function hasVisibleDescendant(items: Menu[] | undefined): boolean {
  if (!items || items.length === 0) {
    return false;
  }
  for (const item of items) {
    const rawChildren = item.children;
    const hasRawChildren = rawChildren !== undefined && rawChildren.length > 0;
    if (isImplicitContainerNode(item)) {
      if (hasRawChildren && hasVisibleDescendant(rawChildren)) {
        return true;
      }
      continue;
    }

    const isMainMenuItem = item.isMainMenu === true;
    const isVisible = item.isVisible !== false;
    const isContainer = item.isContainerVisible === true;

    if (hasRawChildren) {
      if (!isVisible && !isContainer && !isMainMenuItem) {
        continue;
      }
      if (!isVisible && !isMainMenuItem) {
        if (hasVisibleDescendant(rawChildren)) {
          return true;
        }
        continue;
      }
      return true;
    }

    if (isVisible) {
      return true;
    }
  }
  return false;
}

function hasVisibleRenderedDescendant(
  items: Menu[] | undefined,
  inChoiceDirectChildren: boolean
): boolean {
  if (!items || items.length === 0) {
    return false;
  }
  for (const item of items) {
    const rawChildren = item.children;
    const hasRawChildren = rawChildren !== undefined && rawChildren.length > 0;
    if (isImplicitContainerNode(item)) {
      if (hasRawChildren && hasVisibleRenderedDescendant(rawChildren, inChoiceDirectChildren)) {
        return true;
      }
      continue;
    }

    const isMainMenuItem = item.isMainMenu === true;
    const isVisible = item.isVisible !== false;
    const isContainer = item.isContainerVisible === true;

    if (hasRawChildren) {
      if (!isVisible && !isContainer && !isMainMenuItem) {
        continue;
      }
      if (!isVisible && !isMainMenuItem && !hasVisibleDescendant(rawChildren)) {
        continue;
      }
    } else if (!isVisible) {
      continue;
    }

    if (inChoiceDirectChildren && item.name && item.type !== menuType.choice) {
      if (hasRawChildren && hasVisibleRenderedDescendant(rawChildren, false)) {
        return true;
      }
      continue;
    }

    return true;
  }
  return false;
}

function collectVisibleChoiceDirectChildren(items: Menu[], out: Menu[]): void {
  for (const item of items) {
    const rawChildren = item.children;
    const hasRawChildren = rawChildren !== undefined && rawChildren.length > 0;
    if (isImplicitContainerNode(item)) {
      if (hasRawChildren) {
        collectVisibleChoiceDirectChildren(rawChildren, out);
      }
      continue;
    }
    const isMainMenuItem = item.isMainMenu === true;
    const isVisible = item.isVisible !== false;
    const isContainer = item.isContainerVisible === true;
    if (hasRawChildren) {
      if (!isVisible && !isContainer && !isMainMenuItem) {
        continue;
      }
      if (!isVisible && !isMainMenuItem && !hasVisibleDescendant(rawChildren)) {
        continue;
      }
      out.push(item);
      continue;
    }
    if (isVisible) {
      out.push(item);
    }
  }
}

function visitUnfilteredRows(
  items: Menu[],
  level: number,
  acc: DisplayRow[],
  inChoiceDirectChildren: boolean
): void {
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const rawChildren = item.children;
    const hasRawChildren = rawChildren !== undefined && rawChildren.length > 0;

    if (isImplicitContainerNode(item)) {
      if (hasRawChildren) {
        visitUnfilteredRows(rawChildren, level, acc, inChoiceDirectChildren);
      }
      continue;
    }

    const isMainMenuItem = item.isMainMenu === true;
    const isVisible = item.isVisible !== false;
    const isContainer = item.isContainerVisible === true;

    if (hasRawChildren) {
      if (!isVisible && !isContainer && !isMainMenuItem) {
        continue;
      }
      if (!isVisible && !isMainMenuItem && !hasVisibleDescendant(rawChildren)) {
        continue;
      }
    } else if (!isVisible) {
      continue;
    }

    const isRootMainMenu = level === 0 && isMainMenu(item);
    if (isRootMainMenu) {
      if (hasRawChildren) {
        visitUnfilteredRows(rawChildren, level, acc, false);
      }
      continue;
    }

    if (inChoiceDirectChildren && item.name && item.type !== menuType.choice) {
      if (hasRawChildren) {
        visitUnfilteredRows(rawChildren, level, acc, false);
      }
      continue;
    }

    const id = item.id || `${item.name || "config"}-${level}-${index}`;
    const type = getRowType(item);
    const collapsed = type === "menu" ? getInitialCollapsedState(item) : false;

    let rowItem = item;
    if (type === "choice" && hasRawChildren) {
      const visibleOptions: Menu[] = [];
      collectVisibleChoiceDirectChildren(rawChildren, visibleOptions);
      const unchanged =
        visibleOptions.length === rawChildren.length &&
        visibleOptions.every((child, i) => child === rawChildren[i]);
      if (!unchanged) {
        rowItem = withFilteredChildren(item, visibleOptions);
      }
    }

    const row: DisplayRow = {
      id,
      item: rowItem,
      level,
      type,
      ancestors: EMPTY_ANCESTORS,
      collapsed,
      hidden: false,
      hasChildren: false,
    };
    acc.push(row);

    if (type === "menu" && collapsed) {
      row.hasChildren = hasVisibleRenderedDescendant(rawChildren, false);
      continue;
    }

    if (hasRawChildren) {
      const beforeChildrenLength = acc.length;
      if (type === "menu") {
        visitUnfilteredRows(rawChildren, level + 1, acc, false);
        row.hasChildren = acc.length > beforeChildrenLength;
      } else {
        const childLevel =
          type === "choice" || (!item.isImplicitContainer && item.shouldIndentChildren)
            ? level + 1
            : level;
        visitUnfilteredRows(rawChildren, childLevel, acc, type === "choice");
      }
    }
  }
}

export function buildDisplayRowsDirectly(
  items: Menu[],
  searchKeyword = ""
): DisplayRow[] {
  if (!isSearchActive(searchKeyword)) {
    const acc: DisplayRow[] = [];
    visitUnfilteredRows(items, 0, acc, false);
    return acc;
  }

  const visibleTree = filterItemsByVisibility(items);
  const filteredTree = filterItems(visibleTree, normalizeSearchKeyword(searchKeyword));
  const choiceChildNames = collectChoiceChildNames(visibleTree);
  const acc: DisplayRow[] = [];
  buildRows(filteredTree, 0, [], false, acc, choiceChildNames, true, true);
  return acc;
}
