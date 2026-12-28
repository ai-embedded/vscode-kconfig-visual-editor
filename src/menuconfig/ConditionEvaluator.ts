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

import { Logger } from "../logger/logger";
import { parseSymbolValueLiteral } from "./rangeBounds";
import { KCONFIG_SYMBOL_FULL_RE } from "./symbolChars";

export interface ConfigContext {
    [configName: string]: any;
}

export type KconfigSymbolType = 'bool' | 'tristate' | 'int' | 'hex' | 'string' | 'unknown';

export interface ConditionNode {
    type: 'AND' | 'OR' | 'NOT' | 'VARIABLE' | 'COMPARISON' | 'LITERAL';
    left?: ConditionNode;
    right?: ConditionNode;
    value?: string | number | boolean;
    operator?: '=' | '!=' | '>' | '<' | '>=' | '<=';
    variable?: string;

    literalKind?: 'string' | 'number' | 'hex' | 'boolean' | 'tristate' | 'const';
    rawValue?: string;
}

interface RelationOperand {

    kind: KconfigSymbolType;

    str: string;

    num?: number;

    tri: number;
}

interface EvaluationCacheEntry {

    versions: number[] | undefined;

    singleVersion: number;

    nonBooleanGeneration: number;

    nonBooleanCheckedGen: number;

    hasNonBooleanDep: boolean;
    result: number;
}

export class ConditionEvaluator {
    private static readonly MAX_AST_CACHE_SIZE = 100000;

    private static readonly MAX_QUOTE_MASK_CACHE_SIZE = 50000;
    private static readonly MAX_RESULT_CACHE_SIZE = 50000;

    private static readonly STR_TO_TRI: Readonly<Record<string, number>> = { n: 0, m: 1, y: 2 };

    private static readonly TRI_TO_STR: readonly string[] = ['n', 'm', 'y'];

    private static readonly TYPE_TO_BASE: Readonly<Record<KconfigSymbolType, number>> = {
        bool: 0,
        tristate: 0,
        int: 10,
        hex: 16,
        string: 0,
        unknown: 0,
    };

    private static readonly NUMERIC_START_RE = /^[+-]?[0-9]/;

    private context: ConfigContext;
    private astCache: Map<string, ConditionNode> = new Map();

    private quoteMaskCache: Map<string, Uint8Array> = new Map();

    private normalizeCache: Map<string, string> = new Map();
    private expressionVariableDeps: Map<string, string[]> = new Map();
    private evaluationCache: Map<string, EvaluationCacheEntry> = new Map();

    private warnedExpressions: Set<string> = new Set();
    private symbolVersions: Map<string, number> = new Map();

    private revision = 0;

    private contextGen = 0;

    public get evaluationRevision(): number {
        return this.revision;
    }

    public get contextGeneration(): number {
        return this.contextGen;
    }

    private bumpLog: string[] = [];
    private bumpLogBase = 0;
    private symbolBumpSeq: Map<string, number> = new Map();
    private static readonly BUMP_LOG_LIMIT = 100_000;

    public get bumpSeq(): number {
        return this.bumpLogBase + this.bumpLog.length;
    }

    public anyBumpedSince(
        seq: number,
        deps: readonly string[],
        getDepSet: () => ReadonlySet<string>
    ): boolean {
        const currentSeq = this.bumpLogBase + this.bumpLog.length;
        if (seq === currentSeq) {
            return false;
        }
        if (seq >= this.bumpLogBase && currentSeq - seq < deps.length) {
            const depSet = getDepSet();
            const log = this.bumpLog;
            for (let i = seq - this.bumpLogBase; i < log.length; i++) {
                if (depSet.has(log[i])) {
                    return true;
                }
            }
            return false;
        }
        for (let i = 0; i < deps.length; i++) {
            if ((this.symbolBumpSeq.get(deps[i]) || 0) > seq) {
                return true;
            }
        }
        return false;
    }

    public getSymbolVersion(configName: string): number {
        return this.symbolVersions.get(configName) || 0;
    }

    private nonBooleanSymbols: ReadonlySet<string> = new Set();

    private nonBooleanGeneration: number = 0;

    private symbolTypes: ReadonlyMap<string, KconfigSymbolType> = new Map();

    constructor(context: ConfigContext = {}) {
        this.context = context;
    }

    public updateContext(newContext: ConfigContext): void {
        let changed = false;
        for (const [key, value] of Object.entries(newContext)) {
            if (!this.areValuesEqual(this.context[key], value)) {
                this.context[key] = value;
                this.bumpSymbolVersion(key);
                changed = true;
            }
        }
        if (changed) {
            this.contextGen++;
        }
    }

