import { Menu } from "./Menu";
import type { RangeBound } from "./rangeBounds";
import {
  getInitialCollapsedState,
  isMainMenuNode,
  isMenuOrMenuconfigNode,
} from "../views/webview/themes/shared/collapseState";

export interface MenuInitialPayload {
  id: string;
  name: string;
  title: string;
  type: Menu["type"];
  value: any;
  children: MenuInitialPayload[];
  isVisible?: boolean;
  isCollapsed?: boolean;
  isMenuconfig?: boolean;
  hasPrompt?: boolean;

  range?: RangeBound[];
  select?: string[];
  selectedBy?: string[];
  isReadonly?: boolean;
  readonlyReason?: string;
  isImplicitContainer?: boolean;
  isContainerVisible?: boolean;
  allowedTristateValues?: Array<"n" | "m" | "y">;
  autoSelectedValue?: boolean | 'y' | 'm';
  autoImpliedValue?: "y" | "m" | boolean;
  isMainMenu?: boolean;
  indentLevel?: number;
  shouldIndentChildren?: boolean;
  isOptional?: boolean;
  choiceType?: Menu["choiceType"];
}

export interface MenuDetailPayload {
  help?: string;
  prompt?: string;
  directDepExpr?: string;
  directDepValue?: string;
  sourceFile?: string;
  sourceFiles?: string[];
  linenr?: number;
  menuPath?: string;
  dependsOn?: string;
  defaults?: Array<{ value: any; condition?: string }>;
  selectInfo?: string;
  selectedByInfo?: string;
  implyInfo?: string;
}

export interface MenuChunkTask {
  parentId: string;
  children: MenuInitialPayload[];
}

export interface PlannedMenuChunk {
  parentId: string;
  children: Menu[];
}

function normalizePositiveInt(size: number, fallback: number): number {
  const normalized = Math.floor(size);
  return Number.isFinite(normalized) && normalized >= 1 ? normalized : fallback;
}

export function groupChunkTasksForBatches<T>(
  tasks: T[],
  batchSize: number
): T[][] {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return [];
  }

  const normalizedBatchSize = normalizePositiveInt(batchSize, 16);
  const grouped: T[][] = [];
  for (let i = 0; i < tasks.length; i += normalizedBatchSize) {
    grouped.push(tasks.slice(i, i + normalizedBatchSize));
  }
  return grouped;
}

export interface ToInitialPayloadOptions {

  readonlyArrays?: boolean;

  defaultCollapseMenus?: boolean;
}

function toInitialPayload(
  menu: Menu,
  children: MenuInitialPayload[] = [],
  options?: ToInitialPayloadOptions
): MenuInitialPayload {
  const copyArrays = !options?.readonlyArrays;
  const isCollapsed =
    options?.defaultCollapseMenus && menu.type === "menu"
      ? true
      : menu.isCollapsed;
  return {
    id: menu.id,
    name: menu.name,
    title: menu.title,
    type: menu.type,
    value: menu.value,
    children,
    isVisible: menu.isVisible,
    isCollapsed,
    isMenuconfig: menu.isMenuconfig,
    hasPrompt: menu.hasPrompt,
    range: menu.range ? (copyArrays ? [...menu.range] : menu.range) : undefined,
    select: menu.select ? (copyArrays ? [...menu.select] : menu.select) : undefined,
    selectedBy: menu.selectedBy ? (copyArrays ? [...menu.selectedBy] : menu.selectedBy) : undefined,
    isReadonly: menu.isReadonly,
    readonlyReason: menu.readonlyReason,
    isImplicitContainer: menu.isImplicitContainer,
    isContainerVisible: menu.isContainerVisible,
    allowedTristateValues: menu.allowedTristateValues
      ? (copyArrays ? [...menu.allowedTristateValues] : menu.allowedTristateValues)
      : undefined,
    autoSelectedValue: menu.autoSelectedValue,
    autoImpliedValue: menu.autoImpliedValue,
    isMainMenu: menu.isMainMenu,
    indentLevel: menu.indentLevel,
    shouldIndentChildren: menu.shouldIndentChildren,
    isOptional: menu.isOptional,
    choiceType: menu.choiceType,
  };
}

export function createInitialTransferMenus(menus: Menu[]): MenuInitialPayload[] {
  const convert = (menu: Menu): MenuInitialPayload => {
    const children = (menu.children || []).map((child) => convert(child));
    return toInitialPayload(menu, children);
  };
  return menus.map((menu) => convert(menu));
}

