/*
 * Copyright 2025 Kconfig VSCode Extension Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as path from "path";

import { menuType } from "./Menu";
import { formatRangeBound, parseSignedIntegerLiteral, RangeBound } from "./rangeBounds";
import { KCONFIG_SYMBOL_FIRST_CHAR_SRC, KCONFIG_SYMBOL_START_RE, KCONFIG_SYMBOL_WORD_CHARS_SRC, KCONFIG_VARIABLE_FIRST_CHAR_SRC, KCONFIG_VARIABLE_NAME_SRC } from "./symbolChars";
import { Logger } from "../logger/logger";

export interface KconfigVariableResolution {
    value: string;

    isExternal: boolean;

    externalValue?: string;
}

export function resolveKconfigVariableValue(
    varName: string,
    srctreeRoot: string,
    lookupInternal: ((_name: string) => string | undefined) | null,
    env: Record<string, string | undefined> = process.env
): KconfigVariableResolution | undefined {

    let externalCandidate: string | undefined;
    if (varName === "PKGS_DIR" || varName === "RTT_DIR" || varName === "RTT_ROOT") {
        const envOverride = (env[varName] || "").trim();
        if (envOverride) {
            return { value: envOverride, isExternal: true };
        }

        externalCandidate = "";
    }

    if (lookupInternal) {
        const internal = lookupInternal(varName);
        if (internal !== undefined) {
            if (externalCandidate !== undefined) {
                return { value: internal, isExternal: false, externalValue: externalCandidate };
            }
            return { value: internal, isExternal: false };
        }
    }

    if (varName === 'srctree' || varName === 'SRCTREE') {
        return { value: srctreeRoot, isExternal: true };
    }

    const envValue = env[varName];
    if (envValue !== undefined) {
        return { value: envValue, isExternal: true };
    }

    return undefined;
}

export function resolveSrctreeRoot(
    workspaceFolder: string,
    mainKconfigFile: string,
    env: Record<string, string | undefined> = process.env
): string {
    const srctreeEnv = env.srctree || env.SRCTREE;
    if (srctreeEnv) {
        return path.isAbsolute(srctreeEnv)
            ? srctreeEnv
            : path.resolve(workspaceFolder, srctreeEnv);
    }
    return path.dirname(mainKconfigFile);
}

const KCONFIG_UNESCAPE_RE = /\\(.)/g;

export function unescapeKconfigString(value: string): string {
    if (value.indexOf('\\') === -1) {
        return value;
    }
    return value.replace(KCONFIG_UNESCAPE_RE, '$1');
}

const EXPANDVARS_RE = /\$(\w+|\{[^}]*\})/g;

export function expandStringLiteralEnvVars(
    text: string,
    lookupEnv: (_name: string) => string | undefined,
    unameRelease: string
): string {
    if (text.indexOf('$') === -1) {
        return text;
    }
    const replaced = text.indexOf('$UNAME_RELEASE') !== -1
        ? text.split('$UNAME_RELEASE').join(unameRelease)
        : text;
    if (replaced.indexOf('$') === -1) {
        return replaced;
    }
    return replaced.replace(EXPANDVARS_RE, (match: string, group: string): string => {
        const name = group.startsWith('{') ? group.slice(1, -1) : group;
        const value = lookupEnv(name);
        return value === undefined ? match : value;
    });
}

const RANGE_OPERAND_SRC =
    `([+-]?0[xX][0-9a-fA-F]+|[+-]?\\d+|[${KCONFIG_SYMBOL_FIRST_CHAR_SRC}][${KCONFIG_SYMBOL_WORD_CHARS_SRC}]*)`;
const RANGE_LINE_RE = new RegExp(`^range\\s+${RANGE_OPERAND_SRC}\\s+${RANGE_OPERAND_SRC}(?=\\s|$)`);
const HEX_LITERAL_RE = /^[+-]?0[xX][0-9a-fA-F]+$/;
const DEC_LITERAL_RE = /^[+-]?\d+$/;

export interface ParsedRangeLine {

    lowToken: string;

    highToken: string;

    condition?: string;
}

export function rangeBaseForType(type: menuType): 0 | 10 | 16 {
    if (type === menuType.hex) {
        return 16;
    }
    if (type === menuType.int) {
        return 10;
    }

    return 0;
}

function rangeOperandRadix(token: string, base: 0 | 10 | 16): 10 | 16 | null {
    if (HEX_LITERAL_RE.test(token)) {
        return 16;
    }
    if (DEC_LITERAL_RE.test(token)) {
        return base === 16 ? 16 : 10;
    }
    return null;
}

function parseRangeOperand(token: string, base: 0 | 10 | 16): bigint | null {
    const radix = rangeOperandRadix(token, base);
    return radix === null ? null : parseSignedIntegerLiteral(token, radix);
}

export function parseRangeLine(line: string, symbolName: string): ParsedRangeLine | null {
    const match = line.match(RANGE_LINE_RE);
    if (!match) {
        Logger.warn(() => `[RANGE_PARSER] ${symbolName || '<anonymous>'}: malformed range property ignored: "${line}"`);
        return null;
    }

    let condition: string | undefined;
    const tail = stripTrailingComment(line.substring(match[0].length).trim());
    const ifMatch = /^if\s+(.+)$/.exec(tail);
    if (ifMatch) {
        condition = ifMatch[1].trim();
    }

    return { lowToken: match[1], highToken: match[2], condition };
}

export function resolveRangeBounds(
    parsed: ParsedRangeLine,
    type: menuType,
    symbolName: string
): { low: RangeBound; high: RangeBound } | null {
    const base = rangeBaseForType(type);
    const low = parseRangeOperand(parsed.lowToken, base);
    const high = parseRangeOperand(parsed.highToken, base);
    if (low === null || high === null) {
        Logger.warn(() =>
            `[RANGE_PARSER] ${symbolName || '<anonymous>'}: symbolic range bounds are not supported yet, ` +
            `"range ${parsed.lowToken} ${parsed.highToken}" is ignored (no range constraint will be enforced)`);
        return null;
    }
    if (base === 10 && (HEX_LITERAL_RE.test(parsed.lowToken) || HEX_LITERAL_RE.test(parsed.highToken))) {
        Logger.warn(() =>
            `[RANGE_PARSER] ${symbolName || '<anonymous>'}: the int symbol has a non-int range ` +
            `"range ${parsed.lowToken} ${parsed.highToken}"; the 0x-prefixed bounds are read as ` +
            `hexadecimal (Kconfiglib would evaluate this range as [0, 0])`);
    }

    return {
        low: formatRangeBound(low, rangeOperandRadix(parsed.lowToken, base) ?? 10),
        high: formatRangeBound(high, rangeOperandRadix(parsed.highToken, base) ?? 10),
    };
}

function continuationTrimLength(line: string): number {
    const len = line.length;
    if (len === 0) {
        return 0;
    }
    const last = line.charCodeAt(len - 1);
    if (last === 92) { // '\\'
        return 1;
    }
    if (last === 13 && len >= 2 && line.charCodeAt(len - 2) === 92) { // '\\\r'
        return 2;
    }
    return 0;
}

const COMMAND_KEYWORD_CHAR_TABLE = new Uint8Array(128);
for (let c = 65; c <= 90; c++) { COMMAND_KEYWORD_CHAR_TABLE[c] = 1; } // A-Z
for (let c = 97; c <= 122; c++) { COMMAND_KEYWORD_CHAR_TABLE[c] = 1; } // a-z
for (let c = 48; c <= 57; c++) { COMMAND_KEYWORD_CHAR_TABLE[c] = 1; } // 0-9
COMMAND_KEYWORD_CHAR_TABLE[95] = 1; // _
COMMAND_KEYWORD_CHAR_TABLE[36] = 1; // $
COMMAND_KEYWORD_CHAR_TABLE[45] = 1; // -

export function kconfigCommandKeyword(trimmedLine: string): string | null {
    const len = trimmedLine.length;
    let i = 0;
    while (i < len) {
        const code = trimmedLine.charCodeAt(i);
        if (code < 128 && COMMAND_KEYWORD_CHAR_TABLE[code] === 1) {
            i++;
        } else {
            break;
        }
    }
    return i === 0 ? null : (i === len ? trimmedLine : trimmedLine.slice(0, i));
}

export function commandArgument(trimmedLine: string, keyword: string): string {
    return trimmedLine.slice(keyword.length).trim();
}

export const BLOCK_CONSTRUCT_KEYWORDS: ReadonlySet<string> = new Set([
    'mainmenu', 'config', 'menuconfig', 'menu', 'if', 'comment', 'choice',
    'source', 'rsource', 'osource', 'orsource',

    'gsource', 'grsource',

    'configdefault',
]);

export const CONFIGDEFAULT_KEYWORD = 'configdefault';

export const SOURCE_KEYWORDS: ReadonlySet<string> = new Set([
    'source', 'rsource', 'osource', 'orsource', 'gsource', 'grsource',
]);

export const END_KEYWORDS: ReadonlySet<string> = new Set(['endif', 'endmenu', 'endchoice']);

export const HELP_KEYWORDS: ReadonlySet<string> = new Set(['help', '---help---']);

const ASSIGNMENT_RE = new RegExp(
    `^([${KCONFIG_VARIABLE_FIRST_CHAR_SRC}][${KCONFIG_VARIABLE_NAME_SRC}]*)` +
    `\\s*(:=|\\+=|=)\\s*(.*)$`
);

export interface ParsedAssignment {
    name: string;
    operator: ':=' | '+=' | '=';

    value: string;
}

export function tryParseAssignment(trimmedLine: string): ParsedAssignment | null {
    if (trimmedLine.indexOf('=') === -1) {
        return null;
    }
    const match = ASSIGNMENT_RE.exec(trimmedLine);
    if (!match) {
        return null;
    }
    return {
        name: match[1],
        operator: match[2] as ':=' | '+=' | '=',
        value: match[3].trim(),
    };
}

export function stripTrailingComment(text: string): string {
    const hash = text.indexOf('#');
    if (hash === -1) {
        return text;
    }

    let quote: string | null = null;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\\') {
            i++;
            continue;
        }
        if (quote !== null) {
            if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '#') {
            return text.slice(0, i).trim();
        }
    }
    return text;
}

export interface KconfigHelpBlock {

    start: number;

    end: number;
}

function expandTabs(line: string, tabWidth: number): string {
    let tab = line.indexOf('\t');
    if (tab === -1) {
        return line;
    }
    let out = '';
    let start = 0;
    while (tab !== -1) {
        out += line.slice(start, tab);
        out += ' '.repeat(tabWidth - (out.length % tabWidth));
        start = tab + 1;
        tab = line.indexOf('\t', start);
    }
    return out + line.slice(start);
}

const HELP_TAB_WIDTH = 8;

function isHelpWhitespaceCode(code: number): boolean {
    return code === 32
        || code === 9
        || (code >= 10 && code <= 13)
        || code === 0x00a0
        || code === 0xfeff
        || (code > 127 && /\s/.test(String.fromCharCode(code)));
}

function helpIndent(line: string): number {
    let column = 0;
    let i = 0;
    for (; i < line.length; i++) {
        const code = line.charCodeAt(i);
        if (code === 32) {
            column += 1;
        } else if (code === 9) {
            column += HELP_TAB_WIDTH - (column % HELP_TAB_WIDTH);
        } else if (isHelpWhitespaceCode(code)) {
            column += 1;
        } else {
            break;
        }
    }
    if (i === line.length) {
        return -1;
    }
    return column;
}

export function findHelpBlock(
    lines: string[],
    helpLineIndex: number,
    emptyHelpWarnLocation?: string
): KconfigHelpBlock {
    let i = helpLineIndex + 1;
    let baseIndent = -1;
    let start = -1;

    while (i < lines.length) {
        baseIndent = helpIndent(lines[i]);
        if (baseIndent >= 0) {
            start = i;
            i++;
            break;
        }
        i++;
    }

    if (baseIndent < 0) {

        return { start: -1, end: i };
    }

    if (baseIndent === 0) {

        if (emptyHelpWarnLocation) {
            Logger.warn(() =>
                `[HELP_PARSER] ${emptyHelpWarnLocation}: has 'help' but empty help text ` +
                `(the next line starts at column 0); it is handed back to the statement parser`);
        }
        return { start: -1, end: start };
    }

    while (i < lines.length) {
        const indent = helpIndent(lines[i]);
        if (indent >= 0 && indent < baseIndent) {
            break;
        }
        i++;
    }

    return { start, end: i };
}

export function extractHelpText(lines: string[], block: KconfigHelpBlock): string {
    if (block.start < 0) {
        return '';
    }

    const first = expandTabs(lines[block.start], HELP_TAB_WIDTH);
    const indent = first.length - first.trimStart().length;

    const body: string[] = [first.slice(indent)];
    for (let i = block.start + 1; i < block.end; i++) {
        const line = lines[i];
        if (!line.trim()) {

            body.push('');
            continue;
        }
        body.push(expandTabs(line, HELP_TAB_WIDTH).slice(indent));
    }

    return body.join('\n').replace(/\s+$/, '');
}

export function normalizeLineContinuations(rawLines: string[]): string[] {

    let hasContinuation = false;
    for (let i = 0; i < rawLines.length; i++) {
        if (continuationTrimLength(rawLines[i]) !== 0) {
            hasContinuation = true;
            break;
        }
    }
    if (!hasContinuation) {
        return rawLines;
    }

    const lines = rawLines.slice();
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (line.includes('help') && HELP_KEYWORDS.has(kconfigCommandKeyword(line.trim()) ?? '')) {
            const block = findHelpBlock(lines, i);
            i = block.end > i ? block.end : i + 1;
            continue;
        }

        const trimLen = continuationTrimLength(line);
        if (trimLen === 0) {
            i++;
            continue;
        }

        let merged = line.slice(0, line.length - trimLen);
        let j = i + 1;
        while (j < lines.length) {
            const next = lines[j];
            lines[j] = '';
            j++;
            const nextTrimLen = continuationTrimLength(next);
            if (nextTrimLen !== 0) {
                merged += next.slice(0, next.length - nextTrimLen);
                continue;
            }
            merged += next;
            break;
        }

        lines[i] = merged;
        i = j;
    }

    return lines;
}

export const DEF_KEYWORD_TO_TYPE: Readonly<Record<string, menuType>> = {
    def_bool: menuType.bool,
    def_tristate: menuType.tristate,
    def_int: menuType.int,
    def_hex: menuType.hex,
    def_string: menuType.string,
};

export const TYPE_KEYWORD_TO_TYPE: Readonly<Record<string, menuType>> = {
    bool: menuType.bool,
    boolean: menuType.bool,
    tristate: menuType.tristate,
    string: menuType.string,
    int: menuType.int,
    hex: menuType.hex,
};

const SYMBOL_NAME_RE = KCONFIG_SYMBOL_START_RE;

export function* iterateMacros(s: string): Generator<string> {
    let i = 0;
    while (i < s.length) {
        if (s[i] === "$" && s[i + 1] === "(") {
            let depth = 0;
            let j = i + 1;
            for (; j < s.length; j++) {
                if (s[j] === "(") {
                    depth++;
                } else if (s[j] === ")") {
                    depth--;
                    if (depth === 0) {
                        break;
                    }
                }
            }
            if (j >= s.length) {

                return;
            }
            yield s.slice(i, j + 1);
            i = j + 1;
        } else {
            i++;
        }
    }
}

export function expandMacroText(
    text: string,
    expandMacro: (inner: string) => string,
    maxPasses = 20
): string {
    if (!text.includes("$(")) {
        return text;
    }
    let current = text;
    for (let pass = 0; pass < maxPasses; pass++) {
        let pos = current.indexOf("$(");
        if (pos === -1) {
            break;
        }
        let rebuilt = "";
        let cursor = 0;
        while (pos !== -1) {
            let depth = 0;
            let j = pos + 1;
            for (; j < current.length; j++) {
                const ch = current[j];
                if (ch === "(") {
                    depth++;
                } else if (ch === ")") {
                    depth--;
                    if (depth === 0) {
                        break;
                    }
                }
            }
            if (j >= current.length) {

                break;
            }
            rebuilt += current.slice(cursor, pos);
            rebuilt += expandMacro(current.slice(pos + 2, j));
            cursor = j + 1;
            pos = current.indexOf("$(", cursor);
        }
        rebuilt += current.slice(cursor);
        if (rebuilt === current) {

            break;
        }
        current = rebuilt;
    }
    return current;
}

export function splitMacroArgs(inner: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (ch === "(") {
            depth++;
        } else if (ch === ")") {
            depth--;
        } else if (ch === "," && depth === 0) {
            parts.push(inner.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(inner.slice(start));
    return parts;
}

export function extractSymbolNameWithExpansion(
    argument: string,
    expandMacro: (inner: string) => string
): string | null {

    let current = argument.trim();
    if (current.length >= 2
        && (current[0] === '"' || current[0] === "'")
        && current[current.length - 1] === current[0]) {
        current = current.slice(1, -1);
    }

    if (!current.includes("$(")) {
        return /[$(){}]/.test(current) ? null : extractSymbolName(current);
    }

    current = expandMacroText(current, expandMacro);

    const name = current.trim();
    if (!name) {
        return null;
    }

    if (/[$(){}]/.test(name)) {
        return null;
    }
    return extractSymbolName(name);
}

export function extractSymbolName(argument: string): string | null {
    const match = SYMBOL_NAME_RE.exec(argument);
    return match ? match[0] : null;
}

let cachedShieldListRaw: string | undefined;
let cachedShieldListSet: Set<string> | undefined;

type BuiltinMacroFn = (args: string[], env: Record<string, string | undefined>) => string;

function dtDefault(value: string, minArgs: number, maxArgs: number): BuiltinMacroFn {
    return (args) => (args.length >= minArgs && args.length <= maxArgs ? value : '');
}

const DT_NO_EDT_DEFAULTS: Record<string, BuiltinMacroFn> = {

    dt_has_compat: dtDefault('n', 1, 1),
    dt_compat_enabled: dtDefault('n', 1, 1),
    dt_compat_on_bus: dtDefault('n', 2, 2),
    dt_class_enabled: dtDefault('n', 1, 1),
    dt_compat_all_has_prop: dtDefault('n', 2, 3),
    dt_compat_any_has_prop: dtDefault('n', 2, 3),
    dt_compat_any_not_has_prop: dtDefault('n', 2, 2),
    dt_chosen_enabled: dtDefault('n', 1, 1),
    dt_chosen_path: dtDefault('n', 1, 1),
    dt_chosen_has_compat: dtDefault('n', 2, 2),
    dt_path_enabled: dtDefault('n', 1, 1),
    dt_alias_enabled: dtDefault('n', 1, 1),
    dt_nodelabel_exists: dtDefault('n', 1, 1),
    dt_nodelabel_enabled: dtDefault('n', 1, 1),
    dt_nodelabel_enabled_with_compat: dtDefault('n', 2, 2),
    dt_node_bool_prop: dtDefault('n', 2, 2),
    dt_nodelabel_bool_prop: dtDefault('n', 2, 2),
    dt_chosen_bool_prop: dtDefault('n', 2, 2),
    dt_node_has_prop: dtDefault('n', 2, 2),
    dt_nodelabel_has_prop: dtDefault('n', 2, 2),
    dt_node_str_prop_equals: dtDefault('n', 3, 3),
    dt_nodelabel_has_compat: dtDefault('n', 2, 2),
    dt_node_has_compat: dtDefault('n', 2, 2),
    dt_nodelabel_array_prop_has_val: dtDefault('n', 3, 3),
    dt_node_array_prop_has_val: dtDefault('n', 3, 3),
    dt_gpio_hogs_enabled: dtDefault('n', 0, 0),

    dt_compat_enabled_num: dtDefault('0', 1, 1),
    dt_chosen_reg_addr_int: dtDefault('0', 1, 3),
    dt_chosen_reg_size_int: dtDefault('0', 1, 3),
    dt_node_reg_addr_int: dtDefault('0', 1, 3),
    dt_node_reg_size_int: dtDefault('0', 1, 3),
    dt_nodelabel_reg_addr_int: dtDefault('0', 1, 3),
    dt_nodelabel_reg_size_int: dtDefault('0', 1, 3),
    dt_nodelabel_int_prop: dtDefault('0', 2, 2),
    dt_node_int_prop_int: dtDefault('0', 2, 3),
    dt_node_int_prop_hex: dtDefault('0', 2, 3),
    dt_node_array_prop_int: dtDefault('0', 3, 4),
    dt_node_array_prop_hex: dtDefault('0', 3, 4),
    dt_node_ph_array_prop_int: dtDefault('0', 4, 5),
    dt_node_ph_array_prop_hex: dtDefault('0', 4, 5),
    dt_chosen_partition_addr_int: dtDefault('0', 1, 3),
    dt_highest_controller_irq_number: dtDefault('0', 2, 2),

    dt_chosen_reg_addr_hex: dtDefault('0x0', 1, 3),
    dt_chosen_reg_size_hex: dtDefault('0x0', 1, 3),
    dt_node_reg_addr_hex: dtDefault('0x0', 1, 3),
    dt_node_reg_addr_by_name_hex: dtDefault('0x0', 2, 3),
    dt_node_reg_size_hex: dtDefault('0x0', 1, 3),
    dt_nodelabel_reg_addr_hex: dtDefault('0x0', 1, 3),
    dt_nodelabel_reg_size_hex: dtDefault('0x0', 1, 3),
    dt_chosen_partition_addr_hex: dtDefault('0x0', 1, 3),

    dt_chosen_label: dtDefault('', 1, 1),
    dt_node_ph_prop_path: dtDefault('', 2, 2),
    dt_nodelabel_path: dtDefault('', 1, 1),
    dt_node_parent: dtDefault('', 1, 1),
    dt_partition_mtd: dtDefault('', 1, 1),
};

export const KCONFIG_BUILTIN_FUNCTIONS: Readonly<Record<string, BuiltinMacroFn>> = {

    info: () => '',
    'error-if': () => '',
    'warning-if': () => '',

    filename: () => '',
    lineno: () => '',

    shell: () => '',

    normalize_upper: (args) => {
        if (args.length !== 1) { return ''; }
        return args[0].replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase();
    },
    shields_list_contains: (args, env) => {
        if (args.length !== 1) { return ''; }
        const list = env.SHIELD_AS_LIST;
        if (list === undefined) { return 'n'; }
        if (list !== cachedShieldListRaw || !cachedShieldListSet) {
            cachedShieldListRaw = list;
            cachedShieldListSet = new Set(list.split(';'));
        }
        return cachedShieldListSet.has(args[0]) ? 'y' : 'n';
    },
    substring: (args) => {
        if (args.length < 2 || args.length > 3) { return ''; }
        const start = Number.parseInt(args[1], 10);
        if (Number.isNaN(start)) { return ''; }
        if (args.length === 3) {
            const stop = Number.parseInt(args[2], 10);
            if (Number.isNaN(stop)) { return ''; }
            return args[0].slice(start, stop);
        }
        return args[0].slice(start);
    },
    add: (args) => arithFn(args, 'add'),
    sub: (args) => arithFn(args, 'sub'),
    mul: (args) => arithFn(args, 'mul'),
    div: (args) => arithFn(args, 'div'),
    mod: (args) => arithFn(args, 'mod'),
    max: (args) => arithFn(args, 'max'),
    min: (args) => arithFn(args, 'min'),
    inc: (args) => incDecFn(args, 'inc'),
    dec: (args) => incDecFn(args, 'dec'),
    ...DT_NO_EDT_DEFAULTS,
};

function arithOperands(args: string[]): number[] {
    const source = args.length > 1 ? args : (args[0] ?? '').split(',');
    return source.map((a) => Number.parseInt(a.trim(), 10));
}

function arithFn(args: string[], op: 'add' | 'sub' | 'mul' | 'div' | 'mod' | 'max' | 'min'): string {
    if (args.length < 1 || args.length > 255) { return ''; }
    const nums = arithOperands(args);
    if (nums.length === 0 || nums.some(Number.isNaN)) { return ''; }

    const reduce = {
        add: (a: number, b: number) => a + b,
        sub: (a: number, b: number) => a - b,
        mul: (a: number, b: number) => a * b,
        div: (a: number, b: number) => Math.trunc(a / b),
        mod: (a: number, b: number) => a % b,
        max: (a: number, b: number) => Math.max(a, b),
        min: (a: number, b: number) => Math.min(a, b),
    }[op];
    let acc = nums[0];
    for (let i = 1; i < nums.length; i++) {
        if ((op === 'div' || op === 'mod') && nums[i] === 0) { return ''; }
        acc = reduce(acc, nums[i]);
    }
    return String(acc);
}

function incDecFn(args: string[], op: 'inc' | 'dec'): string {
    if (args.length < 1 || args.length > 255) { return ''; }
    const nums = arithOperands(args);
    if (nums.some(Number.isNaN)) { return ''; }
    return nums.map((n) => String(op === 'inc' ? n + 1 : n - 1)).join(',');
}

const DEPENDS_ON_RE = /^on(?:\s+(.*))?$/;

export function parseDependsOnArgument(argument: string): string | null {
    const match = DEPENDS_ON_RE.exec(argument);
    if (!match) {
        return null;
    }
    const condition = stripTrailingComment((match[1] || '').trim());
    return condition || null;
}

const VISIBLE_IF_RE = /^if(?:\s+(.*))?$/;

export function parseVisibleIfArgument(argument: string): string | null {
    const match = VISIBLE_IF_RE.exec(argument);
    if (!match) {
        return null;
    }
    const condition = stripTrailingComment((match[1] || '').trim());
    return condition || null;
}

const PROMPT_STRING_RE = /(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/;

export function parsePromptArgument(
    argument: string,
    expand?: (text: string) => string,
    expandCondition?: (text: string) => string
): { text: string; condition: string } | null {

    const text0 = stripTrailingComment(argument);
    const match = PROMPT_STRING_RE.exec(text0);
    if (!match) {
        return null;
    }
    let text = unescapeKconfigString(match[1] ?? match[2] ?? '');
    if (expand) {
        text = expand(text);
    }
    const closingQuote = match.index + match[0].length - 1;
    let condition = 'y';

    const conditional = findConditionStart(text0, closingQuote + 1, true);
    if (conditional) {

        const raw = conditional.condition;
        condition = expandCondition ? expandCondition(raw) : raw;
    }
    return { text, condition };
}

export function splitConditionalArgument(argument: string): { value: string; condition?: string } {
    const text = stripTrailingComment(argument);
    const conditional = findConditionStart(text);
    if (conditional) {
        return {
            value: text.slice(0, conditional.ifIndex).trim(),
            condition: conditional.condition,
        };
    }
    return { value: text.trim() };
}

function findConditionStart(
    text: string,
    fromIndex = 0,
    directOnly = false
): { ifIndex: number; condition: string } | null {
    let quoteCode = 0;
    let lastQuoteClose = -1;
    const len = text.length;
    for (let i = fromIndex; i < len; i++) {
        const code = text.charCodeAt(i);
        if (quoteCode !== 0) {
            if (code === 92) { // '\\'
                i++;
                continue;
            }
            if (code === quoteCode) {
                quoteCode = 0;
                lastQuoteClose = i;
            }
            continue;
        }
        if (code === 34 || code === 39) { // '"' or "'"
            quoteCode = code;
            continue;
        }
        if (code !== 105 || i + 1 >= len || text.charCodeAt(i + 1) !== 102) { // 'i', 'f'
            continue;
        }
        const precededByQuote = i > fromIndex && i - 1 === lastQuoteClose;
        const precededByBoundary =
            i === fromIndex
                ? fromIndex > 0
                : (isHelpWhitespaceCode(text.charCodeAt(i - 1)) || precededByQuote);
        if (!precededByBoundary) {
            continue;
        }
        if (directOnly) {
            let allWhitespace = true;
            for (let k = fromIndex; k < i; k++) {
                if (!isHelpWhitespaceCode(text.charCodeAt(k))) {
                    allWhitespace = false;
                    break;
                }
            }
            if (!allWhitespace) {
                continue;
            }
        }
        const afterIf = i + 2;
        if (afterIf >= len) {
            continue;
        }
        const followingCode = text.charCodeAt(afterIf);
        const followingIsWhitespace = isHelpWhitespaceCode(followingCode);
        if (!(followingIsWhitespace || followingCode === 40 || followingCode === 33)) { // '(' or '!'
            continue;
        }
        const condition = text.slice(afterIf).trim();
        if (condition.length === 0) {

            if (directOnly || precededByQuote || !followingIsWhitespace) {
                continue;
            }
        }
        return { ifIndex: i, condition };
    }
    return null;
}