    public replaceContext(newContext: ConfigContext): void {
        let changed = false;
        for (const key of Object.keys(this.context)) {
            if (!Object.prototype.hasOwnProperty.call(newContext, key)) {
                delete this.context[key];
                this.bumpSymbolVersion(key);
                changed = true;
            }
        }
        for (const [key, value] of Object.entries(newContext)) {
            if (!this.areValuesEqual(this.context[key], value)) {
                this.context[key] = value;
                this.bumpSymbolVersion(key);
                changed = true;
            }
        }
        if (changed) {
            this.contextGen++;
        }
    }

    public setValue(configName: string, value: any): void {
        if (this.areValuesEqual(this.context[configName], value)) {
            return;
        }
        this.context[configName] = value;
        this.bumpSymbolVersion(configName);
    }

    public setNonBooleanSymbols(names: Iterable<string> | null | undefined): void {
        const next = names ? new Set<string>(names) : new Set<string>();
        if (next.size === this.nonBooleanSymbols.size) {
            let same = true;
            for (const name of next) {
                if (!this.nonBooleanSymbols.has(name)) {
                    same = false;
                    break;
                }
            }
            if (same) {
                this.nonBooleanSymbols = next;
                return;
            }
        }
        this.nonBooleanSymbols = next;
        this.revision++;
        this.nonBooleanGeneration++;
        this.contextGen++;
    }

    public setSymbolTypes(types: ReadonlyMap<string, KconfigSymbolType> | null | undefined): void {
        const next = new Map<string, KconfigSymbolType>(types ?? []);
        if (next.size === this.symbolTypes.size) {
            let same = true;
            for (const [name, type] of next) {
                if (this.symbolTypes.get(name) !== type) {
                    same = false;
                    break;
                }
            }
            if (same) {
                this.symbolTypes = next;
                return;
            }
        }
        this.symbolTypes = next;

        this.revision++;
        this.contextGen++;
        this.evaluationCache.clear();
    }

    public getValue(configName: string): any {
        return this.context[configName];
    }

    public evaluate(expression: string, fallbackOnFailure: boolean = true): boolean {
        return this.evaluateInternal(expression, fallbackOnFailure, '') !== 0;
    }

    public evaluateTri(expression: string, context?: ConfigContext, fallbackOnFailure: boolean = true): number {
        if (context === undefined) {
            return this.evaluateInternal(expression, fallbackOnFailure, '');
        }
        if (!expression || expression.trim() === '') {
            return 2; // Empty condition is always true
        }
        try {
            const normalized = this.normalizeExpression(expression);
            const ast = this.parseNormalizedExpression(normalized);
            const saved = this.context;
            this.context = { ...saved, ...context };
            try {
                return this.evaluateNode(ast);
            } finally {
                this.context = saved;
            }
        } catch (error) {
            const key = `tri|${fallbackOnFailure}|${expression.trim()}`;
            if (!this.warnedExpressions.has(key)) {
                this.warnedExpressions.add(key);
                Logger.warn(
                    `Failed to evaluate condition: ${expression}. ` +
                    `Treating as ${fallbackOnFailure ? 'true' : 'false'}. Error: ${error}`
                );
            }
            return fallbackOnFailure ? 2 : 0;
        }
    }

