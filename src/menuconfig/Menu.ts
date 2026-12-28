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

import type { RangeBound } from "./rangeBounds";

export enum menuType {
  string = "string",
  bool = "bool",
  tristate = "tristate",
  int = "int",
  choice = "choice",
  hex = "hex",
  menu = "menu",
  comment = "comment",
}

export interface Menu {
  children: Menu[];
  help: string;
  id: string;
  name: string;

  range: RangeBound[];

  ranges?: Array<{
    low: RangeBound;
    high: RangeBound;
    condition?: string;
    lowToken?: string;
    highToken?: string;
  }>;
  title: string;
  type: menuType;

  declaredTypeExplicitly?: boolean;
  isVisible: boolean;
  isCollapsed: boolean;
  value: any;
  dependsOn: string;

  promptCondition?: string;

  visibility?: string;
  isMenuconfig: boolean;

  hasPrompt: boolean;         // Whether this config has a prompt (determines base visibility according to Kconfig spec)

  select: string[];           // Configuration items to automatically select when this item is selected
  selectConditions?: { [target: string]: string }; // Conditions for each select statement (e.g., "select TARGET if CONDITION")
  selectedBy: string[];       // Configuration items that select this item

  isReadonly?: boolean;       // Whether this item is readonly due to being selected by others
  readonlyReason?: string;    // Explanation of why this item is readonly

  autoSelectedValue?: boolean | 'y' | 'm';
  autoSelectedPreviousValue?: boolean | string | number; // 记录被自动选择前的原始值
  autoSelectedPreviousWasDefault?: boolean; // 记录原值是否来自 default
  isDefaultValue?: boolean;    // Whether current值来自 default 语义（用于后续重算）

  sourceFiles?: string[];      // List of files included via source/rsource/osource/orsource directives
  sourceFile?: string;         // The file this menu was sourced from (if any)

  indentLevel?: number;        // Indentation level for UI display (0 = no indent, 1 = first level, etc.)

  shouldIndentChildren?: boolean; // True for implicit menus (config with children but not menuconfig), false for normal menus

  isImplicitContainer?: boolean; // True for configs that have no prompt but have visible children (like RT_USING_USER_MAIN)
  isContainerVisible?: boolean; // True if this item should act as a visible container for its children (even if the item itself is not visible)

  isOptional?: boolean;

  choiceType?: menuType.bool | menuType.tristate;

  defaults?: Array<{ value: any; condition?: string }>; // List of default values with optional conditions
  optionEnvVar?: string | null;
  optionDefconfigList?: boolean;
  optionModules?: boolean;
  optionAllnoconfigY?: boolean;
  implies?: string[];
  implyConditions?: { [target: string]: string };
  autoImpliedValue?: 'y' | 'm' | boolean;
  allowedTristateValues?: Array<'n' | 'm' | 'y'>;

  isMainMenu?: boolean;        // True when this menu represents the top-level mainmenu container

  linenr?: number;              // Line number where this config is defined
  menuPath?: string;            // Full menu path (e.g., "(Top) -> RT-Thread Kernel")
  directDepValue?: string;      // Evaluated value of direct dependencies (e.g., "=y")
  directDepExpr?: string;       // Direct dependency expression in readable format
  prompt?: string;              // Prompt text (usually same as title, but kept for compatibility)
  selectInfo?: string;          // Information about what this symbol selects
  selectedByInfo?: string;      // Information about what selects this symbol
  implyInfo?: string;           // Information about what this symbol implies
}
