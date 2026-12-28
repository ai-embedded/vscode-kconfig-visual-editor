// Copyright 2025 Kconfig VSCode Extension Contributors
//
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

import { Menu } from "./Menu";

export class MenuNode {

    item: Menu | null = null;                       // Associated menu item (config/menuconfig/choice)
    prompt: [string, string] | null = null;         // [prompt text, condition]
    parent: MenuNode | null = null;                 // Parent node in the tree
    list: MenuNode | null = null;                   // First child node (linked list head)
    next: MenuNode | null = null;                   // Next sibling node
    dep: string | null = null;                      // Dependency condition expression (combined from all sources)
    explicit_dep: string | null = null;             // Explicit "depends on" from config definition (not from if blocks)
    if_dep: string | null = null;                   // Dependency from if blocks (only affects visibility, not menu structure)

    visibility: string | null = null;               // Visibility condition for menu nodes (propagated to child prompts)

    is_menuconfig: boolean = false;                 // Whether this is a menuconfig node
    node_type: 'if' | 'menu' | 'config' | 'choice' | 'menuconfig' | 'comment' | null = null;

    is_configdefault: boolean = false;

    configdefaults?: Array<{ value: unknown; condition?: string }>;

    filename: string | null = null;                 // Source file where this node was defined
    linenr: number = 0;                             // Line number in source file

    nextIndex?: number;

    private _tail: MenuNode | null = null;
    private _tailListHead: MenuNode | null = null;

    constructor() { /* intentionally empty */

    }

    invalidateChildTail(): void {
        this._tail = null;
        this._tailListHead = null;
    }

    addChild(child: MenuNode): void {
        child.parent = this;

        const head = this.list;
        if (!head) {

            this.list = child;
            this._tail = child;
            this._tailListHead = child;
            return;
        }

        let last = this._tail;
        if (!last || last.next !== null || last.parent !== this || this._tailListHead !== head) {
            last = head;
            while (last.next) {
                last = last.next;
            }
        }

        last.next = child;
        this._tail = child;
        this._tailListHead = head;
    }

    calculateIndent(): number {
        let indent = 0;
        let parent = this.parent;

        while (parent) {
            indent += parent.indentContribution();
            parent = parent.parent;
        }

        return indent;
    }

    indentContribution(): number {

        if (this.node_type === 'menuconfig' && !this.parent) {
            return 0;
        }

        if (this.node_type === 'menu' ||
            this.node_type === 'menuconfig' ||
            this.is_menuconfig ||
            this.node_type === 'choice' ||
            (this.node_type === 'config' && this.list !== null)) {
            return 1;
        }
        return 0;
    }

    shouldFlatten(): boolean {

        const isImplicitContainer = this.item &&
                                   this.item.isImplicitContainer === true;

        return this.list !== null &&
               this.prompt === null &&
               this.node_type !== 'choice' &&
               !isImplicitContainer;
    }

    isIfNode(): boolean {
        return this.item === null && this.node_type === 'if';
    }

    toString(): string {
        if (this.item) {
            return `MenuNode(${this.node_type}: ${this.item.name || this.item.title})`;
        } else if (this.node_type === 'if') {
            return `MenuNode(if: ${this.dep})`;
        } else {
            return `MenuNode(${this.node_type})`;
        }
    }
}