    private evaluateInternal(expression: string, fallbackOnFailure: boolean, warnKeyPrefix: string): number {
        if (!expression) {
            return 2; // Empty condition is always true
        }

        try {
            const normalized = this.normalizeExpression(expression);
            if (normalized === '') {
                return 2;
            }

            let deps = this.expressionVariableDeps.get(normalized);
            const cached = this.evaluationCache.get(normalized);

            if (deps !== undefined && cached !== undefined) {
                if (deps.length === 0) {
                    return cached.result;
                }
                if (deps.length === 1) {
                    const dep = deps[0];
                    const ver = this.symbolVersions.get(dep) || 0;
                    const nbGen = this.nonBooleanSymbols.size > 0 && this.nonBooleanSymbols.has(dep)
                        ? this.nonBooleanGeneration
                        : -1;
                    if (cached.singleVersion === ver && cached.nonBooleanGeneration === nbGen) {
                        return cached.result;
                    }
                    const result = this.evaluateNode(this.parseNormalizedExpression(normalized));
                    cached.versions = undefined;
                    cached.singleVersion = ver;
                    cached.nonBooleanGeneration = nbGen;
                    cached.result = result;
                    return result;
                }

                const nbGen = this.resolveNonBooleanGeneration(deps, cached);
                if (cached.nonBooleanGeneration === nbGen && this.areVersionsMatched(deps, cached.versions)) {
                    return cached.result;
                }
                const result = this.evaluateNode(this.parseNormalizedExpression(normalized));
                const versions = cached.versions && cached.versions.length === deps.length
                    ? cached.versions
                    : new Array<number>(deps.length);
                this.fillVersions(deps, versions);
                cached.versions = versions;
                cached.nonBooleanGeneration = nbGen;
                cached.result = result;
                return result;
            }

            const ast = this.parseNormalizedExpression(normalized);
            if (deps === undefined) {
                deps = this.expressionVariableDeps.get(normalized);
                if (deps === undefined) {
                    deps = this.collectVariableDeps(ast);
                    ConditionEvaluator.evictOldestBatch(
                        this.expressionVariableDeps,
                        ConditionEvaluator.MAX_AST_CACHE_SIZE
                    );
                    this.expressionVariableDeps.set(normalized, deps);
                }
            }

            if (deps.length === 0) {
                if (cached) {
                    return cached.result;
                }
                const result = this.evaluateNode(ast);
                this.setEvaluationCache(normalized, undefined, 0, -1, result);
                return result;
            }

            if (deps.length === 1) {
                const dep = deps[0];
                const ver = this.symbolVersions.get(dep) || 0;
                const nbGen = this.nonBooleanSymbols.size > 0 && this.nonBooleanSymbols.has(dep)
                    ? this.nonBooleanGeneration
                    : -1;
                if (cached && cached.singleVersion === ver && cached.nonBooleanGeneration === nbGen) {
                    return cached.result;
                }
                const result = this.evaluateNode(ast);
                if (cached) {
                    cached.versions = undefined;
                    cached.singleVersion = ver;
                    cached.nonBooleanGeneration = nbGen;
                    cached.result = result;
                } else {
                    this.setEvaluationCache(normalized, undefined, ver, nbGen, result);
                }
                return result;
            }

            const nbGen = this.resolveNonBooleanGeneration(deps, cached);
            if (cached && cached.nonBooleanGeneration === nbGen && this.areVersionsMatched(deps, cached.versions)) {
                return cached.result;
            }

            const result = this.evaluateNode(ast);
            if (cached) {
                const versions = cached.versions && cached.versions.length === deps.length
                    ? cached.versions
                    : new Array<number>(deps.length);
                this.fillVersions(deps, versions);
                cached.versions = versions;
                cached.nonBooleanGeneration = nbGen;
                cached.result = result;
            } else {
                const versions = new Array<number>(deps.length);
                this.fillVersions(deps, versions);
                this.setEvaluationCache(normalized, versions, 0, nbGen, result);
            }
            return result;
        } catch (error) {

            const key = `${warnKeyPrefix}${fallbackOnFailure}|${expression.trim()}`;
            if (!this.warnedExpressions.has(key)) {
                this.warnedExpressions.add(key);
                Logger.warn(
                    `Failed to evaluate condition: ${expression}. ` +
                    `Treating as ${fallbackOnFailure ? 'true' : 'false'}. Error: ${error}`
                );
            }
            return fallbackOnFailure ? 2 : 0;
        }
    }

    private cacheAst(normalized: string, node: ConditionNode, deps?: string[]): void {
        ConditionEvaluator.evictOldestBatch(
            this.astCache,
            ConditionEvaluator.MAX_AST_CACHE_SIZE
        );
        this.astCache.set(normalized, node);
        ConditionEvaluator.evictOldestBatch(
            this.expressionVariableDeps,
            ConditionEvaluator.MAX_AST_CACHE_SIZE
        );
        this.expressionVariableDeps.set(normalized, deps ?? this.collectVariableDeps(node));
    }

    private parseExpression(expression: string): ConditionNode {
        return this.parseNormalizedExpression(this.normalizeExpression(expression));
    }

    private parseNormalizedExpression(normalized: string): ConditionNode {

        if (normalized === '') {
            const literalTrue: ConditionNode = {
                type: 'LITERAL',
                value: true,
                literalKind: 'boolean',
                rawValue: 'true'
            };
            this.cacheAst(normalized, literalTrue, []);
            return literalTrue;
        }

        const cached = this.astCache.get(normalized);
        if (cached) {
            return cached;
        }

        if (ConditionEvaluator.isSimpleWordToken(normalized)) {
            const literalNode = this.parseLiteral(normalized);
            this.cacheAst(
                normalized,
                literalNode,
                literalNode.type === 'VARIABLE' && literalNode.variable ? [literalNode.variable] : []
            );
            return literalNode;
        }

        const mask = normalized.indexOf('"') === -1 ? null : this.quoteMask(normalized);

        const orParts = this.splitTopLevel(normalized, '||', mask);
        if (orParts) {
            return this.buildOperatorChain(normalized, orParts, 'OR', false);
        }

        const andParts = this.splitTopLevel(normalized, '&&', mask);
        if (andParts) {
            return this.buildOperatorChain(normalized, andParts, 'AND', true);
        }

        if (normalized.startsWith('!')) {
            const inner = normalized.substring(1).trim();
            const normalizedInner = this.normalizeExpression(inner);
            const child = this.parseNormalizedExpression(normalizedInner);
            const result: ConditionNode = { type: 'NOT', left: child };

            const childDeps = this.expressionVariableDeps.get(normalizedInner);
            this.cacheAst(normalized, result, childDeps);
            return result;
        }

        const comparisonMatch = this.findComparison(normalized, mask);
        if (comparisonMatch) {
            const result: ConditionNode = {
                type: 'COMPARISON',
                left: this.parseRelationOperand(comparisonMatch.left),
                right: this.parseRelationOperand(comparisonMatch.right),
                operator: comparisonMatch.operator as any
            };
            this.cacheAst(normalized, result);
            return result;
        }

        const literalNode = this.parseLiteral(normalized);
        this.cacheAst(normalized, literalNode);
        return literalNode;
    }

