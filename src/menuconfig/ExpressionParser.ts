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

import { KCONFIG_SYMBOL_CHARS } from "./symbolChars";

export enum ExprType {
    SYMBOL = 'SYMBOL',
    STRING = 'STRING',
    NUMBER = 'NUMBER',
    AND = 'AND',
    OR = 'OR',
    NOT = 'NOT',
    EQUAL = 'EQUAL',
    UNEQUAL = 'UNEQUAL',
    LESS = 'LESS',
    LESS_EQUAL = 'LESS_EQUAL',
    GREATER = 'GREATER',
    GREATER_EQUAL = 'GREATER_EQUAL',
}

export interface ExprNode {
    type: ExprType;
    value?: string | number;
    left?: ExprNode;
    right?: ExprNode;
}

const COMPARISON_RELATIONS: ReadonlyArray<readonly [string, ExprType]> = [
    ['>=', ExprType.GREATER_EQUAL],
    ['<=', ExprType.LESS_EQUAL],
    ['!=', ExprType.UNEQUAL],
    ['=', ExprType.EQUAL],
    ['>', ExprType.GREATER],
    ['<', ExprType.LESS],
];

const SYMBOL_CHAR_TABLE = new Uint8Array(128);
const ASCII_WHITESPACE_TABLE = new Uint8Array(128);
for (let i = 0; i < 128; i++) {
    const ch = String.fromCharCode(i);
    if (KCONFIG_SYMBOL_CHARS.test(ch)) {
        SYMBOL_CHAR_TABLE[i] = 1;
    }
    if (/\s/.test(ch)) {
        ASCII_WHITESPACE_TABLE[i] = 1;
    }
}

function isConstY(n?: ExprNode): boolean {
    return !!n && n.type === ExprType.SYMBOL && n.value === 'y';
}

function isConstM(n?: ExprNode): boolean {
    return !!n && n.type === ExprType.SYMBOL && n.value === 'm';
}

function isConstN(n?: ExprNode): boolean {
    return !!n && n.type === ExprType.SYMBOL && n.value === 'n';
}

function isSym(n?: ExprNode, name?: string): boolean {
    return !!n && n.type === ExprType.SYMBOL && n.value === name;
}

export class ExpressionParser {
    private pos: number = 0;
    private expr: string = '';

    parse(expr: string): ExprNode {
        this.expr = expr.trim();
        this.pos = 0;

        if (!this.expr) {

            return { type: ExprType.SYMBOL, value: 'y' };
        }

        const result = this.parseOr();

        this.skipWhitespace();
        if (this.pos < this.expr.length) {
            throw new Error(`Unexpected token at position ${this.pos}: ${this.expr.substring(this.pos)}`);
        }

        return result;
    }

    private parseOr(): ExprNode {
        let left = this.parseAnd();

        while (this.consumeToken('||')) {
            const right = this.parseAnd();
            left = { type: ExprType.OR, left, right };
        }

        return left;
    }

    private parseAnd(): ExprNode {
        let left = this.parseNot();

        while (this.consumeToken('&&')) {
            const right = this.parseNot();
            left = { type: ExprType.AND, left, right };
        }

        return left;
    }

    private parseNot(): ExprNode {
        if (this.consumeToken('!')) {
            return {
                type: ExprType.NOT,
                left: this.parseNot()  // Support nested NOT
            };
        }
        return this.parseComparison();
    }

    private parseComparison(): ExprNode {
        const left = this.parsePrimary();

        this.skipWhitespace();
        if (this.pos < this.expr.length) {
            const code = this.expr.charCodeAt(this.pos);

            if (code === 61 || code === 33 || code === 60 || code === 62) {

                for (const [token, type] of COMPARISON_RELATIONS) {
                    if (this.consumeToken(token)) {
                        return {
                            type,
                            left: this.expectRelationOperand(left, token),
                            right: this.expectRelationOperand(this.parsePrimary(), token),
                        };
                    }
                }
            }
        }

        return left;
    }

    private expectRelationOperand(node: ExprNode, operator: string): ExprNode {
        if (node.type === ExprType.SYMBOL || node.type === ExprType.STRING || node.type === ExprType.NUMBER) {
            return node;
        }
        throw new Error(
            `Relational operand of '${operator}' must be a bare symbol or literal ` +
            `(Kconfiglib _expect_sym); got ${node.type} at position ${this.pos}`
        );
    }

    private parsePrimary(): ExprNode {
        this.skipWhitespace();

        if (this.expr[this.pos] === '(') {
            this.pos++;
            const node = this.parseOr();
            this.skipWhitespace();
            if (this.expr[this.pos] !== ')') {
                throw new Error(`Expected ')' at position ${this.pos}`);
            }
            this.pos++;
            return node;
        }

        if (this.expr[this.pos] === '"') {
            return this.parseString();
        }

        return this.parseSymbolOrNumber();
    }