export function createMenuDetailPayload(menu: Menu): MenuDetailPayload {
  return {
    help: menu.help,
    prompt: menu.prompt,
    directDepExpr: menu.directDepExpr,
    directDepValue: menu.directDepValue,
    sourceFile: menu.sourceFile,
    sourceFiles: menu.sourceFiles ? [...menu.sourceFiles] : undefined,
    linenr: menu.linenr,
    menuPath: menu.menuPath,
    dependsOn: menu.dependsOn,
    defaults: menu.defaults ? menu.defaults.map((entry) => ({ ...entry })) : undefined,
    selectInfo: menu.selectInfo,
    selectedByInfo: menu.selectedByInfo,
    implyInfo: menu.implyInfo,
  };
}

export function splitMenusForChunkedTransfer(
  sourceMenus: Menu[],
  chunkSize: number
): { skeletonMenus: MenuInitialPayload[]; chunks: MenuChunkTask[] } {
  const { skeletonMenus, chunks } = planInitialMenuTransfer(sourceMenus, chunkSize);
  return { skeletonMenus, chunks: chunks.map((chunk) => serializeInitialMenuChunk(chunk)) };
}

function isInitiallyExpanded(menu: Menu, defaultCollapseMenus = false): boolean {
  if (isMainMenuNode(menu)) {
    return true;
  }
  if (menu.isVisible === false && menu.isContainerVisible !== true) {
    return false;
  }
  if (defaultCollapseMenus && menu.type === "menu") {
    return false;
  }
  return (menu.isVisible === false && menu.isImplicitContainer === true)
    || !isMenuOrMenuconfigNode(menu)
    || !getInitialCollapsedState(menu);
}

export function serializeInitialMenuChunk(
  chunk: PlannedMenuChunk,
  options?: ToInitialPayloadOptions
): MenuChunkTask {
  return {
    parentId: chunk.parentId,
    children: chunk.children.map((child) => toInitialPayload(child, [], options)),
  };
}

export function planInitialMenuTransfer(
  sourceMenus: Menu[],
  chunkSize: number,
  options?: ToInitialPayloadOptions
): { skeletonMenus: MenuInitialPayload[]; chunks: PlannedMenuChunk[]; priorityChunkCount: number } {
  const normalizedChunkSize = normalizePositiveInt(chunkSize, 20);
  const chunks: PlannedMenuChunk[] = [];
  const skeletonMenus = sourceMenus.map((menu) => toInitialPayload(menu, [], options));
  const expandedQueue: Menu[] = [];
  const collapsedQueue: Menu[] = [];

  const defaultCollapseMenus = options?.defaultCollapseMenus === true;
  for (const menu of sourceMenus) {
    if (!menu || !menu.id) {
      continue;
    }
    const queue = isInitiallyExpanded(menu, defaultCollapseMenus) ? expandedQueue : collapsedQueue;
    queue.push(menu);
  }

  const appendParentChunks = (parentMenu: Menu, targetQueueForChildren: "split" | "collapsedOnly"): void => {
    const children = parentMenu.children || [];
    if (children.length === 0) {
      return;
    }

    if (children.length <= normalizedChunkSize) {
      chunks.push({
        parentId: parentMenu.id,
        children,
      });
    } else {
      for (let i = 0; i < children.length; i += normalizedChunkSize) {
        chunks.push({
          parentId: parentMenu.id,
          children: children.slice(i, i + normalizedChunkSize),
        });
      }
    }

    for (const child of children) {
      if (!child || !child.id || !child.children || child.children.length === 0) {
        continue;
      }
      if (targetQueueForChildren === "split" && isInitiallyExpanded(child, defaultCollapseMenus)) {
        expandedQueue.push(child);
      } else {
        collapsedQueue.push(child);
      }
    }
  };

  let expandedIndex = 0;
  while (expandedIndex < expandedQueue.length) {
    appendParentChunks(expandedQueue[expandedIndex++], "split");
  }

  const priorityChunkCount = chunks.length;
  let collapsedIndex = 0;
  while (collapsedIndex < collapsedQueue.length) {
    appendParentChunks(collapsedQueue[collapsedIndex++], "collapsedOnly");
  }

  return { skeletonMenus, chunks, priorityChunkCount };
}