    private buildOperatorChain(
        normalized: string,
        parts: string[],
        type: 'AND' | 'OR',
        identity: boolean
    ): ConditionNode {
        const deps = new Set<string>();
        let node: ConditionNode | null = null;

        for (const part of parts) {
            if (part === '') {
                const child = this.danglingOperandNode(identity);
                node = node === null ? child : { type, left: node, right: child };
                continue;
            }
            const normalizedPart = this.normalizeExpression(part);
            const child = this.parseNormalizedExpression(normalizedPart);

            const childDeps = this.expressionVariableDeps.get(normalizedPart);
            if (childDeps !== undefined) {
                for (let i = 0; i < childDeps.length; i++) {
                    deps.add(childDeps[i]);
                }
            } else {
                ConditionEvaluator.collectVariableDepsInto(child, deps);
            }
            node = node === null ? child : { type, left: node, right: child };
        }

        const result = node ?? this.danglingOperandNode(identity);
        this.cacheAst(normalized, result, Array.from(deps).sort());
        return result;
    }

    private parseRelationOperand(text: string): ConditionNode {
        const node = this.parseExpression(text);
        if (node.type !== 'VARIABLE' && node.type !== 'LITERAL') {
            throw new Error(
                `Relational operand must be a bare symbol or literal ` +
                `(Kconfiglib _expect_sym); got ${node.type}: ${text}`
            );
        }
        return node;
    }

    private collectVariableDeps(root: ConditionNode): string[] {
        const deps = new Set<string>();
        ConditionEvaluator.collectVariableDepsInto(root, deps);
        return Array.from(deps).sort();
    }

    private static collectVariableDepsInto(root: ConditionNode, deps: Set<string>): void {
        const stack: ConditionNode[] = [root];

        while (stack.length > 0) {
            const node = stack.pop();
            if (!node) {
                continue;
            }
            if (node.type === 'VARIABLE' && node.variable) {
                deps.add(node.variable);
            }
            if (node.left) {
                stack.push(node.left);
            }
            if (node.right) {
                stack.push(node.right);
            }
        }
    }

    private setEvaluationCache(
        normalized: string,
        versions: number[] | undefined,
        singleVersion: number,
        nonBooleanGeneration: number,
        result: number
    ): void {
        ConditionEvaluator.evictOldestBatch(
            this.evaluationCache,
            ConditionEvaluator.MAX_RESULT_CACHE_SIZE
        );
        this.evaluationCache.set(normalized, {
            versions,
            singleVersion,
            nonBooleanGeneration,
            nonBooleanCheckedGen: this.nonBooleanSymbols.size > 0 ? this.nonBooleanGeneration : -1,
            hasNonBooleanDep: nonBooleanGeneration !== -1,
            result,
        });
    }

    private resolveNonBooleanGeneration(deps: string[], cached?: EvaluationCacheEntry): number {
        if (this.nonBooleanSymbols.size === 0) {
            return -1;
        }
        if (cached !== undefined && cached.nonBooleanCheckedGen === this.nonBooleanGeneration) {
            return cached.hasNonBooleanDep ? this.nonBooleanGeneration : -1;
        }
        let hasNonBoolean = false;
        for (let i = 0; i < deps.length; i++) {
            if (this.nonBooleanSymbols.has(deps[i])) {
                hasNonBoolean = true;
                break;
            }
        }
        if (cached !== undefined) {
            cached.nonBooleanCheckedGen = this.nonBooleanGeneration;
            cached.hasNonBooleanDep = hasNonBoolean;
        }
        return hasNonBoolean ? this.nonBooleanGeneration : -1;
    }

    private areVersionsMatched(deps: string[], cachedVersions: number[] | undefined): boolean {
        if (!cachedVersions || cachedVersions.length !== deps.length) {
            return false;
        }
        for (let i = 0; i < deps.length; i++) {
            if ((this.symbolVersions.get(deps[i]) || 0) !== cachedVersions[i]) {
                return false;
            }
        }
        return true;
    }

    private fillVersions(deps: string[], target: number[]): void {
        for (let i = 0; i < deps.length; i++) {
            target[i] = this.symbolVersions.get(deps[i]) || 0;
        }
    }