    private parseString(): ExprNode {
        this.pos++; // Skip opening quote
        const start = this.pos;
        const expr = this.expr;
        const len = expr.length;
        let value: string | null = null;

        while (this.pos < len) {
            const code = expr.charCodeAt(this.pos);
            if (code === 34) { // '"'
                const result = value === null ? expr.slice(start, this.pos) : value;
                this.pos++; // Skip closing quote
                return { type: ExprType.STRING, value: result };
            }
            if (code === 92) { // '\\'
                if (this.pos + 1 >= len) {
                    throw new Error('Unterminated string');
                }
                if (value === null) {
                    value = expr.slice(start, this.pos);
                }
                value += expr[this.pos + 1];
                this.pos += 2;
                continue;
            }
            if (value !== null) {
                value += expr[this.pos];
            }
            this.pos++;
        }

        throw new Error('Unterminated string');
    }

    private parseSymbolOrNumber(): ExprNode {
        this.skipWhitespace();
        const start = this.pos;

        const expr = this.expr;
        const len = expr.length;
        while (this.pos < len) {
            const code = expr.charCodeAt(this.pos);
            if (code < 128 && SYMBOL_CHAR_TABLE[code] === 1) {
                this.pos++;
            } else {
                break;
            }
        }

        if (this.pos === start) {
            throw new Error(`Expected symbol or number at position ${this.pos}`);
        }

        const value = expr.substring(start, this.pos);

        const numeric = ExpressionParser.parseNumericLiteral(value);
        if (numeric !== null) {
            return { type: ExprType.NUMBER, value: numeric };
        }

        return { type: ExprType.SYMBOL, value };
    }

    private static parseNumericLiteral(value: string): number | null {
        if (value === '') {
            return null;
        }
        const sign = value.startsWith('-') ? -1 : 1;
        const unsigned = (value[0] === '+' || value[0] === '-') ? value.substring(1) : value;
        if (unsigned === '') {
            return null;
        }
        const firstCode = unsigned.charCodeAt(0);
        if (firstCode < 48 || firstCode > 57) {
            return null;
        }
        if (/^0[xX][0-9a-fA-F]+$/.test(unsigned)) {
            return sign * parseInt(unsigned.substring(2), 16);
        }
        if (/^0[bB][01]+$/.test(unsigned)) {
            return sign * parseInt(unsigned.substring(2), 2);
        }
        if (/^0[oO][0-7]+$/.test(unsigned)) {
            return sign * parseInt(unsigned.substring(2), 8);
        }
        if (/^0+$/.test(unsigned)) {
            return 0;
        }
        if (/^[1-9][0-9]*$/.test(unsigned)) {
            return sign * parseInt(unsigned, 10);
        }
        return null;
    }

    exprDependsOn(expr: ExprNode, symbol: string): boolean {
        switch (expr.type) {
            case ExprType.SYMBOL:
                return expr.value === symbol;

            case ExprType.AND:

                return (expr.left ? this.exprDependsOn(expr.left, symbol) : false) ||
                       (expr.right ? this.exprDependsOn(expr.right, symbol) : false);

            case ExprType.OR:

                return false;

            case ExprType.NOT:

                return false;

            case ExprType.EQUAL: {

                const L = expr.left, R = expr.right;
                if (isSym(L, symbol) && (isConstY(R) || isConstM(R))) return true;
                if (isSym(R, symbol) && (isConstY(L) || isConstM(L))) return true;
                return false;
            }

            case ExprType.UNEQUAL: {

                const L = expr.left, R = expr.right;
                if (isSym(L, symbol) && (isConstN(R) || isConstY(R))) return true;
                if (isSym(R, symbol) && (isConstN(L) || isConstY(L))) return true;
                return false;
            }

            case ExprType.LESS:
            case ExprType.LESS_EQUAL:
            case ExprType.GREATER:
            case ExprType.GREATER_EQUAL:
            case ExprType.STRING:
            case ExprType.NUMBER:
                return false;

            default:
                return false;
        }
    }

    private consumeToken(token: string): boolean {
        this.skipWhitespace();

        if (this.pos + token.length > this.expr.length) {
            return false;
        }

        for (let i = 0; i < token.length; i++) {
            if (this.expr[this.pos + i] !== token[i]) {
                return false;
            }
        }

        if (token === '=' || token === '!' || token === '<' || token === '>') {
            const nextChar = this.expr[this.pos + token.length];
            if (nextChar === '=') {
                return false;
            }
        }

        this.pos += token.length;
        return true;
    }

    private skipWhitespace(): void {
        const expr = this.expr;
        const len = expr.length;
        while (this.pos < len) {
            const code = expr.charCodeAt(this.pos);
            if (code < 128 ? ASCII_WHITESPACE_TABLE[code] === 1 : /\s/.test(expr[this.pos])) {
                this.pos++;
            } else {
                break;
            }
        }
    }
}