    private static evictOldestBatch<K, V>(map: Map<K, V>, maxSize: number): void {
        if (map.size < maxSize) {
            return;
        }
        const evictCount = Math.max(1, Math.floor(map.size * 0.2));
        let removed = 0;
        for (const key of map.keys()) {
            map.delete(key);
            removed++;
            if (removed >= evictCount) {
                break;
            }
        }
    }

    private bumpSymbolVersion(symbol: string): void {
        this.revision++;
        const prev = this.symbolVersions.get(symbol) || 0;
        this.symbolVersions.set(symbol, prev + 1);
        if (this.bumpLog.length >= ConditionEvaluator.BUMP_LOG_LIMIT) {
            this.bumpLogBase += this.bumpLog.length;
            this.bumpLog = [];
        }
        this.bumpLog.push(symbol);
        this.symbolBumpSeq.set(symbol, this.bumpLogBase + this.bumpLog.length);
    }

    private areValuesEqual(a: any, b: any): boolean {
        return a === b;
    }

    private normalizeExpression(expression: string): string {
        if (!expression) {
            return '';
        }
        const cached = this.normalizeCache.get(expression);
        if (cached !== undefined) {
            return cached;
        }
        const normalized = this.removeOuterParentheses(expression.trim());
        ConditionEvaluator.evictOldestBatch(
            this.normalizeCache,
            ConditionEvaluator.MAX_QUOTE_MASK_CACHE_SIZE
        );
        this.normalizeCache.set(expression, normalized);
        return normalized;
    }

    private quoteMask(expression: string): Uint8Array {
        const cached = this.quoteMaskCache.get(expression);
        if (cached) {
            return cached;
        }
        const mask = ConditionEvaluator.computeQuoteMask(expression);
        ConditionEvaluator.evictOldestBatch(
            this.quoteMaskCache,
            ConditionEvaluator.MAX_QUOTE_MASK_CACHE_SIZE
        );
        this.quoteMaskCache.set(expression, mask);
        return mask;
    }

    private static computeQuoteMask(expression: string): Uint8Array {
        const mask = new Uint8Array(expression.length);
        let i = 0;

        while (i < expression.length) {
            if (expression[i] !== '"') {
                i++;
                continue;
            }
            const start = i;
            i++;
            let closed = false;
            while (i < expression.length) {
                if (expression[i] === '\\') {
                    i += 2;
                    continue;
                }
                if (expression[i] === '"') {
                    i++;
                    closed = true;
                    break;
                }
                i++;
            }
            const end = closed ? Math.min(i, expression.length) : expression.length;
            mask.fill(1, start, end);
            if (!closed) {
                break;
            }
        }

        return mask;
    }

    private static readStringLiteral(expression: string, from: number): { value: string; end: number } | null {
        let i = from + 1;
        let value = '';

        while (i < expression.length) {
            const ch = expression[i];
            if (ch === '\\') {
                if (i + 1 >= expression.length) {
                    return null;
                }
                value += expression[i + 1];
                i += 2;
                continue;
            }
            if (ch === '"') {
                return { value, end: i + 1 };
            }
            value += ch;
            i++;
        }

        return null;
    }

    private removeOuterParentheses(expression: string): string {
        let trimmed = expression.trim();

        while (trimmed.length >= 2 && trimmed.startsWith('(') && trimmed.endsWith(')')) {

            const mask = trimmed.indexOf('"') === -1 ? null : this.quoteMask(trimmed);
            let depth = 0;
            let canStrip = true;

            for (let i = 0; i < trimmed.length; i++) {
                if (mask !== null && mask[i]) {
                    continue;
                }
                const ch = trimmed[i];

                if (ch === '(') {
                    depth++;
                } else if (ch === ')') {
                    depth--;
                    if (depth === 0 && i < trimmed.length - 1) {
                        canStrip = false;
                        break;
                    }
                }
            }

            if (!canStrip) {
                break;
            }

            trimmed = trimmed.substring(1, trimmed.length - 1).trim();
        }

        return trimmed;
    }

    private splitTopLevel(expression: string, operator: string, mask: Uint8Array | null): string[] | null {
        let depth = 0;
        let segmentStart = 0;
        let found = false;
        const parts: string[] = [];

        for (let i = 0; i < expression.length; i++) {
            if (mask !== null && mask[i]) {
                continue;
            }
            const ch = expression[i];
            if (ch === '(') {
                depth++;
                continue;
            }
            if (ch === ')') {
                depth--;
                continue;
            }
            if (depth !== 0 || i + operator.length > expression.length) {
                continue;
            }
            if (!expression.startsWith(operator, i)) {
                continue;
            }

            const prevCh = expression.charAt(i - 1);
            const nextCh = expression.charAt(i + operator.length);
            if (prevCh === operator[0] || nextCh === operator[operator.length - 1]) {
                continue;
            }
            parts.push(expression.substring(segmentStart, i).trim());
            segmentStart = i + operator.length;
            i += operator.length - 1;
            found = true;
        }

        if (!found) {
            return null;
        }
        parts.push(expression.substring(segmentStart).trim());
        return parts;
    }

    private findComparison(expression: string, mask: Uint8Array | null): { left: string; right: string; operator: string } | null {
        const len = expression.length;
        let depth = 0;
        let neIdx = -1;
        let geIdx = -1;
        let leIdx = -1;
        let eqIdx = -1;
        let gtIdx = -1;
        let ltIdx = -1;

        for (let i = len - 1; i >= 0; i--) {

            if (mask !== null && mask[i]) {
                continue;
            }
            const code = expression.charCodeAt(i);
            if (code === 41) { // ')'
                depth++;
                continue;
            }
            if (code === 40) { // '('
                depth--;
                continue;
            }
            if (depth !== 0) {
                continue;
            }
            if (code === 61) { // '='
                if (eqIdx === -1) {
                    eqIdx = i;
                }
            } else if (code === 33) { // '!'
                if (neIdx === -1 && i + 1 < len && expression.charCodeAt(i + 1) === 61) {
                    neIdx = i;
                }
            } else if (code === 62) { // '>'
                if (geIdx === -1 && i + 1 < len && expression.charCodeAt(i + 1) === 61) {
                    geIdx = i;
                }
                if (gtIdx === -1) {
                    gtIdx = i;
                }
            } else if (code === 60) { // '<'
                if (leIdx === -1 && i + 1 < len && expression.charCodeAt(i + 1) === 61) {
                    leIdx = i;
                }
                if (ltIdx === -1) {
                    ltIdx = i;
                }
            }
        }

        if (neIdx !== -1) {
            const match = ConditionEvaluator.sliceComparison(expression, neIdx, '!=');
            if (match !== null) {
                return match;
            }
        }
        if (geIdx !== -1) {
            const match = ConditionEvaluator.sliceComparison(expression, geIdx, '>=');
            if (match !== null) {
                return match;
            }
        }
        if (leIdx !== -1) {
            const match = ConditionEvaluator.sliceComparison(expression, leIdx, '<=');
            if (match !== null) {
                return match;
            }
        }
        if (eqIdx !== -1) {
            const match = ConditionEvaluator.sliceComparison(expression, eqIdx, '=');
            if (match !== null) {
                return match;
            }
        }
        if (gtIdx !== -1) {
            const match = ConditionEvaluator.sliceComparison(expression, gtIdx, '>');
            if (match !== null) {
                return match;
            }
        }
        if (ltIdx !== -1) {
            const match = ConditionEvaluator.sliceComparison(expression, ltIdx, '<');
            if (match !== null) {
                return match;
            }
        }

        return null;
    }

    private static sliceComparison(
        expression: string,
        index: number,
        operator: string
    ): { left: string; right: string; operator: string } | null {
        const left = expression.substring(0, index).trim();
        const right = expression.substring(index + operator.length).trim();
        if (left === '' || right === '') {

            return null;
        }
        return { left, right, operator };
    }

    private static isSimpleWordToken(text: string): boolean {
        const len = text.length;
        if (len === 0) {
            return false;
        }
        for (let i = 0; i < len; i++) {
            const c = text.charCodeAt(i);
            const isWord =
                (c >= 65 && c <= 90) ||  // A-Z
                (c >= 97 && c <= 122) || // a-z
                (c >= 48 && c <= 57) ||  // 0-9
                c === 95;                // _
            if (!isWord) {
                return false;
            }
        }
        return true;
    }

    private danglingOperandNode(identity: boolean): ConditionNode {
        return {
            type: 'LITERAL',
            value: identity,
            literalKind: 'boolean',
            rawValue: identity ? 'true' : 'false'
        };
    }

    private parseLiteral(expression: string): ConditionNode {
        expression = expression.trim();

        if (expression.startsWith('"')) {
            const literal = ConditionEvaluator.readStringLiteral(expression, 0);
            if (!literal) {
                throw new Error(`Unterminated string literal: ${expression}`);
            }
            if (literal.end !== expression.length) {

                throw new Error(`Unexpected trailing input after string literal: ${expression}`);
            }
            return {
                type: 'LITERAL',
                value: literal.value,
                literalKind: 'string',
                rawValue: expression
            };
        }

        if (expression.includes('"')) {
            throw new Error(`Unterminated string literal: ${expression}`);
        }

        if (ConditionEvaluator.NUMERIC_START_RE.test(expression)) {
            const numeric = this.tryConvertStringToNumber(expression);
            if (numeric !== null) {
                return {
                    type: 'LITERAL',
                    value: numeric,
                    literalKind: /^[+-]?0[xX]/.test(expression) ? 'hex' : 'number',
                    rawValue: expression
                };
            }
        }

        if (expression === 'm') {
            return {
                type: 'LITERAL',
                value: 'm',
                literalKind: 'tristate',
                rawValue: expression
            };
        }

        if (expression === 'y' || expression === 'true') {
            return {
                type: 'LITERAL',
                value: true,
                literalKind: expression === 'y' ? 'tristate' : 'boolean',
                rawValue: expression
            };
        }

        if (expression === 'n' || expression === 'false') {
            return {
                type: 'LITERAL',
                value: false,
                literalKind: expression === 'n' ? 'tristate' : 'boolean',
                rawValue: expression
            };
        }

        let parenDepth = 0;
        for (const ch of expression) {
            if (ch === '(') {
                parenDepth++;
            } else if (ch === ')') {
                parenDepth--;
                if (parenDepth < 0) {
                    throw new Error(`Unbalanced parentheses: ${expression}`);
                }
            }
        }
        if (parenDepth !== 0) {
            throw new Error(`Unbalanced parentheses: ${expression}`);
        }

        if (!KCONFIG_SYMBOL_FULL_RE.test(expression)) {
            throw new Error(`Invalid symbol token: ${expression}`);
        }

        return {
            type: 'VARIABLE',
            variable: expression
        };
    }

    private evaluateNode(node: ConditionNode): number {
        switch (node.type) {
            case 'AND': {
                const left = node.left ? this.evaluateNode(node.left) : 2;
                if (left === 0) {
                    return 0;
                }
                const right = node.right ? this.evaluateNode(node.right) : 2;
                return left < right ? left : right;
            }

            case 'OR': {
                const left = node.left ? this.evaluateNode(node.left) : 0;
                if (left === 2) {
                    return 2;
                }
                const right = node.right ? this.evaluateNode(node.right) : 0;
                return left > right ? left : right;
            }

            case 'NOT':
                return 2 - this.evaluateNode(node.left!);

            case 'COMPARISON':
                return this.evaluateComparison(node) ? 2 : 0;

            case 'VARIABLE':
                return this.evaluateVariable(node.variable!);

            case 'LITERAL':
                return this.toLiteralTri(node.value!, node.literalKind);

            default:
                Logger.warn(`Unknown node type: ${node.type}`);
                return 2;
        }
    }

    private evaluateComparison(node: ConditionNode): boolean {
        const left = this.resolveRelationOperand(node.left!);
        const right = this.resolveRelationOperand(node.right!);
        const comp = this.compareRelationOperands(left, right);

        switch (node.operator) {
            case '=':
                return comp === 0;
            case '!=':
                return comp !== 0;
            case '>':
                return comp > 0;
            case '<':
                return comp < 0;
            case '>=':
                return comp >= 0;
            case '<=':
                return comp <= 0;
            default:
                Logger.warn(`Unknown comparison operator: ${node.operator}`);
                return true;
        }
    }

    private static strcmp(a: string, b: string): number {
        return a < b ? -1 : a > b ? 1 : 0;
    }

    private compareRelationOperands(left: RelationOperand, right: RelationOperand): number {
        if (left.kind === 'string' && right.kind === 'string') {
            return ConditionEvaluator.strcmp(left.str, right.str);
        }
        const leftNum = this.relationOperandToNumber(left);
        const rightNum = this.relationOperandToNumber(right);
        if (leftNum === null || rightNum === null) {
            return ConditionEvaluator.strcmp(left.str, right.str);
        }
        return leftNum < rightNum ? -1 : leftNum > rightNum ? 1 : 0;
    }

    private relationOperandToNumber(operand: RelationOperand): number | null {
        if (operand.kind === 'bool' || operand.kind === 'tristate') {
            return operand.tri;
        }
        if (operand.num !== undefined) {
            return Number.isFinite(operand.num) ? operand.num : null;
        }
        return this.parseIntWithBase(operand.str, ConditionEvaluator.TYPE_TO_BASE[operand.kind]);
    }

    private parseIntWithBase(text: string, base: number): number | null {
        const value = text.trim();
        if (value === '') {
            return null;
        }
        if (base === 0) {

            return this.tryConvertStringToNumber(value);
        }

        if (base === 10 || base === 16) {
            const parsed = parseSymbolValueLiteral(value, base);
            return parsed === null ? null : Number(parsed);
        }
        return null;
    }

    private resolveRelationOperand(node: ConditionNode): RelationOperand {
        switch (node.type) {
            case 'LITERAL':
                return this.literalRelationOperand(node);
            case 'VARIABLE':
                return this.variableRelationOperand(node.variable!);
            default: {

                const tri = this.evaluateNode(node);
                return { kind: 'tristate', str: ConditionEvaluator.TRI_TO_STR[tri] ?? '', tri };
            }
        }
    }

    private literalRelationOperand(node: ConditionNode): RelationOperand {
        if (node.literalKind === 'string') {
            const text = String(node.value ?? '');
            const tri = ConditionEvaluator.STR_TO_TRI[text];
            if (tri !== undefined) {
                return { kind: 'tristate', str: text, tri };
            }
            return { kind: 'unknown', str: text, tri: 0 };
        }
        if (node.literalKind === 'tristate' || node.literalKind === 'boolean') {

            const tri = this.toLiteralTri(node.value);
            return { kind: 'tristate', str: ConditionEvaluator.TRI_TO_STR[tri] ?? '', tri };
        }
        if (node.literalKind === 'number' || node.literalKind === 'hex') {
            return {
                kind: 'unknown',
                str: node.rawValue ?? String(node.value),
                num: Number(node.value),
                tri: 0
            };
        }

        return { kind: 'unknown', str: node.rawValue ?? String(node.value ?? ''), tri: 0 };
    }

    private variableRelationOperand(name: string): RelationOperand {
        const declared = this.symbolTypes.get(name);
        const hasEntry = Object.prototype.hasOwnProperty.call(this.context, name);
        if (declared === undefined && !hasEntry) {
            return { kind: 'unknown', str: name, tri: 0 };
        }

        const raw = this.context[name];
        let kind: KconfigSymbolType = declared ?? 'unknown';
        if (declared === undefined && !this.nonBooleanSymbols.has(name)) {

            if (typeof raw === 'boolean') {
                kind = 'bool';
            } else if (
                typeof raw === 'string' &&
                ConditionEvaluator.STR_TO_TRI[raw.trim().toLowerCase()] !== undefined
            ) {
                kind = 'tristate';
            }
        }

        if (kind === 'bool' || kind === 'tristate') {
            const tri = this.toTriValue(raw);
            return { kind, str: ConditionEvaluator.TRI_TO_STR[tri] ?? 'n', tri };
        }
        if (typeof raw === 'number') {

            return { kind, str: String(raw), num: raw, tri: 0 };
        }
        if (typeof raw === 'boolean') {
            return { kind, str: raw ? 'y' : 'n', tri: raw ? 2 : 0 };
        }
        if (raw === undefined || raw === null) {

            return { kind, str: '', tri: 0 };
        }
        return { kind, str: String(raw).trim(), tri: 0 };
    }

    private evaluateVariable(variable: string): number {

        if (this.nonBooleanSymbols.size > 0 && this.nonBooleanSymbols.has(variable)) {
            const warnKey = `nonbool|${variable}`;
            if (!this.warnedExpressions.has(warnKey)) {
                this.warnedExpressions.add(warnKey);
                Logger.warn(
                    `Symbol ${variable} is not bool/tristate and is being evaluated in a logical ` +
                    `context; it always evaluates to n there (Kconfiglib tri_value = 0). ` +
                    `Comparisons such as ${variable} = "..." are unaffected.`
                );
            }
            return 0;
        }
        return this.toTriValue(this.context[variable]);
    }

    private toTriValue(value: any): number {
        if (value === undefined || value === null) {
            return 0;
        }
        if (typeof value === 'boolean') {
            return value ? 2 : 0;
        }
        if (typeof value === 'number') {
            if (value === 0) {
                return 0;
            }
            return value === 1 ? 1 : 2;
        }
        if (typeof value === 'string') {
            if (value === 'n' || value === '') {
                return 0;
            }
            if (value === 'y') {
                return 2;
            }
            if (value === 'm') {
                return 1;
            }
            const trimmed = value.trim();
            if (trimmed === '') {
                return 0;
            }

            const lower = trimmed.toLowerCase();
            if (lower === 'y' || lower === 'yes' || lower === 'true' || lower === 'on') {
                return 2;
            }
            if (lower === 'm') {
                return 1;
            }
            if (lower === 'n' || lower === 'no' || lower === 'false' || lower === 'off') {
                return 0;
            }

            if (/^0x[0-9a-f]+$/i.test(trimmed)) {
                const parsed = parseInt(trimmed, 16);
                return parsed === 0 ? 0 : parsed === 1 ? 1 : 2;
            }
            if (/^-?\d+$/.test(trimmed)) {
                const parsed = parseInt(trimmed, 10);
                return parsed === 0 ? 0 : parsed === 1 ? 1 : 2;
            }

            return 2;
        }
        return value ? 2 : 0;
    }

    private toLiteralTri(value: any, literalKind?: string): number {
        if (typeof value === 'boolean') {
            return value ? 2 : 0;
        }

        if (literalKind === 'string') {
            const text = value.trim();
            const tri = ConditionEvaluator.STR_TO_TRI[text];
            return tri !== undefined ? tri : 0;
        }
        return this.toTriValue(value);
    }

    private tryConvertStringToNumber(value: string): number | null {
        if (value === '') {
            return null;
        }

        const sign = value.startsWith('-') ? -1 : 1;
        const unsigned = (value[0] === '+' || value[0] === '-') ? value.substring(1) : value;

        if (unsigned === '') {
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

}
