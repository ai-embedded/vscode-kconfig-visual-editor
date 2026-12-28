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

import { isSharedDefaults } from "./sharedDefaults";
import { Menu, menuType } from "./Menu";
import {
    getQuotedKconfigStringBody,
    isKconfigExpression,
    quotedBoolDefaultValue,
    quotedTristateDefaultValue,
} from "./defaultValueSemantics";
import { clampToRangeBounds, formatRangeBound, parseRangeBound, parseSymbolValueLiteral, RangeBound } from "./rangeBounds";
import { ConditionEvaluator, ConfigContext, KconfigSymbolType } from "./ConditionEvaluator";
import { KCONFIG_SYMBOL_NAME_GLOBAL_RE, KCONFIG_SYMBOL_REFERENCE_RE } from "./symbolChars";
import { walkMenus } from "./menuTreeWalk";
import { Logger } from "../logger/logger";

export interface DependencyInfo {
    configId: string;
    dependsOn: string;

    promptCondition: string;
    dependents: ReadonlySet<string>; // Items that depend on this config

    valueDefaultDependents: ReadonlySet<string>;

    promptOnlyDefaultDependents: ReadonlySet<string>;
}

export type ReadonlyDependencyGraph = ReadonlyMap<string, DependencyInfo>;

interface SharedDefaultsGroup {

    ids: string[];

    weakIds: string[];
}

const EMPTY_ID_SET: ReadonlySet<string> = new Set<string>();

class LazyDependencyInfo implements DependencyInfo {

    eagerValue: Set<string> | null = null;

    weakEdges: Set<string> | null = null;

    promptEager: Set<string> | null = null;
    groups: SharedDefaultsGroup[] | null = null;

    order: ReadonlyMap<string, number> | null = null;

    private valueCache: ReadonlySet<string> | undefined;
    private dependentsCache: ReadonlySet<string> | undefined;
    private promptOnlyCache: ReadonlySet<string> | undefined;

    constructor(
        public configId: string,
        public dependsOn: string,
        public promptCondition: string
    ) { /* intentionally empty */ }

    get valueDefaultDependents(): ReadonlySet<string> {
        if (this.valueCache) {
            return this.valueCache;
        }
        const groups = this.groups;
        let result: ReadonlySet<string>;
        if (!groups || groups.length === 0) {
            result = this.eagerValue ?? EMPTY_ID_SET;
        } else {
            const ids: string[] = this.eagerValue ? Array.from(this.eagerValue) : [];
            let sources = ids.length > 0 ? 1 : 0;
            for (const group of groups) {
                if (group.ids.length > 0) {
                    sources++;
                    for (const id of group.ids) {
                        ids.push(id);
                    }
                }
            }
            if (sources > 1) {
                const order = this.order;
                if (order) {
                    ids.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
                }
            }
            result = new Set<string>(ids);
        }
        this.valueCache = result;
        return result;
    }

    get dependents(): ReadonlySet<string> {
        if (this.dependentsCache) {
            return this.dependentsCache;
        }
        const value = this.valueDefaultDependents;
        let hasWeak = this.weakEdges !== null && this.weakEdges.size > 0;
        if (!hasWeak && this.groups) {
            hasWeak = this.groups.some((group) => group.weakIds.length > 0);
        }
        let result: ReadonlySet<string>;
        if (!hasWeak) {
            result = value;
        } else {
            const merged = new Set<string>(value);
            if (this.weakEdges) {
                for (const id of this.weakEdges) {
                    merged.add(id);
                }
            }
            if (this.groups) {
                for (const group of this.groups) {
                    for (const id of group.weakIds) {
                        merged.add(id);
                    }
                }
            }
            result = merged;
        }
        this.dependentsCache = result;
        return result;
    }

    get promptOnlyDefaultDependents(): ReadonlySet<string> {
        if (this.promptOnlyCache) {
            return this.promptOnlyCache;
        }
        let result: ReadonlySet<string> = EMPTY_ID_SET;
        if (this.promptEager && this.promptEager.size > 0) {

            const value = this.valueDefaultDependents;
            const kept = new Set<string>();
            for (const id of this.promptEager) {
                if (!value.has(id)) {
                    kept.add(id);
                }
            }
            result = kept;
        }
        this.promptOnlyCache = result;
        return result;
    }
}

export interface VisibilityPhaseMetrics {
    rebuildIndexesMs: number;
    dependencyGraphMs: number;
    dependencyGraphReused: boolean;
    evaluationIndexesMs: number;
    initialDefaultsMs?: number;
    convergeMs?: number;
    finalizeVisibilityMs?: number;
}

type SelectPropagationEnqueue = (_target: Menu, _targetEnabled: boolean, _valueChanged: boolean) => void;

type DefaultDrivenValueMode = "runtime" | "baseline";

export interface VisibilityInitOptions {

    userValueSymbols?: Iterable<string>;

    sharedDependencyGraph?: ReadonlyDependencyGraph;
}

export interface ConvergedVisibilitySnapshot {

    configValues: ConfigContext;
    userValueSymbols: string[];
    userValues: Array<[string, unknown]>;
    valueSuppressedIds: string[];
}

export class VisibilityManager {
    private evaluator: ConditionEvaluator;
    private dependencies: ReadonlyDependencyGraph = new Map();
    private configValues: ConfigContext = {};
    private allMenus: Menu[] = [];
    private menuById: Map<string, Menu> = new Map();

    private choiceMenus: Menu[] = [];

    private choiceByMemberId: Map<string, Menu> = new Map();

    private choiceMemberIds: Set<string> = new Set();
    private menuParentByChildId: Map<string, string | null> = new Map();
    private menuByName: Map<string, Menu> = new Map();
    private menusByName: Map<string, Menu[]> = new Map();
    private readonly defaultMatches = new WeakMap<NonNullable<Menu["defaults"]>, {
        deps: string[];
        depSet?: Set<string>;
        checkedSeq: number;
        contextGen: number;
        match: NonNullable<Menu["defaults"]>[number] | null;
    }>();

    private readonly directDepResults = new WeakMap<Menu[], {
        deps: string[];
        depSet?: Set<string>;
        checkedSeq: number;
        contextGen: number;
        satisfied: boolean;
    }>();
    private modulesSymbolName: string | null = null;
    private lastAffectedMenuIds: Set<string> = new Set();
    private lastPhaseMetrics: VisibilityPhaseMetrics | null = null;

    private userValueSymbols: Set<string> = new Set();

    private userValues: Map<string, unknown> = new Map();

    private valueSuppressedIds: Set<string> = new Set();

    private clampCandidates: Menu[] = [];

    private clampWatchersByName: Map<string, Set<Menu>> = new Map();

    private selectSources: Menu[] = [];

    private selectSourcesByTarget: Map<string, Set<Menu>> = new Map();

    private selectWatchersByName: Map<string, Set<Menu>> = new Map();

    private implySources: Menu[] = [];

    private implySourcesByTarget: Map<string, Set<Menu>> = new Map();

    private implyTargetsByWatcherName: Map<string, Set<string>> = new Map();

    private implyTargets: Menu[] = [];

    private tristateMenus: Menu[] = [];

    private tristateWatchersByName: Map<string, Set<Menu>> = new Map();

    private choiceWatchersByName: Map<string, Set<Menu>> = new Map();

    private choiceIndexByMenu: Map<Menu, {
        order: number;
        childNames: Set<string>;
        members: Menu[];
        memberByName: Map<string, Menu>;
    }> = new Map();

    private referencedConfigsCache: Map<string, string[]> = new Map();
    private static readonly REFERENCED_CONFIGS_CACHE_LIMIT = 100000;
    private static readonly ASYNC_YIELD_INTERVAL_MS = 20;

    private nonBooleanSymbols: ReadonlySet<string> = new Set();

    private symbolTypes: ReadonlyMap<string, KconfigSymbolType> = new Map();

    private rangedMenus: Menu[] = [];

    private rangeWatchersByName: Map<string, Set<Menu>> = new Map();

    private rangeReselectedIds: Set<string> = new Set();

    public hasUserValue(name: string): boolean {
        return this.userValueSymbols.has(name);
    }

    private static readonly SELECT_PROPAGATION_MIN_ITERATIONS = 10000;
    private static readonly SELECT_PROPAGATION_ITERATION_FACTOR = 4;

    private static readonly PROPAGATOR_MIN_ITERATIONS = 1000;

    private static readonly CONVERGENCE_MAX_ROUNDS = 100;

    private static readonly CHOICE_RESELECT_MAX_ROUNDS = 8;

    constructor() {
        this.evaluator = new ConditionEvaluator();
    }

    private readonly tristateOrder: Array<'n' | 'm' | 'y'> = ['n', 'm', 'y'];

    private prepareInitialization(menus: Menu[], options?: VisibilityInitOptions, convergedValues?: ConfigContext): void {
        this.allMenus = menus;
        const rebuildStartedAt = Date.now();
        this.rebuildIndexes(menus);
        const rebuildIndexesMs = Date.now() - rebuildStartedAt;

        const graphStartedAt = Date.now();
        let dependencyGraphReused = false;
        if (options?.sharedDependencyGraph) {
            this.dependencies = options.sharedDependencyGraph;
            dependencyGraphReused = true;
        } else {
            this.buildDependencyGraph(menus);
        }
        const dependencyGraphMs = Date.now() - graphStartedAt;

        const evalIndexStartedAt = Date.now();
        this.buildEvaluationIndexes();
        const evaluationIndexesMs = Date.now() - evalIndexStartedAt;

        this.lastPhaseMetrics = {
            rebuildIndexesMs,
            dependencyGraphMs,
            dependencyGraphReused,
            evaluationIndexesMs,
        };
        if (convergedValues) {
            this.configValues = { ...convergedValues };
        } else {
            this.extractConfigValues(menus);
        }
        this.userValueSymbols.clear();
        this.userValues.clear();
        this.valueSuppressedIds.clear();
        if (options?.userValueSymbols) {
            for (const name of options.userValueSymbols) {
                if (name) {
                    this.userValueSymbols.add(name);
                    if (Object.prototype.hasOwnProperty.call(this.configValues, name)) {
                        this.userValues.set(name, this.configValues[name]);
                    }
                }
            }
        }

        this.evaluator.replaceContext(this.configValues);
        this.evaluator.setNonBooleanSymbols(this.nonBooleanSymbols);
        this.evaluator.setSymbolTypes(this.symbolTypes);
    }

    public initialize(menus: Menu[], options?: VisibilityInitOptions): void {

        this.prepareInitialization(menus, options);

        const defaultAppliedIds = this.applyConfigDefaults();
        const choiceChanges = new Set<string>();
        this.applyChoiceDefaults(choiceChanges);
        if (choiceChanges.size > 0) {
            this.propagateDefaultsFrom(choiceChanges);
        }

        const startupChanges = this.suppressUserValuesHiddenByPromptVisibility();

        this.converge(null, startupChanges);

        const postInitSeeds = new Set<string>(defaultAppliedIds);
        startupChanges.forEach((id) => postInitSeeds.add(id));
        if (postInitSeeds.size > 0) {
            const propagated = this.propagateDefaultsFrom(postInitSeeds);
            if (propagated.size > 0) {
                this.converge(propagated, propagated);
            }
        }

        this.reselectChoiceDefaultsAfterConverge(new Set<string>());

        this.rangeReselectedIds.clear();

        this.updateAllVisibility();

        this.runChoiceRepairToFixpoint(
            (changed, targetChoices) => {
                this.zeroInvisibleChoiceMemberValues(changed, targetChoices);
                const affectedIds = this.collectAffectedItemsFromSeeds(changed);
                const repairVisOptions = { skipDescendantCheck: true, refreshedChoiceIds: new Set<string>() };
                for (const itemId of affectedIds) {
                    this.updateItemVisibility(itemId, repairVisOptions);
                }
                this.refreshHiddenPromptedAncestors(affectedIds);
            },
            new Set<string>(),
            "CHOICE_MEMBER_INVISIBLE_OFF"
        );

        this.lastAffectedMenuIds = this.collectAllMenuIds();

        this.updateReadonlyStates();
    }

    public async initializeAsync(menus: Menu[], options?: VisibilityInitOptions): Promise<void> {

        const sliceState = { lastYieldAt: Date.now() };
        this.prepareInitialization(menus, options);
        await this.yieldIfNeeded(sliceState);

        const defaultsStartedAt = Date.now();
        const defaultAppliedIds = this.applyConfigDefaults();
        const choiceChanges = new Set<string>();
        this.applyChoiceDefaults(choiceChanges);
        if (choiceChanges.size > 0) {
            this.propagateDefaultsFrom(choiceChanges);
        }
        await this.yieldIfNeeded(sliceState);

        const startupChanges = this.suppressUserValuesHiddenByPromptVisibility();

        const convergeStartedAt = Date.now();
        await this.convergeAsync(null, startupChanges, sliceState);
        const postInitSeeds = new Set<string>(defaultAppliedIds);
        startupChanges.forEach((id) => postInitSeeds.add(id));
        if (postInitSeeds.size > 0) {
            const propagated = this.propagateDefaultsFrom(postInitSeeds);
            if (propagated.size > 0) {
                await this.convergeAsync(propagated, propagated, sliceState);
            }
        }
        const convergedAt = Date.now();
        await this.reselectChoiceDefaultsAfterConvergeAsync(new Set<string>(), sliceState);

        this.rangeReselectedIds.clear();
        this.updateAllVisibility();
        await this.yieldIfNeeded(sliceState);

        await this.runChoiceRepairToFixpointAsync(
            (changed, targetChoices) => {
                this.zeroInvisibleChoiceMemberValues(changed, targetChoices);
                const affectedIds = this.collectAffectedItemsFromSeeds(changed);
                const repairVisOptions = { skipDescendantCheck: true, refreshedChoiceIds: new Set<string>() };
                for (const itemId of affectedIds) {
                    this.updateItemVisibility(itemId, repairVisOptions);
                }
                this.refreshHiddenPromptedAncestors(affectedIds);
            },
            new Set<string>(),
            "CHOICE_MEMBER_INVISIBLE_OFF",
            sliceState
        );

        this.lastAffectedMenuIds = this.collectAllMenuIds();
        this.updateReadonlyStates();

        if (this.lastPhaseMetrics) {
            this.lastPhaseMetrics.initialDefaultsMs = convergeStartedAt - defaultsStartedAt;
            this.lastPhaseMetrics.convergeMs = convergedAt - convergeStartedAt;
            this.lastPhaseMetrics.finalizeVisibilityMs = Date.now() - convergedAt;
        }
    }

    public exportConvergedSnapshot(): ConvergedVisibilitySnapshot {
        return {
            configValues: this.getContext(),
            userValueSymbols: Array.from(this.userValueSymbols),
            userValues: Array.from(this.userValues.entries()),
            valueSuppressedIds: Array.from(this.valueSuppressedIds),
        };
    }

    public getLastPhaseMetrics(): VisibilityPhaseMetrics | null {
        return this.lastPhaseMetrics ? { ...this.lastPhaseMetrics } : null;
    }

    public getDependencyGraph(): ReadonlyDependencyGraph {
        return this.dependencies;
    }

    public restoreConvergedState(
        menus: Menu[],
        snapshot: ConvergedVisibilitySnapshot,
        options?: { sharedDependencyGraph?: ReadonlyDependencyGraph }
    ): void {
        this.prepareInitialization(menus, {
            userValueSymbols: snapshot.userValueSymbols,
            sharedDependencyGraph: options?.sharedDependencyGraph,
        }, snapshot.configValues);
        this.userValues.clear();
        for (const [name, value] of snapshot.userValues) {
            this.userValues.set(name, value);
        }
        this.valueSuppressedIds.clear();
        for (const id of snapshot.valueSuppressedIds) {
            this.valueSuppressedIds.add(id);
        }
        this.rangeReselectedIds.clear();
        this.lastAffectedMenuIds = this.collectAllMenuIds();
    }

    private async yieldIfNeeded(sliceState: { lastYieldAt: number }): Promise<void> {
        const now = Date.now();
        if (now - sliceState.lastYieldAt >= VisibilityManager.ASYNC_YIELD_INTERVAL_MS) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            sliceState.lastYieldAt = Date.now();
        }
    }

    private buildEvaluationIndexes(): void {
        this.clampCandidates = [];
        this.clampWatchersByName.clear();
        this.selectSources = [];
        this.selectSourcesByTarget.clear();
        this.selectWatchersByName.clear();
        this.implySources = [];
        this.implySourcesByTarget.clear();
        this.implyTargetsByWatcherName.clear();
        this.implyTargets = [];
        this.tristateMenus = [];
        this.tristateWatchersByName.clear();
        this.choiceWatchersByName.clear();

        this.rangedMenus = [];
        this.rangeWatchersByName.clear();

        const addWatcher = <T>(map: Map<string, Set<T>>, name: string, item: T): void => {
            if (!name) {
                return;
            }
            let watchers = map.get(name);
            if (!watchers) {
                watchers = new Set<T>();
                map.set(name, watchers);
            }
            watchers.add(item);
        };
        const addExprWatchers = <T>(map: Map<string, Set<T>>, expr: string | undefined, item: T): void => {
            if (!expr || expr.trim() === '') {
                return;
            }
            for (const ref of this.extractReferencedConfigs(expr)) {
                addWatcher(map, ref, item);
            }
        };

        const implyTargetNames = new Set<string>();
        const tristateMenusByName = new Map<string, Menu[]>();

        this.menuById.forEach((menu) => {
            if (menu.type === menuType.tristate) {
                this.tristateMenus.push(menu);
                if (menu.name) {
                    let list = tristateMenusByName.get(menu.name);
                    if (!list) {
                        list = [];
                        tristateMenusByName.set(menu.name, list);
                    }
                    list.push(menu);
                }
            }

            if (menu.name && menu.dependsOn && this.isClampableType(menu.type)) {
                this.clampCandidates.push(menu);
                addExprWatchers(this.clampWatchersByName, menu.dependsOn, menu);

                addWatcher(this.clampWatchersByName, menu.name, menu);
            }

            if (menu.select && menu.select.length > 0) {
                this.selectSources.push(menu);

                if (menu.name) {
                    addWatcher(this.selectWatchersByName, menu.name, menu);
                }

                for (const targetName of menu.select) {
                    if (targetName) {
                        addWatcher(this.selectWatchersByName, targetName, menu);
                        addWatcher(this.selectSourcesByTarget, targetName, menu);
                    }
                }
                addExprWatchers(this.selectWatchersByName, menu.dependsOn, menu);
                if (menu.selectConditions) {
                    for (const condition of Object.values(menu.selectConditions)) {
                        addExprWatchers(this.selectWatchersByName, condition, menu);
                    }
                }
            }

            if (menu.implies && menu.implies.length > 0) {
                this.implySources.push(menu);
                const sourceDepRefs = menu.dependsOn && menu.dependsOn.trim() !== ''
                    ? this.extractReferencedConfigs(menu.dependsOn)
                    : undefined;
                for (const target of menu.implies) {
                    implyTargetNames.add(target);
                    addWatcher(this.implySourcesByTarget, target, menu);
                    if (menu.name) {
                        addWatcher(this.implyTargetsByWatcherName, menu.name, target);
                    }
                    if (sourceDepRefs) {
                        for (const ref of sourceDepRefs) {
                            addWatcher(this.implyTargetsByWatcherName, ref, target);
                        }
                    }
                    addExprWatchers(this.implyTargetsByWatcherName, menu.implyConditions?.[target], target);
                }
            }

            if (menu.ranges && menu.ranges.length > 0) {
                this.rangedMenus.push(menu);
                const addRangeWatcher = (ref: string): void => {
                    addWatcher(this.rangeWatchersByName, ref, menu);
                };
                for (const rangeEntry of menu.ranges) {

                    for (const boundToken of [rangeEntry.lowToken, rangeEntry.highToken]) {
                        if (!boundToken) {
                            continue;
                        }
                        const token = boundToken.trim();
                        if (token === '') {
                            continue;
                        }

                        if (this.menuByName.has(token)) {
                            addRangeWatcher(token);
                        }
                    }
                    if (!rangeEntry.condition) {
                        continue;
                    }
                    for (const ref of this.extractReferencedConfigs(rangeEntry.condition)) {
                        addRangeWatcher(ref);
                    }
                }

                for (const gate of [menu.dependsOn, menu.promptCondition]) {
                    if (!gate || gate.trim() === "") {
                        continue;
                    }
                    for (const ref of this.extractReferencedConfigs(gate)) {
                        addRangeWatcher(ref);
                    }
                }

                if (menu.name) {
                    addRangeWatcher(menu.name);
                }
            }
        });

        implyTargetNames.forEach((name) => {
            addWatcher(this.implyTargetsByWatcherName, name, name);
            for (const menu of this.getMenusByName(name)) {
                this.implyTargets.push(menu);
                addExprWatchers(this.implyTargetsByWatcherName, menu.dependsOn, name);
                addExprWatchers(this.implyTargetsByWatcherName, menu.promptCondition, name);
                const enclosingChoice = this.choiceByMemberId.get(menu.id);
                if (enclosingChoice) {
                    addExprWatchers(this.implyTargetsByWatcherName, enclosingChoice.dependsOn, name);
                    addExprWatchers(this.implyTargetsByWatcherName, enclosingChoice.promptCondition, name);
                }
            }
        });

        tristateMenusByName.forEach((tristateGroup, name) => {
            const groupDepRefs = new Set<string>();
            groupDepRefs.add(name);
            for (const peer of this.getMenusByName(name)) {
                if (this.isClampableType(peer.type) && peer.dependsOn && peer.dependsOn.trim() !== '') {
                    for (const ref of this.extractReferencedConfigs(peer.dependsOn)) {
                        groupDepRefs.add(ref);
                    }
                }
            }
            for (const ref of groupDepRefs) {
                let watchers = this.tristateWatchersByName.get(ref);
                if (!watchers) {
                    watchers = new Set<Menu>();
                    this.tristateWatchersByName.set(ref, watchers);
                }
                for (const menu of tristateGroup) {
                    watchers.add(menu);
                }
            }
        });

        for (const menu of this.tristateMenus) {
            if (!menu.name) {
                addExprWatchers(this.tristateWatchersByName, menu.dependsOn, menu);
            }
            addExprWatchers(this.tristateWatchersByName, menu.promptCondition, menu);
            const enclosingChoice = this.choiceByMemberId.get(menu.id);
            if (enclosingChoice) {
                addExprWatchers(this.tristateWatchersByName, enclosingChoice.dependsOn, menu);
                addExprWatchers(this.tristateWatchersByName, enclosingChoice.promptCondition, menu);
            }
        }

        for (const selector of this.selectSources) {
            const selectorDepNames = selector.dependsOn
                ? this.extractReferencedConfigs(selector.dependsOn)
                : undefined;
            for (const targetName of selector.select ?? []) {
                const tristateTargets = tristateMenusByName.get(targetName);
                if (!tristateTargets) {
                    continue;
                }
                const selectCondition = selector.selectConditions?.[targetName];
                const selectCondNames = selectCondition
                    ? this.extractReferencedConfigs(selectCondition)
                    : undefined;
                for (const target of tristateTargets) {
                    if (selector.name) {
                        addWatcher(this.tristateWatchersByName, selector.name, target);
                    }
                    if (selectorDepNames) {
                        for (const name of selectorDepNames) {
                            addWatcher(this.tristateWatchersByName, name, target);
                        }
                    }
                    if (selectCondNames) {
                        for (const name of selectCondNames) {
                            addWatcher(this.tristateWatchersByName, name, target);
                        }
                    }
                }
            }
        }

        for (const source of this.implySources) {
            const sourceDepNames = source.dependsOn
                ? this.extractReferencedConfigs(source.dependsOn)
                : undefined;
            for (const targetName of source.implies ?? []) {
                const tristateTargets = tristateMenusByName.get(targetName);
                if (!tristateTargets) {
                    continue;
                }
                const implyCondition = source.implyConditions?.[targetName];
                const implyCondNames = implyCondition
                    ? this.extractReferencedConfigs(implyCondition)
                    : undefined;
                for (const target of tristateTargets) {
                    if (source.name) {
                        addWatcher(this.tristateWatchersByName, source.name, target);
                    }
                    if (sourceDepNames) {
                        for (const name of sourceDepNames) {
                            addWatcher(this.tristateWatchersByName, name, target);
                        }
                    }
                    if (implyCondNames) {
                        for (const name of implyCondNames) {
                            addWatcher(this.tristateWatchersByName, name, target);
                        }
                    }
                }
            }
        }

        for (const choice of this.choiceMenus) {
            if (choice.name) {
                addWatcher(this.choiceWatchersByName, choice.name, choice);
            }
            addExprWatchers(this.choiceWatchersByName, choice.dependsOn, choice);
            addExprWatchers(this.choiceWatchersByName, choice.promptCondition, choice);
            if (this.modulesSymbolName) {
                addWatcher(this.choiceWatchersByName, this.modulesSymbolName, choice);
            }
            for (const def of choice.defaults ?? []) {
                addExprWatchers(this.choiceWatchersByName, def.condition, choice);
                if (typeof def.value === 'string') {
                    const targetName = def.value.trim();
                    if (targetName && this.menuByName.has(targetName)) {
                        addWatcher(this.choiceWatchersByName, targetName, choice);
                    }
                }
            }
            for (const child of choice.children ?? []) {
                if (child.name) {
                    addWatcher(this.choiceWatchersByName, child.name, choice);
                }
                addExprWatchers(this.choiceWatchersByName, child.dependsOn, choice);
                addExprWatchers(this.choiceWatchersByName, child.promptCondition, choice);
            }
        }
    }

    private static readonly CLAMPABLE_TYPES: ReadonlySet<menuType> = new Set([
        menuType.bool,
        menuType.tristate,
        menuType.int,
        menuType.hex,
        menuType.string,
    ]);

    private isClampableType(type: menuType): boolean {
        return VisibilityManager.CLAMPABLE_TYPES.has(type);
    }

    private static declaredSymbolType(type: menuType): KconfigSymbolType | null {
        switch (type) {
            case menuType.bool:
                return 'bool';
            case menuType.tristate:
                return 'tristate';
            case menuType.int:
                return 'int';
            case menuType.hex:
                return 'hex';
            case menuType.string:
                return 'string';
            default:
                return null;
        }
    }

    private propagatorIterationLimit(): number {
        return Math.max(VisibilityManager.PROPAGATOR_MIN_ITERATIONS, this.menuById.size + 16);
    }

    private runConvergenceRound(pending: Set<string> | null, changedIds: Set<string>): Set<string> {
        const roundChanged = new Set<string>();

        this.propagateSelectsStep(pending, roundChanged);
        this.propagateDefaultsStep(pending ?? changedIds, roundChanged);

        if (pending === null) {
            this.syncEffectiveRangesStep(null, roundChanged);
            this.enforceDependencyBounds(roundChanged, null);
            this.applyImplyConstraints(roundChanged, null);
            this.updateTristateAllowedValues(roundChanged, null);
            return roundChanged;
        }

        const dirtyNames = this.namesFromIds(pending);
        let syncedRoundChangedSize = 0;
        const syncDirtyNames = () => {
            if (roundChanged.size === syncedRoundChangedSize) {
                return;
            }
            let index = 0;
            for (const id of roundChanged) {
                if (index >= syncedRoundChangedSize) {
                    const menu = this.findMenuById(id);
                    if (menu?.name) {
                        dirtyNames.add(menu.name);
                    }
                }
                index++;
            }
            syncedRoundChangedSize = roundChanged.size;
        };

        syncDirtyNames();
        this.syncEffectiveRangesStep(pending, roundChanged, dirtyNames);

        syncDirtyNames();
        this.enforceDependencyBounds(roundChanged, this.collectClampWatchers(dirtyNames));

        syncDirtyNames();
        this.applyImplyConstraints(roundChanged, undefined, dirtyNames);

        syncDirtyNames();
        this.updateTristateAllowedValues(roundChanged, undefined, dirtyNames);

        return roundChanged;
    }

    private converge(seedIds: Set<string> | null, changedIds: Set<string>): void {
        let pending: Set<string> | null = seedIds;
        let rounds = 0;

        while (rounds < VisibilityManager.CONVERGENCE_MAX_ROUNDS) {
            rounds++;
            const roundChanged = this.runConvergenceRound(pending, changedIds);

            if (roundChanged.size === 0) {

                return;
            }

            roundChanged.forEach((itemId) => changedIds.add(itemId));
            pending = roundChanged;
        }

        Logger.warn(
            `[CONVERGE] value propagation did not reach a fixed point within ` +
            `${VisibilityManager.CONVERGENCE_MAX_ROUNDS} rounds; stopping early. ` +
            `The Kconfig tree likely contains oscillating select/imply/depends-on constraints.`
        );
    }

    private async convergeAsync(
        seedIds: Set<string> | null,
        changedIds: Set<string>,
        sliceState: { lastYieldAt: number }
    ): Promise<void> {
        let pending: Set<string> | null = seedIds;
        let rounds = 0;

        while (rounds < VisibilityManager.CONVERGENCE_MAX_ROUNDS) {
            rounds++;
            const roundChanged = this.runConvergenceRound(pending, changedIds);

            if (roundChanged.size === 0) {
                return;
            }

            roundChanged.forEach((itemId) => changedIds.add(itemId));
            pending = roundChanged;
            await this.yieldIfNeeded(sliceState);
        }

        Logger.warn(
            `[CONVERGE] value propagation did not reach a fixed point within ` +
            `${VisibilityManager.CONVERGENCE_MAX_ROUNDS} rounds; stopping early. ` +
            `The Kconfig tree likely contains oscillating select/imply/depends-on constraints.`
        );
    }

    private reselectChoiceDefaultsAfterConverge(changedIds: Set<string>): void {
        this.runChoiceRepairToFixpoint(
            (reselected, targetChoices) => this.applyChoiceDefaults(reselected, targetChoices),
            changedIds,
            "CHOICE_RESELECT"
        );
    }

    private async reselectChoiceDefaultsAfterConvergeAsync(
        changedIds: Set<string>,
        sliceState: { lastYieldAt: number }
    ): Promise<void> {
        await this.runChoiceRepairToFixpointAsync(
            (reselected, targetChoices) => this.applyChoiceDefaults(reselected, targetChoices),
            changedIds,
            "CHOICE_RESELECT",
            sliceState
        );
    }

    private syncSelectedChoiceMemberValuesAfterConverge(changedIds: Set<string>, targetChoices?: Menu[]): void {
        this.runChoiceRepairToFixpoint(
            (changed, roundChoices) => this.syncSelectedChoiceMemberValuesStep(changed, roundChoices ?? targetChoices),
            changedIds,
            "CHOICE_MEMBER_SYNC"
        );
    }

    private zeroInvisibleChoiceMemberValues(changedIds: Set<string>, targetChoices?: Menu[]): void {
        const choices = targetChoices ?? this.choiceMenus;
        for (const menu of choices) {
            if (menu.type !== menuType.choice || !menu.children) {
                continue;
            }
            for (const child of menu.children) {

                const zeroable =
                    child.type === menuType.bool || child.type === menuType.tristate;
                if (!zeroable || !child.name) {
                    continue;
                }

                if (menu.isVisible !== false) {
                    continue;
                }
                const offValue = this.getDisabledValueForType(child.type);
                const valueChanged = !this.sameMenuValue(child.value, offValue, child.type);

                const flagChanged = child.isDefaultValue !== true;
                if (!valueChanged && !flagChanged) {
                    continue;
                }
                if (valueChanged) {
                    child.value = offValue;
                    this.applyValueToContext(child.name, offValue);
                }
                child.isDefaultValue = true;
                this.markMenuAndPeersChanged(child, changedIds);
            }
        }
    }

    private syncSelectedChoiceMemberValuesStep(changed: Set<string>, targetChoices?: Menu[]): void {
        const choices = targetChoices ?? this.choiceMenus;
        for (const menu of choices) {
            if (menu.type !== menuType.choice || !menu.children || menu.children.length === 0) {
                continue;
            }
            const selectedName = typeof menu.value === "string" ? menu.value.trim() : "";
            if (!selectedName) {
                continue;
            }

            const indexedSelected = this.choiceIndexByMenu.get(menu)?.memberByName.get(selectedName);
            const selected = indexedSelected
                && (indexedSelected.type === menuType.bool || indexedSelected.type === menuType.tristate)
                ? indexedSelected
                : undefined;

            if (!selected || !selected.name || !this.isChoiceMemberVisible(selected, menu)) {
                continue;
            }

            const selectedOnValue = selected.type === menuType.tristate ? "y" : true;
            if (selected.value === selectedOnValue) {
                continue;
            }

            for (const child of menu.children) {

                if (!child.name) {
                    continue;
                }
                const childIsTristate = child.type === menuType.tristate;
                if (child.type !== menuType.bool && !childIsTristate) {
                    continue;
                }
                const onValue = childIsTristate ? "y" : true;
                const offValue = childIsTristate ? "n" : false;
                const isSelected = child === selected;
                const targetValue = isSelected ? onValue : offValue;
                if (this.sameMenuValue(child.value, targetValue, child.type)
                    && this.sameMenuValue(this.configValues[child.name], targetValue, child.type)) {
                    continue;
                }
                child.value = targetValue;
                this.applyValueToContext(child.name, targetValue);

                this.processSelectStatements(child, isSelected, changed);
                this.markMenuAndPeersChanged(child, changed);
            }
        }
    }

    private runChoiceRepairToFixpoint(
        step: (_changed: Set<string>, _targetChoices?: Menu[]) => void,
        changedIds: Set<string>,
        label: string
    ): void {
        let nextTargetChoices: Menu[] | undefined;
        for (let round = 0; round < VisibilityManager.CHOICE_RESELECT_MAX_ROUNDS; round++) {
            const stepChanged = new Set<string>();
            step(stepChanged, nextTargetChoices);
            if (stepChanged.size === 0) {
                return;
            }
            const seeds = new Set<string>(stepChanged);
            this.propagateDefaultsFrom(seeds).forEach(itemId => seeds.add(itemId));
            this.converge(seeds, seeds);
            seeds.forEach((itemId) => changedIds.add(itemId));
            nextTargetChoices = this.collectAffectedChoices(seeds);
            if (nextTargetChoices.length === 0) {
                return;
            }
        }
        Logger.warn(
            `[${label}] choice repair did not settle within ` +
            `${VisibilityManager.CHOICE_RESELECT_MAX_ROUNDS} rounds; stopping early.`
        );
    }

    private async runChoiceRepairToFixpointAsync(
        step: (_changed: Set<string>, _targetChoices?: Menu[]) => void,
        changedIds: Set<string>,
        label: string,
        sliceState: { lastYieldAt: number }
    ): Promise<void> {
        let nextTargetChoices: Menu[] | undefined;
        for (let round = 0; round < VisibilityManager.CHOICE_RESELECT_MAX_ROUNDS; round++) {
            const stepChanged = new Set<string>();
            step(stepChanged, nextTargetChoices);
            if (stepChanged.size === 0) {
                return;
            }
            const seeds = new Set<string>(stepChanged);
            this.propagateDefaultsFrom(seeds).forEach(itemId => seeds.add(itemId));
            await this.convergeAsync(seeds, seeds, sliceState);
            seeds.forEach((itemId) => changedIds.add(itemId));
            nextTargetChoices = this.collectAffectedChoices(seeds);
            if (nextTargetChoices.length === 0) {
                return;
            }
            await this.yieldIfNeeded(sliceState);
        }
        Logger.warn(
            `[${label}] choice repair did not settle within ` +
            `${VisibilityManager.CHOICE_RESELECT_MAX_ROUNDS} rounds; stopping early.`
        );
    }

    private addNamesFromIds(ids: Iterable<string>, target: Set<string>): void {
        for (const id of ids) {
            const menu = this.findMenuById(id);
            if (menu?.name) {
                target.add(menu.name);
            }
        }
    }

    private namesFromIds(ids: Iterable<string>): Set<string> {
        const names = new Set<string>();
        this.addNamesFromIds(ids, names);
        return names;
    }

    private collectClampWatchers(names: Set<string>): Menu[] {
        const frontier: Menu[] = [];
        const seen = new Set<Menu>();
        names.forEach((name) => {
            const watchers = this.clampWatchersByName.get(name);
            if (!watchers) {
                return;
            }
            for (const menu of watchers) {
                if (seen.has(menu)) {
                    continue;
                }
                seen.add(menu);
                frontier.push(menu);
            }
        });
        return frontier;
    }

    private syncEffectiveRangesStep(
        pending: Set<string> | null,
        roundChanged: Set<string>,
        precomputedDirtyNames?: Set<string>
    ): void {
        if (this.rangedMenus.length === 0) {
            return;
        }

        let targets: Menu[];
        if (pending === null) {
            targets = this.rangedMenus;
        } else {
            let names = precomputedDirtyNames;
            if (!names) {
                names = this.namesFromIds(pending);
                this.addNamesFromIds(roundChanged, names);
            }
            targets = [];
            const seen = new Set<Menu>();
            names.forEach((name) => {
                const watchers = this.rangeWatchersByName.get(name);
                if (!watchers) {
                    return;
                }
                for (const menu of watchers) {
                    if (!seen.has(menu)) {
                        seen.add(menu);
                        targets.push(menu);
                    }
                }
            });
        }

        for (const menu of targets) {
            this.syncMenuRange(menu, roundChanged);
        }
    }

    private syncMenuRange(menu: Menu, changed?: Set<string>): void {
        if (!menu.ranges || menu.ranges.length === 0) {
            return;
        }
        const selected = this.resolveActiveRange(menu);
        const current = menu.range;
        const same =
            selected === null
                ? !current || current.length < 2
                : !!current && current.length >= 2 && current[0] === selected[0] && current[1] === selected[1];
        if (!same) {
            menu.range = selected ?? [];

            if (menu.id) {
                this.rangeReselectedIds.add(menu.id);
            }
        }

        this.enforceActiveRangeOnValue(menu, selected, changed);

        this.enforceActiveRangeOnDefaultDrivenValue(menu, changed, selected);
    }

    private enforceActiveRangeOnDefaultDrivenValue(
        menu: Menu,
        changed?: Set<string>,
        activeRange?: RangeBound[] | null
    ): boolean {
        if (menu.type !== menuType.int && menu.type !== menuType.hex) {
            return false;
        }
        if (!menu.name) {
            return false;
        }

        if (menu.isDefaultValue === false) {
            return false;
        }

        if (!this.symbolDirectDepSatisfied(menu)) {
            return false;
        }
        const { value: nextValue } = this.defaultDrivenValue(menu, "runtime", activeRange, true);
        if (this.sameMenuValue(menu.value, nextValue, menu.type)) {
            return false;
        }
        menu.value = nextValue;
        this.applyValueToContext(menu.name, nextValue);
        menu.isDefaultValue = true;
        if (changed) {
            this.markMenuAndPeersChanged(menu, changed);
        }
        return true;
    }

    private enforceActiveRangeOnValue(menu: Menu, activeRange: RangeBound[] | null, changed?: Set<string>): boolean {
        if (menu.type !== menuType.int && menu.type !== menuType.hex) {
            return false;
        }
        if (!menu.name || !this.userValues.has(menu.name)) {
            return false;
        }
        if (!this.symbolDirectDepSatisfied(menu)) {
            return false;
        }
        if (!this.isPromptVisible(menu)) {
            return false;
        }

        const isHex = menu.type === menuType.hex;
        const rawUserValue = this.userValues.get(menu.name);
        const userNumber = VisibilityManager.parseIntHexLiteral(rawUserValue, isHex);
        if (userNumber === null) {

            return false;
        }

        if (VisibilityManager.isWithinRange(userNumber, activeRange)) {
            if (this.sameMenuValue(menu.value, rawUserValue, menu.type)) {
                return false;
            }
            menu.value = rawUserValue;
            this.applyValueToContext(menu.name, rawUserValue);
            menu.isDefaultValue = false;
            if (changed) {
                this.markMenuAndPeersChanged(menu, changed);
            }
            return true;
        }

        const fallbackValue = this.defaultDrivenValue(menu, "runtime", activeRange, true).value;
        if (this.sameMenuValue(menu.value, fallbackValue, menu.type)) {
            return false;
        }
        const previousValue = menu.value;
        menu.value = fallbackValue;
        this.applyValueToContext(menu.name, fallbackValue);
        menu.isDefaultValue = true;
        if (changed) {
            this.markMenuAndPeersChanged(menu, changed);
        }
        const bounds = activeRange && activeRange.length >= 2 ? `[${activeRange[0]}, ${activeRange[1]}]` : "[]";
        Logger.warn(
            `[RANGE_GATE] CONFIG_${menu.name}: user value ${String(rawUserValue)} ignored due to being ` +
            `outside the active range (${bounds}); falling back on the default ` +
            `${JSON.stringify(fallbackValue)} (was ${JSON.stringify(previousValue)})`
        );
        return true;
    }

    private static parseIntHexLiteral(value: unknown, isHex: boolean): bigint | null {
        return parseSymbolValueLiteral(value, isHex ? 16 : 10);
    }

    private static isWithinRange(value: bigint, range: RangeBound[] | null): boolean {
        if (!range || range.length < 2) {
            return true;
        }
        const low = parseRangeBound(range[0]);
        const high = parseRangeBound(range[1]);
        if (low !== null && value < low) {
            return false;
        }
        if (high !== null && value > high) {
            return false;
        }
        return true;
    }

    public resolveActiveRange(menu: Menu): RangeBound[] | null {
        if (!menu.ranges || menu.ranges.length === 0) {
            return null;
        }
        for (const rangeEntry of menu.ranges) {

            if (
                (!rangeEntry.condition || rangeEntry.condition.trim().length === 0) ||
                this.evaluator.evaluate(rangeEntry.condition, false)
            ) {

                const resolved = this.resolveSymbolicRangeBounds(rangeEntry, menu);
                if (resolved) {
                    return resolved;
                }
                continue;
            }
        }
        return null;
    }

    private isBaseN(text: string, base: number): boolean {
        if (text === '') {
            return false;
        }
        const digits = base === 16 ? /^[-+]?(0[xX])?[0-9a-fA-F]+$/ : /^[-+]?[0-9]+$/;
        return digits.test(text);
    }

    private resolveSymbolicRangeBounds(
        rangeEntry: { low: RangeBound; high: RangeBound; lowToken?: string; highToken?: string },
        menu: Menu,
    ): RangeBound[] | null {
        const resolveBound = (canonical: RangeBound, token: string | undefined): RangeBound | null => {

            if (canonical !== undefined && canonical !== null && canonical !== '') {
                return canonical;
            }
            if (!token) {
                return null;
            }
            const text = token.trim();
            if (text === '') {
                return null;
            }

            const asZero = '0';

            const literalBase = menu.type === menuType.hex ? 16 : 10;

            if (!this.menuByName.has(text) && this.isBaseN(text, literalBase)) {
                return text;
            }

            const value = this.configValues[text];
            if (value === undefined || value === null || value === '') {
                return asZero;
            }
            if (typeof value === 'number') {
                return Number.isSafeInteger(value) ? BigInt(value).toString() : asZero;
            }
            if (typeof value === 'string') {
                const trimmed = value.trim();

                const base = menu.type === menuType.hex ? 16 : 10;
                return this.isBaseN(trimmed, base) ? trimmed : asZero;
            }

            return asZero;
        };

        const low = resolveBound(rangeEntry.low, rangeEntry.lowToken);
        const high = resolveBound(rangeEntry.high, rangeEntry.highToken);
        if (low === null || high === null) {
            return null;
        }
        return [low, high];
    }

    private propagateSelectsStep(pending: Set<string> | null, changed: Set<string>): void {
        if (this.selectSources.length === 0) {
            return;
        }

        if (pending === null) {
            for (const selector of this.selectSources) {
                if (this.isSelectorEffectivelyEnabled(selector)) {
                    this.processSelectStatements(selector, true, changed);
                }
            }
            return;
        }

        const selectors = new Set<Menu>();
        const names = this.namesFromIds(pending);
        names.forEach((name) => {
            const watchers = this.selectWatchersByName.get(name);
            if (!watchers) {
                return;
            }
            watchers.forEach((selector) => selectors.add(selector));
        });

        selectors.forEach((selector) => this.processSelectStatements(selector, true, changed));
    }

    private propagateDefaultsStep(pending: Set<string> | null, changed: Set<string>): void {
        if (pending === null || pending.size === 0) {
            return;
        }
        this.propagateDefaultsFrom(pending).forEach((itemId) => changed.add(itemId));
    }

    private enforceDependencyBounds(changedMenus?: Set<string>, frontier?: Menu[] | null): Set<string> {
        const changed = changedMenus ?? new Set<string>();
        const limit = this.propagatorIterationLimit();
        let targets: Menu[] = frontier === undefined || frontier === null ? this.clampCandidates : frontier;
        let iterations = 0;

        while (targets.length > 0) {
            if (iterations >= limit) {
                Logger.warn(
                    `[CLAMP] dependency clamping exceeded ${limit} iterations ` +
                    `(${targets.length} items left); stopping early.`
                );
                break;
            }
            iterations++;

            const roundNames = new Set<string>();
            for (const menu of targets) {
                this.clampMenu(menu, changed, roundNames);
            }

            if (roundNames.size === 0) {
                break;
            }
            targets = this.collectClampWatchers(roundNames);
        }

        return changed;
    }

    private clampMenu(menu: Menu, changed: Set<string>, changedNames: Set<string>): void {
        if (!menu.name || !menu.dependsOn || !this.isClampableType(menu.type)) {
            return;
        }

        const depSatisfied = this.symbolDirectDepSatisfied(menu);

        if (depSatisfied) {
            return;
        }

        if ((menu.type === menuType.bool || menu.type === menuType.tristate)
            && this.hasActiveSelectForcing(menu)) {
            return;
        }

        const forcedValue = this.getDisabledValueForType(menu.type);
        const valueChanged = !this.sameMenuValue(menu.value, forcedValue, menu.type);

        this.markValueSuppressed(menu);

        if (valueChanged) {
            menu.value = forcedValue;
            this.applyValueToContext(menu.name, forcedValue);

            this.syncSymbolState(menu);
            this.markMenuAndPeersChanged(menu, changed);
            changedNames.add(menu.name);
        } else {
            this.applyValueToContext(menu.name, forcedValue);
            this.syncSymbolState(menu);
        }
    }

    private symbolDirectDepSatisfied(menu: Menu): boolean {
        const ownSatisfied = (): boolean =>
            !menu.dependsOn || menu.dependsOn.trim() === '' || this.safeEval(menu.dependsOn);

        if (!menu.name) {
            return ownSatisfied();
        }
        const group = this.getMenusByName(menu.name);
        if (group.length <= 1) {
            return ownSatisfied();
        }

        const contextGen = this.evaluator.contextGeneration;
        const cached = this.directDepResults.get(group);
        if (cached && cached.contextGen === contextGen && this.areSymbolVersionsUnchanged(cached)) {
            return cached.satisfied;
        }

        let satisfied: boolean | undefined;
        for (const node of group) {

            if (!this.isClampableType(node.type)) {
                continue;
            }
            satisfied = !node.dependsOn || node.dependsOn.trim() === '' || this.safeEval(node.dependsOn);
            if (satisfied) {
                break;
            }
        }

        if (satisfied === undefined) {
            return ownSatisfied();
        }
        if (cached) {
            cached.checkedSeq = this.evaluator.bumpSeq;
            cached.contextGen = contextGen;
            cached.satisfied = satisfied;
        } else {
            const deps = this.collectGroupDirectDepDeps(group);
            this.directDepResults.set(group, {
                deps,
                checkedSeq: this.evaluator.bumpSeq,
                contextGen,
                satisfied,
            });
        }
        return satisfied;
    }

    private collectGroupDirectDepDeps(group: Menu[]): string[] {
        const seen = new Set<string>();
        const deps: string[] = [];
        for (const node of group) {
            if (!this.isClampableType(node.type)) {
                continue;
            }
            if (!node.dependsOn || node.dependsOn.trim() === '') {
                return [];
            }
            for (const ref of this.extractReferencedConfigs(node.dependsOn)) {
                if (!seen.has(ref)) {
                    seen.add(ref);
                    deps.push(ref);
                }
            }
        }
        return deps;
    }

    private collectDefaultConditionDeps(rules: NonNullable<Menu["defaults"]>): string[] {
        const seen = new Set<string>();
        const deps: string[] = [];
        for (const def of rules) {
            if (!def.condition || def.condition.trim().length === 0) {
                break;
            }
            for (const ref of this.extractReferencedConfigs(def.condition)) {
                if (!seen.has(ref)) {
                    seen.add(ref);
                    deps.push(ref);
                }
            }
        }
        return deps;
    }

    private areSymbolVersionsUnchanged(entry: {
        deps: string[];
        depSet?: Set<string>;
        checkedSeq: number;
    }): boolean {
        const seq = this.evaluator.bumpSeq;
        if (entry.checkedSeq === seq) {
            return true;
        }
        const deps = entry.deps;
        if (deps.length === 0) {
            entry.checkedSeq = seq;
            return true;
        }
        const bumped = this.evaluator.anyBumpedSince(
            entry.checkedSeq,
            deps,
            () => (entry.depSet ??= new Set(deps))
        );
        if (bumped) {
            return false;
        }
        entry.checkedSeq = seq;
        return true;
    }

    private suppressionKey(menu: Menu): string {
        return menu.id || menu.name;
    }

    private markValueSuppressed(menu: Menu): void {
        if (!menu.name || !this.userValues.has(menu.name)) {
            return;
        }
        const key = this.suppressionKey(menu);
        if (key) {
            this.valueSuppressedIds.add(key);
        }
    }

    private restoreSuppressedUserValue(menu: Menu, changed?: Set<string>): boolean {
        const key = this.suppressionKey(menu);
        if (!key || !this.valueSuppressedIds.has(key)) {
            return false;
        }
        if (!menu.name || !this.userValues.has(menu.name)) {
            this.valueSuppressedIds.delete(key);
            return false;
        }
        if (menu.type === menuType.choice || this.isChoiceMember(menu)) {
            this.valueSuppressedIds.delete(key);
            return false;
        }
        if (!this.symbolDirectDepSatisfied(menu)) {

            return false;
        }

        this.valueSuppressedIds.delete(key);
        const userValue = this.userValues.get(menu.name);
        if (this.sameMenuValue(menu.value, userValue, menu.type)) {
            return false;
        }

        menu.value = userValue;
        this.applyValueToContext(menu.name, userValue);

        menu.isDefaultValue = false;
        this.syncSymbolState(menu);
        if (menu.type === menuType.bool) {
            this.processSelectStatements(menu, userValue === true, changed);
        }
        return true;
    }

    private isChoiceMember(menu: Menu): boolean {
        return Boolean(menu.id) && this.choiceMemberIds.has(menu.id);
    }

    private applyValueToContext(name: string, value: any): void {
        this.configValues[name] = value;
        this.evaluator.setValue(name, value);
    }

    private getDisabledValueForType(type: menuType): any {
        if (type === menuType.bool) {
            return false;
        }
        if (type === menuType.tristate) {
            return 'n';
        }
        return null;
    }

    private isUnsetValue(value: any): boolean {
        return value === null || value === undefined;
    }

    private sameMenuValue(a: any, b: any, type: menuType): boolean {
        if (this.isUnsetValue(a) || this.isUnsetValue(b)) {
            return this.isUnsetValue(a) && this.isUnsetValue(b);
        }
        return this.areMenuValuesEqual(a, b, type);
    }

    private isChoiceMemberVisible(member: Menu, choice?: Menu): boolean {

        if (choice && choice.isVisible === false) {
            return false;
        }
        if (member.promptCondition !== undefined) {
            return member.promptCondition.trim() === ''
                ? true
                : this.evaluator.evaluate(member.promptCondition, true);
        }
        return this.isDependencySatisfiedForChoice(member.dependsOn);
    }

    private isDependencySatisfiedForChoice(dependsOn?: string): boolean {
        if (!dependsOn) {
            return true;
        }
        const trimmed = dependsOn.trim();
        if (trimmed === '' || trimmed === 'y') {
            return true;
        }
        return this.evaluator.evaluate(trimmed, false);
    }

    private choiceSelectionFromDefaults(choice: Menu): { name: string; source: 'default' | 'fallback' } | null {
        const entry = this.choiceIndexByMenu.get(choice);
        const members = entry?.members;
        if (!members || members.length === 0) {
            return null;
        }

        if (choice.isOptional === true || choice.isVisible === false) {
            return null;
        }

        const memberByName = entry.memberByName;
        for (const def of choice.defaults || []) {

            if (def.condition && def.condition.trim().length > 0 && !this.evaluator.evaluate(def.condition, false)) {
                continue;
            }
            const targetName = typeof def.value === 'string' ? def.value.trim() : String(def.value).trim();
            const member = memberByName.get(targetName);
            if (member && this.isChoiceMemberVisible(member, choice)) {
                return { name: member.name as string, source: 'default' };
            }
        }

        for (const member of members) {
            if (this.isChoiceMemberVisible(member, choice)) {
                return { name: member.name as string, source: 'fallback' };
            }
        }
        return null;
    }

    private choiceTriValue(choice: Menu): number {

        if (choice.isVisible === false) {
            return 0;
        }
        const visibility = 2;
        let val = choice.isOptional === true ? 0 : 1;

        const userRaised = (choice.children || []).some(
            child =>
                (child.type === menuType.bool && child.value === true && child.isDefaultValue !== true)
                || (child.type === menuType.tristate && child.value === "y" && child.isDefaultValue !== true)
        );
        if (userRaised) {
            val = Math.max(val, 2);
        }
        val = Math.min(val, visibility);

        const modulesAvailable = this.isModulesEnabled();
        const effectiveType =
            choice.choiceType === menuType.tristate && !modulesAvailable
                ? menuType.bool
                : choice.choiceType;
        if (val === 1 && effectiveType !== menuType.tristate) {
            return 2;
        }
        return val;
    }

    private applyChoiceDefaults(changes?: Set<string>, targetChoices?: Menu[]): void {

        const choices = targetChoices ?? this.choiceMenus;
        for (const menu of choices) {
            if (menu.type === 'choice' && menu.children && menu.children.length > 0) {

                const childNames = this.choiceIndexByMenu.get(menu)?.childNames;
                if (!childNames || childNames.size === 0) {
                    continue;
                }
                let selectedName: string | null = null;
                let selectionSource: 'child' | 'value' | 'default' | 'fallback' | null = null;

                const fromDefaults = this.choiceSelectionFromDefaults(menu);

                for (const child of menu.children) {

                    const childOn =
                        child.type === menuType.bool
                            ? child.value === true
                            : child.type === menuType.tristate && child.value === "y";
                    if (childOn && childNames.has(child.name)) {
                        if (child.isDefaultValue === true && fromDefaults) {
                            continue;
                        }
                        selectedName = child.name;
                        selectionSource = 'child';
                    }
                }

                const choiceTriValue = this.choiceTriValue(menu);
                if (choiceTriValue !== 2) {

                    selectedName = null;
                    selectionSource = null;
                    for (const child of menu.children) {
                        if (child.type !== menuType.bool && child.type !== menuType.tristate) {
                            continue;
                        }

                        const userValue = child.name ? this.userValues.get(child.name) : undefined;
                        const keepUser =
                            userValue !== undefined
                            && this.triStrengthOfValue(userValue) > 0;
                        const offValue = keepUser ? userValue : this.getDisabledValueForType(child.type);

                        const nextIsDefault = !keepUser;
                        const valueChanged = !this.sameMenuValue(child.value, offValue, child.type);
                        const flagChanged = child.isDefaultValue !== nextIsDefault;
                        if (valueChanged || flagChanged) {
                            if (valueChanged) {
                                child.value = offValue;
                                if (child.name) {
                                    this.applyValueToContext(child.name, offValue);
                                }
                            }
                            child.isDefaultValue = nextIsDefault;
                            if (changes) {
                                changes.add(child.id);
                            }
                        }
                    }
                    continue;
                }

                if (!selectedName) {

                    const rememberedByContainer = menu.value
                        && typeof menu.value === 'string'
                        && childNames.has(menu.value)
                        && !(menu.isDefaultValue === true && fromDefaults);
                    if (rememberedByContainer) {
                        selectedName = menu.value as string;
                        selectionSource = 'value';
                    } else if (fromDefaults) {
                        selectedName = fromDefaults.name;
                        selectionSource = fromDefaults.source;
                    } else if (menu.isOptional === true) { /* intentionally empty */
                    } else { /* intentionally empty */
                    }
                }

                if (selectedName) {
                    if (menu.value !== selectedName) {
                        menu.value = selectedName;

                        if (changes) {
                            changes.add(menu.id);
                        }
                    }

                    if (selectionSource === 'child') {
                        menu.isDefaultValue = false;
                    } else if (selectionSource === 'default' || selectionSource === 'fallback') {
                        menu.isDefaultValue = true;
                    } else if (selectionSource === 'value') {

                        if (menu.isDefaultValue === undefined) {
                            menu.isDefaultValue = false;
                        }
                    }
                }

                if (selectedName) {
                    for (const child of menu.children) {

                        const childIsTristate = child.type === menuType.tristate;
                        if (child.type !== menuType.bool && !childIsTristate) {
                            continue;
                        }
                        const isSelected = child.name === selectedName;
                        const targetValue = childIsTristate
                            ? (isSelected ? "y" : "n")
                            : isSelected;
                        if (!this.sameMenuValue(this.configValues[child.name], targetValue, child.type)
                            || !this.sameMenuValue(child.value, targetValue, child.type)) {
                            this.configValues[child.name] = targetValue;
                            child.value = targetValue;
                            this.applyValueToContext(child.name, targetValue);

                            if (selectionSource === 'child') {
                                child.isDefaultValue = false;
                            } else if (selectionSource === 'default' || selectionSource === 'fallback') {
                                child.isDefaultValue = isSelected;
                            }
                            if (changes) {
                                changes.add(child.id);
                            }
                        }
                    }
                }
            }
        }

    }

    private parseDefaultForType(value: any, type: menuType): any {
        if (value === undefined || value === null) {
            return value;
        }

        const quotedBody = getQuotedKconfigStringBody(value);
        if (quotedBody !== undefined) {
            switch (type) {
                case menuType.bool:
                    return quotedBoolDefaultValue(quotedBody);
                case menuType.tristate:
                    return quotedTristateDefaultValue(quotedBody);
                case menuType.int:
                case menuType.hex:

                    return quotedBody;
                default:

                    break;
            }
        }

        const numericLiteral = typeof value === "string"
            ? this.numericDefaultLiteral(value)
            : (typeof value === "number" ? value : null);
        if (numericLiteral !== null && (type === menuType.bool || type === menuType.tristate)) {
            return type === menuType.bool ? false : "n";
        }

        if (isKconfigExpression(value)) {
            const trimmedExpr = typeof value === "string" ? value.trim() : "";
            const lowerExpr = trimmedExpr.toLowerCase();
            if (
                (type === menuType.bool || type === menuType.tristate) &&
                (lowerExpr === "true" || lowerExpr === "false" || lowerExpr === "yes" || lowerExpr === "no") &&
                !Object.prototype.hasOwnProperty.call(this.configValues, trimmedExpr)
            ) {
                return type === menuType.bool ? false : "n";
            }
            switch (type) {
                case menuType.bool:
                    return this.evaluator.evaluate(value, false);
                case menuType.tristate:
                    return this.triFromEvaluator(value);
                default:

                    break;
            }
        }

        const resolved = this.resolveDefaultReference(value);
        const v = typeof resolved === 'string' ? resolved.trim() : resolved;

        switch (type) {
            case menuType.bool:
                if (typeof resolved === 'boolean') return resolved;
                if (typeof resolved === 'number') return resolved !== 0;
                if (typeof v === 'string') {
                    const lower = v.toLowerCase();
                    if (lower === 'y' || lower === 'yes' || lower === 'true' || lower === '1') return true;
                    if (lower === 'n' || lower === 'no' || lower === 'false' || lower === '0') return false;

                    if (lower === 'm') return true;
                }

                return false;
            case menuType.tristate:
                if (typeof resolved === 'string') {
                    const lower = resolved.toLowerCase();
                    if (lower === 'y' || lower === 'm' || lower === 'n') return lower;
                    if (lower === 'true') return 'y';
                    if (lower === 'false') return 'n';
                }
                if (typeof resolved === 'boolean') {
                    return resolved ? 'y' : 'n';
                }
                if (typeof resolved === 'number') {
                    if (resolved >= 2) return 'y';
                    if (resolved === 1) return 'm';
                    return 'n';
                }
                return 'n';
            case menuType.int:
                if (typeof resolved === 'number') return resolved;

                if (resolved === null || resolved === undefined || v === '') {
                    return '';
                }
                if (typeof v === 'string') {

                    const exact = parseSymbolValueLiteral(v, 10);
                    if (exact !== null) {
                        const asNumber = Number(exact);
                        if (Number.isSafeInteger(asNumber) && BigInt(asNumber) === exact && String(asNumber) === v) {
                            return asNumber;
                        }
                    }

                    return v;
                }
                return 0;
            case menuType.hex:

                if (resolved === null || resolved === undefined || v === '') {
                    return '';
                }
                if (typeof v === 'string') {
                    if (v.startsWith('0x') || v.startsWith('0X')) {
                        return v;
                    }

                    if (parseSymbolValueLiteral(v, 16) !== null) {
                        return v;
                    }

                    return '0x0';
                }
                if (typeof resolved === 'number') {

                    const numeric = parseSymbolValueLiteral(resolved, 16);
                    return numeric === null ? '0x0' : formatRangeBound(numeric, 16);
                }
                return '0x0';
            case menuType.string:
                if (typeof resolved === 'string') {
                    return getQuotedKconfigStringBody(resolved) ?? resolved;
                }
                if (resolved === null || resolved === undefined) {
                    return '';
                }
                return String(resolved);
            default:
                return resolved;
        }
    }

    private numericDefaultLiteral(raw: unknown): number | null {
        if (typeof raw === 'number') {
            return Number.isFinite(raw) ? raw : null;
        }
        if (typeof raw !== 'string') {
            return null;
        }
        let text = raw.trim();

        const quoted = /^"(.*)"$/.exec(text) ?? /^'(.*)'$/.exec(text);
        if (quoted) {
            text = quoted[1].trim();
        }

        if (/^-?\d+$/.test(text)) {
            return Number(text);
        }
        if (/^-?0[xX][0-9a-fA-F]+$/.test(text)) {
            const negative = text.startsWith("-");
            const magnitude = parseInt(negative ? text.slice(1) : text, 16);
            return negative ? -magnitude : magnitude;
        }
        return null;
    }

    private triFromEvaluator(expression: string): "y" | "m" | "n" {
        const strength = this.evaluator.evaluateTri(expression, undefined, false);
        return strength >= 2 ? "y" : strength === 1 ? "m" : "n";
    }

    private resolveDefaultReference(rawValue: any): any {
        if (typeof rawValue !== 'string') {
            return rawValue;
        }

        const trimmed = rawValue.trim();
        if (getQuotedKconfigStringBody(trimmed) !== undefined) {
            return rawValue;
        }

        if (KCONFIG_SYMBOL_REFERENCE_RE.test(trimmed) && trimmed !== 'y' && trimmed !== 'm' && trimmed !== 'n') {
            if (Object.prototype.hasOwnProperty.call(this.configValues, trimmed)) {
                return this.configValues[trimmed];
            }
        }

        return rawValue;
    }

    private getFallbackValueForType(type: menuType): any {
        switch (type) {
            case menuType.bool:
                return false;
            case menuType.tristate:
                return 'n';

            case menuType.int:
            case menuType.hex:
                return '';
            case menuType.string:
                return '';
            default:
                return null;
        }
    }

    private selectEffectiveDefault(menu: Menu): { value: any; condition?: string } | null {
        if (!menu.defaults || menu.defaults.length === 0) {
            return null;
        }

        const rules = menu.defaults;
        if (!isSharedDefaults(rules)) {
            return this.firstMatchingDefault(rules);
        }
        const contextGen = this.evaluator.contextGeneration;
        const cached = this.defaultMatches.get(rules);
        if (cached && cached.contextGen === contextGen && this.areSymbolVersionsUnchanged(cached)) {
            return cached.match;
        }
        const match = this.firstMatchingDefault(rules);
        if (cached) {
            cached.checkedSeq = this.evaluator.bumpSeq;
            cached.contextGen = contextGen;
            cached.match = match;
        } else {
            const deps = this.collectDefaultConditionDeps(rules);
            this.defaultMatches.set(rules, {
                deps,
                checkedSeq: this.evaluator.bumpSeq,
                contextGen,
                match,
            });
        }
        return match;
    }

    private firstMatchingDefault(rules: NonNullable<Menu["defaults"]>) {
        for (const def of rules) {
            let ok = true;
            if (def.condition && def.condition.trim().length > 0) {

                ok = this.evaluator.evaluate(def.condition, false);
            }
            if (ok) {
                return def;
            }
        }

        return null;
    }

    private areMenuValuesEqual(a: any, b: any, type: menuType): boolean {
        if (a === b) {
            return true;
        }
        if (type === menuType.int) {

            if (a === '' || b === '' || a === null || a === undefined || b === null || b === undefined) {
                return false;
            }

            const exactA = parseSymbolValueLiteral(a, 10);
            const exactB = parseSymbolValueLiteral(b, 10);
            if (exactA !== null && exactB !== null) {
                return exactA === exactB;
            }
            return Number(a) === Number(b);
        }

        return a === b;
    }

    private applyConfigDefaults(): Set<string> {
        let updatedCount = 0;
        const appliedIds = new Set<string>();

        walkMenus(this.allMenus, (menu) => {
            if (!menu.name || menu.type === menuType.menu) {
                return;
            }

            if (menu.type === menuType.choice) {
                return;
            }

            const hasDefaults = !!(menu.defaults && menu.defaults.length > 0);
            const shouldInit = menu.value === undefined || menu.value === null;
            if (!shouldInit && menu.isDefaultValue !== undefined) {
                return;
            }

            const effectiveDefault = hasDefaults ? this.selectEffectiveDefault(menu) : null;

            if (shouldInit) {
                const resolvedValue = effectiveDefault
                    ? this.parseDefaultForType(effectiveDefault.value, menu.type)
                    : this.getFallbackValueForType(menu.type);
                menu.value = resolvedValue;
                this.configValues[menu.name] = resolvedValue;
                this.evaluator.setValue(menu.name, resolvedValue);
                menu.isDefaultValue = true;
                this.syncSymbolState(menu);
                if (menu.id && !this.sameMenuValue(resolvedValue, this.getFallbackValueForType(menu.type), menu.type)) {
                    appliedIds.add(menu.id);
                }
                updatedCount++;
            } else if (menu.isDefaultValue === undefined) {
                menu.isDefaultValue = hasDefaults ? effectiveDefault !== null : false;
            }
        });
        return appliedIds;
    }

    private reapplyDefaultsForMenu(menu: Menu, changed?: Set<string>): boolean {
        if (!menu.name || menu.type === menuType.menu) {
            return false;
        }

        if (menu.type === menuType.choice) {
            return false;
        }
        if (menu.autoSelectedValue) {
            return false;
        }

        const vis = this.isSymbolPromptVisible(menu);

        if ((menu.isDefaultValue === false || (menu.name && this.userValueSymbols.has(menu.name))) && vis) {
            return this.restoreSuppressedUserValue(menu, changed);
        }

        if (menu.name && this.userValueSymbols.has(menu.name)) {
            this.markValueSuppressed(menu);
        }

        if (menu.type === menuType.bool && this.isChoiceMember(menu)) {
            if (vis) {
                return false;
            }
            const offValue = this.getDisabledValueForType(menu.type);
            if (this.sameMenuValue(menu.value, offValue, menu.type)) {
                return false;
            }
            menu.value = offValue;
            this.applyValueToContext(menu.name, offValue);
            menu.isDefaultValue = true;
            this.syncSymbolState(menu);
            if (changed) {
                this.markMenuAndPeersChanged(menu, changed);
            }
            this.processSelectStatements(menu, false, changed);
            return true;
        }

        const { value: nextValue } = this.defaultDrivenValue(menu, "runtime");

        if (this.sameMenuValue(menu.value, nextValue, menu.type)) {
            return false;
        }

        menu.value = nextValue;
        this.configValues[menu.name] = nextValue;
        this.evaluator.setValue(menu.name, nextValue);
        menu.isDefaultValue = true;
        this.syncSymbolState(menu);
        if (changed) {
            this.markMenuAndPeersChanged(menu, changed);
        }

        if (menu.type === menuType.bool) {
            this.processSelectStatements(menu, nextValue === true, changed);
        }
        return true;
    }

    public getDefaultDrivenValues(): Map<string, unknown> {
        const defaults = new Map<string, unknown>();
        const computedSymbolNames = new Set<string>();
        walkMenus(this.allMenus, (menu) => {
            if (!menu.name || menu.type === menuType.menu) {
                return;
            }
            const isChoiceMember = this.isChoiceMember(menu);
            if (menu.type !== menuType.choice && !isChoiceMember && computedSymbolNames.has(menu.name)) {
                return;
            }

            if (isChoiceMember) {
                const off = this.getDisabledValueForType(menu.type);
                defaults.set(menu.name, off);
                return;
            }

            defaults.set(menu.name, this.applyStrDefaultForcing(menu, this.defaultDrivenValue(menu, "baseline").value));
            if (menu.type !== menuType.choice) {
                computedSymbolNames.add(menu.name);
            }
        });
        return defaults;
    }

    private applyStrDefaultForcing(menu: Menu, value: unknown): unknown {
        if (menu.type !== menuType.bool && menu.type !== menuType.tristate) {
            return value;
        }
        if (this.isChoiceMember(menu)) {
            return value;
        }

        const revDepStrength = this.remainingSelectorsMaxStrength(menu, "");
        const implyStrength = this.getActiveImplyStrength(menu, { ignoreDirectDep: true });
        const baseStrength = this.triStrengthOfBaselineValue(menu.type, value);
        const strength = Math.max(revDepStrength, implyStrength, baseStrength);
        if (strength <= 0) {
            return value;
        }
        if (menu.type === menuType.bool) {
            return true;
        }
        if (strength >= 2) {
            return "y";
        }

        return this.isModulesEnabled() ? "m" : "y";
    }

    private remainingSelectorsMaxStrength(target: Menu, excludeSelectorName: string): number {
        if (!target.name || !target.selectedBy || target.selectedBy.length === 0) {
            return 0;
        }
        let peak = 0;
        for (const selectorName of target.selectedBy) {
            if (selectorName === excludeSelectorName) {
                continue;
            }
            if (!this.isSelectActive(selectorName, target.name)) {
                continue;
            }
            for (const sel of this.getMenusByName(selectorName)) {
                const strength = this.triStrengthOfValue(sel.value);
                if (strength > peak) {
                    peak = strength;
                    if (peak >= 2) {
                        return 2;
                    }
                }
            }
        }
        return peak;
    }

    private triStrengthOfValue(value: unknown): number {
        if (value === true || value === "y" || value === 2) {
            return 2;
        }
        if (value === "m" || value === 1) {
            return 1;
        }
        return 0;
    }

    private triStrengthOfBaselineValue(type: menuType, value: unknown): number {
        if (type === menuType.bool) {
            return value === true || value === "y" || value === 2 ? 2 : 0;
        }
        if (type === menuType.tristate) {
            if (value === "y" || value === true || value === 2) {
                return 2;
            }
            return value === "m" || value === 1 ? 1 : 0;
        }
        return 0;
    }

    private getActiveImplyStrength(target: Menu, opts?: { ignoreDirectDep?: boolean }): number {
        if (!target.name || (target.type !== menuType.bool && target.type !== menuType.tristate)) {
            return 0;
        }

        if (!opts?.ignoreDirectDep && !this.symbolDirectDepSatisfied(target)) {
            return 0;
        }
        return this.computeMaxImplyStrengthFromSources(target.name);
    }

    private computeMaxImplyStrengthFromSources(targetName: string): number {
        const sources = this.implySourcesByTarget.get(targetName);
        if (!sources || sources.size === 0) {
            return 0;
        }
        let strength = 0;
        for (const source of sources) {
            let sourceStrength = this.getMenuTriStrength(source);
            if (sourceStrength <= 0) {
                continue;
            }
            if (source.dependsOn && !this.safeEval(source.dependsOn)) {
                continue;
            }
            const condition = source.implyConditions?.[targetName];
            if (condition && !this.safeEval(condition)) {
                continue;
            }
            if (source.type === menuType.bool && sourceStrength > 0) {
                sourceStrength = 2;
            }
            if (sourceStrength > strength) {
                strength = sourceStrength;
                if (strength >= 2) {
                    break;
                }
            }
        }
        return strength;
    }

    private defaultDrivenValue(
        menu: Menu,
        mode: DefaultDrivenValueMode,
        activeRange?: RangeBound[] | null,
        precomputedDepsSatisfied?: boolean
    ): { value: unknown; effectiveDefault: { value: unknown; condition?: string } | null } {

        const depsSatisfied = precomputedDepsSatisfied ?? this.symbolDirectDepSatisfied(menu);
        const hasDefaults = !!(menu.defaults && menu.defaults.length > 0);
        const effectiveDefault = depsSatisfied && hasDefaults ? this.selectEffectiveDefault(menu) : null;
        let rawValue = effectiveDefault
            ? this.parseDefaultForType(effectiveDefault.value, menu.type)
            : (depsSatisfied
                ? this.getFallbackValueForType(menu.type)
                : this.getDisabledValueForType(menu.type));

        if (!depsSatisfied && (menu.type === menuType.bool || menu.type === menuType.tristate)) {
            const selectPeak = this.remainingSelectorsMaxStrength(menu, "");
            if (selectPeak > 0) {
                rawValue = menu.type === menuType.bool ? true : (selectPeak >= 2 ? "y" : "m");
            }
        }

        const value = mode === "runtime" && depsSatisfied
            ? this.clampDefaultDrivenValueToActiveRange(menu, rawValue, activeRange)
            : rawValue;
        return { value, effectiveDefault };
    }

    private clampDefaultDrivenValueToActiveRange(
        menu: Menu,
        value: unknown,
        precomputedActiveRange?: RangeBound[] | null
    ): unknown {
        if (menu.type !== menuType.int && menu.type !== menuType.hex) {
            return value;
        }

        const activeRange = precomputedActiveRange !== undefined
            ? precomputedActiveRange
            : (menu.ranges && menu.ranges.length > 0
                ? this.resolveActiveRange(menu)
                : (menu.range && menu.range.length >= 2 ? menu.range : null));
        if (!activeRange || activeRange.length < 2) {
            return value;
        }
        const isHex = menu.type === menuType.hex;

        const numeric = parseSymbolValueLiteral(value, isHex ? 16 : 10) ?? 0n;
        const clamped = clampToRangeBounds(numeric, activeRange);
        if (clamped === numeric) {

            return value;
        }
        if (isHex) {
            return formatRangeBound(clamped, 16);
        }

        const asNumber = Number(clamped);
        return Number.isSafeInteger(asNumber) && BigInt(asNumber) === clamped
            ? asNumber
            : formatRangeBound(clamped, 10);
    }

    private isPromptVisible(menu: Menu): boolean {

        const enclosingChoice = this.choiceByMemberId.get(menu.id);
        if (enclosingChoice && enclosingChoice.isVisible === false) {
            return false;
        }
        const condition = menu.promptCondition;
        if (condition === undefined || condition.trim() === '') {
            return true;
        }
        return this.evaluator.evaluate(condition, true);
    }

    private isSymbolPromptVisible(menu: Menu): boolean {
        if (!menu.name || menu.type === menuType.choice) {
            return this.isPromptVisible(menu);
        }
        const group = this.getMenusByName(menu.name);
        if (group.length <= 1) {
            return this.isPromptVisible(menu);
        }
        for (const peer of group) {
            if (peer.type === menuType.choice) {
                continue;
            }
            if (this.isPromptVisible(peer)) {
                return true;
            }
        }
        return false;
    }

    private suppressUserValuesHiddenByPromptVisibility(): Set<string> {
        const changed = new Set<string>();
        if (this.userValueSymbols.size === 0) {
            return changed;
        }
        for (const symbolName of this.userValueSymbols) {
            const group = this.getMenusByName(symbolName);
            const primary = group.find(
                (m) => m.type !== menuType.menu && m.type !== menuType.choice && m.type !== menuType.comment
            );
            if (!primary) {
                continue;
            }
            if (group.some((m) => m.autoSelectedValue !== undefined)) {
                continue; // select 强制值优先于用户值（rev_dep 在 vis 之后照常生效）
            }
            if (this.isSymbolPromptVisible(primary)) {
                continue;
            }

            for (const menu of group) {
                if (menu.type === menuType.menu || menu.type === menuType.choice || menu.type === menuType.comment) {
                    continue;
                }
                this.markValueSuppressed(menu);
            }
            const { value: nextValue } = this.defaultDrivenValue(primary, "runtime");
            const valueChanged = !this.sameMenuValue(primary.value, nextValue, primary.type);
            if (valueChanged) {
                primary.value = nextValue;
                if (primary.name) {
                    this.applyValueToContext(primary.name, nextValue);
                }
                this.markMenuAndPeersChanged(primary, changed);
            }
            primary.isDefaultValue = true;
            this.syncSymbolState(primary);
            if (primary.type === menuType.bool) {
                this.processSelectStatements(primary, nextValue === true, changed);
            }
        }
        return changed;
    }

    private propagateDefaultsFrom(configIds: string | Iterable<string>): Set<string> {
        const changed = new Set<string>();
        const queue: string[] = typeof configIds === 'string' ? [configIds] : Array.from(configIds);
        const visited = new Set<string>();
        const visitedNames = new Set<string>();
        let queueIndex = 0;

        const markChanged = (menu: Menu) => {
            if (menu.id) {
                changed.add(menu.id);
            }
            if (menu.name && !visitedNames.has(menu.name)) {
                visitedNames.add(menu.name);
                for (const peer of this.getMenusByName(menu.name)) {
                    if (peer.id) {
                        changed.add(peer.id);
                    }
                }
            }
        };

        const enqueuedPeerNames = new Set<string>();
        while (queueIndex < queue.length) {
            const current = queue[queueIndex++];
            if (visited.has(current)) {
                continue;
            }
            visited.add(current);

            const currentMenu = this.findMenuById(current);
            if (currentMenu?.name && !enqueuedPeerNames.has(currentMenu.name)) {
                enqueuedPeerNames.add(currentMenu.name);
                for (const peer of this.getMenusByName(currentMenu.name)) {
                    if (peer.id && !visited.has(peer.id)) {
                        queue.push(peer.id);
                    }
                }
            }

            const depInfo = this.dependencies.get(current);
            if (!depInfo) {
                continue;
            }

            for (const dependentId of depInfo.valueDefaultDependents) {
                const dependentMenu = this.findMenuById(dependentId);
                if (!dependentMenu) {
                    continue;
                }
                const changedHere = this.reapplyDefaultsForMenu(dependentMenu, changed);
                if (changedHere) {
                    markChanged(dependentMenu);
                    queue.push(dependentId);
                }
            }

            for (const dependentId of depInfo.promptOnlyDefaultDependents) {
                const dependentMenu = this.findMenuById(dependentId);
                if (!dependentMenu) {
                    continue;
                }
                const needsPromptVisCheck =
                    dependentMenu.isDefaultValue === false ||
                    (dependentMenu.name ? this.userValueSymbols.has(dependentMenu.name) : false) ||
                    (dependentMenu.type === menuType.bool && this.isChoiceMember(dependentMenu));
                if (!needsPromptVisCheck) {
                    continue;
                }
                const changedHere = this.reapplyDefaultsForMenu(dependentMenu, changed);
                if (changedHere) {
                    markChanged(dependentMenu);
                    queue.push(dependentId);
                }
            }
        }

        return changed;
    }

    public updateValue(configId: string, newValue: any): Menu[] {

        const menu = this.findMenuById(configId);
        const valueChangeSeeds = new Set<string>();
        const needsFullVisibilityRefresh = !configId || !menu;

        let choiceSelectionChanges = new Set<string>();
        if (menu) {
            menu.value = newValue;

            if (menu.type !== menuType.choice) {
                this.configValues[menu.name] = newValue;
                this.evaluator.setValue(menu.name, newValue);
            }
            menu.isDefaultValue = false;
            this.markMenuAndPeersChanged(menu, valueChangeSeeds);

            if (menu.name && menu.type !== menuType.choice) {
                this.userValueSymbols.add(menu.name);

                this.userValues.set(menu.name, newValue);
                this.valueSuppressedIds.delete(this.suppressionKey(menu));
            }

            if (menu.autoSelectedValue !== undefined) {
                menu.autoSelectedValue = undefined;
                menu.autoSelectedPreviousValue = undefined;
                menu.autoSelectedPreviousWasDefault = undefined;
            }

            if (menu.type === menuType.choice) {
                choiceSelectionChanges = this.applyChoiceSelection(menu, newValue);
            }

            this.syncSymbolState(menu);

            if (menu.type === menuType.bool) {
                const isEnabled = newValue === true;
                this.processSelectStatements(menu, isEnabled, valueChangeSeeds);
            }
        }

        const defaultSeeds = new Set<string>();
        if (configId) {
            defaultSeeds.add(configId);
        }
        choiceSelectionChanges.forEach((itemId) => {
            defaultSeeds.add(itemId);
            valueChangeSeeds.add(itemId);
        });
        this.propagateDefaultsFrom(defaultSeeds).forEach(itemId => valueChangeSeeds.add(itemId));

        const choiceChanges = new Set<string>();
        const initialChoices = needsFullVisibilityRefresh
            ? undefined
            : this.collectAffectedChoices(valueChangeSeeds);
        this.applyChoiceDefaults(choiceChanges, initialChoices);
        if (choiceChanges.size > 0) {
            this.propagateDefaultsFrom(choiceChanges).forEach(itemId => valueChangeSeeds.add(itemId));
            choiceChanges.forEach(itemId => valueChangeSeeds.add(itemId));
        }

        this.converge(needsFullVisibilityRefresh ? null : new Set(valueChangeSeeds), valueChangeSeeds);

        this.syncSelectedChoiceMemberValuesAfterConverge(
            valueChangeSeeds,
            needsFullVisibilityRefresh ? undefined : this.collectAffectedChoices(valueChangeSeeds)
        );

        const visibilityTargets = needsFullVisibilityRefresh
            ? this.collectAllMenuIds()
            : this.collectAffectedItemsFromSeeds(valueChangeSeeds);

        const incrementalVisibilityOptions = {
            skipDescendantCheck: true,
            refreshedChoiceIds: new Set<string>(),
        };
        for (const itemId of visibilityTargets) {
            this.updateItemVisibility(itemId, incrementalVisibilityOptions);
        }
        this.refreshHiddenPromptedAncestors(visibilityTargets);

        for (let round = 0; round < VisibilityManager.CHOICE_RESELECT_MAX_ROUNDS; round++) {
            const choicesNeedingSelection = this.choiceMenus.filter((choice) => {
                if (choice.isVisible !== true) {
                    return false;
                }
                if (choice.value === null || choice.value === undefined) {
                    return true;
                }
                if (choice.isDefaultValue === true && typeof choice.value === "string") {
                    const selectedChild = choice.children?.find((c) => c.name === choice.value);
                    return !selectedChild || selectedChild.isVisible === false;
                }
                return false;
            });
            if (choicesNeedingSelection.length === 0) {
                break;
            }
            const postVisibilityChoiceChanges = new Set<string>();
            this.runChoiceRepairToFixpoint(
                (reselected) => this.applyChoiceDefaults(reselected, choicesNeedingSelection),
                postVisibilityChoiceChanges,
                "POST_VISIBILITY_CHOICE_SELECT"
            );
            if (postVisibilityChoiceChanges.size === 0) {
                break;
            }
            postVisibilityChoiceChanges.forEach((itemId) => valueChangeSeeds.add(itemId));
            const extraVisibilityTargets = needsFullVisibilityRefresh
                ? this.collectAllMenuIds()
                : this.collectAffectedItemsFromSeeds(postVisibilityChoiceChanges);
            const roundVisibilityOptions = {
                skipDescendantCheck: true,
                refreshedChoiceIds: new Set<string>(),
            };
            for (const itemId of extraVisibilityTargets) {
                this.updateItemVisibility(itemId, roundVisibilityOptions);
            }
            this.refreshHiddenPromptedAncestors(extraVisibilityTargets);
        }

        this.syncSelectedChoiceMemberValuesAfterConverge(
            valueChangeSeeds,
            needsFullVisibilityRefresh ? undefined : this.collectAffectedChoices(valueChangeSeeds)
        );

        this.runChoiceRepairToFixpoint(
            (changed, roundChoices) => {
                this.zeroInvisibleChoiceMemberValues(
                    changed,
                    roundChoices ?? (needsFullVisibilityRefresh ? undefined : this.collectAffectedChoices(valueChangeSeeds))
                );

                const affectedIds = this.collectAffectedItemsFromSeeds(changed);
                const repairVisOptions = {
                    skipDescendantCheck: true,
                    refreshedChoiceIds: new Set<string>(),
                };
                for (const itemId of affectedIds) {
                    this.updateItemVisibility(itemId, repairVisOptions);
                }
                this.refreshHiddenPromptedAncestors(affectedIds);
            },
            valueChangeSeeds,
            "CHOICE_MEMBER_INVISIBLE_OFF"
        );

        const readonlyCandidates = needsFullVisibilityRefresh
            ? this.collectAllMenuIds()
            : this.collectReadonlyCandidateIds(visibilityTargets);
        const readonlyChanges = this.updateReadonlyStates(readonlyCandidates);
        readonlyChanges.forEach((itemId) => visibilityTargets.add(itemId));

        this.rangeReselectedIds.forEach((itemId) => visibilityTargets.add(itemId));
        this.rangeReselectedIds.clear();
        this.lastAffectedMenuIds = new Set(visibilityTargets);

        return this.allMenus;
    }

    public consumeLastAffectedMenuIds(): Set<string> {
        const affected = this.lastAffectedMenuIds;
        this.lastAffectedMenuIds = new Set<string>();
        return affected;
    }

    private collectAffectedChoices(seeds: Iterable<string>): Menu[] {
        if (this.choiceMenus.length === 0) {
            return [];
        }
        const affectedSet = new Set<Menu>();
        for (const id of seeds) {
            const menu = this.findMenuById(id);
            if (menu?.type === menuType.choice) {
                affectedSet.add(menu);
            }
            const enclosing = this.choiceByMemberId.get(id);
            if (enclosing) {
                affectedSet.add(enclosing);
            }
            if (menu?.name) {
                this.choiceWatchersByName.get(menu.name)?.forEach((choice) => affectedSet.add(choice));
            }
        }
        if (affectedSet.size === 0) {
            return [];
        }
        if (affectedSet.size === 1) {
            return Array.from(affectedSet);
        }
        if (affectedSet.size === this.choiceMenus.length) {
            return this.choiceMenus;
        }
        if (affectedSet.size * 4 < this.choiceMenus.length) {
            return Array.from(affectedSet).sort(
                (a, b) => (this.choiceIndexByMenu.get(a)?.order ?? 0) - (this.choiceIndexByMenu.get(b)?.order ?? 0)
            );
        }
        return this.choiceMenus.filter((choice) => affectedSet.has(choice));
    }

    private applyChoiceSelection(menu: Menu, newValue: any): Set<string> {
        const changed = new Set<string>();
        if (!menu.children || menu.children.length === 0) {
            return changed;
        }

        const isDeselectOptional =
            menu.isOptional === true && (newValue === null || newValue === undefined || newValue === "");
        const isTristateModeM =
            menu.choiceType === menuType.tristate && newValue === "__MODE_M__";

        if (isDeselectOptional || isTristateModeM) {
            menu.value = isTristateModeM ? "__MODE_M__" : null;
            menu.isDefaultValue = false;
            for (const child of menu.children) {
                if (child.type !== menuType.bool && child.type !== menuType.tristate) {
                    continue;
                }
                const keepM = isTristateModeM && child.type === menuType.tristate && child.value === "m";
                const nextValue = keepM ? "m" : this.getDisabledValueForType(child.type);
                if (child.name) {
                    if (!keepM) {
                        this.userValues.delete(child.name);
                    }
                    const prevValue = child.value;
                    if (!this.sameMenuValue(prevValue, nextValue, child.type) || this.configValues[child.name] !== nextValue) {
                        child.value = nextValue;
                        this.configValues[child.name] = nextValue;
                        this.evaluator.setValue(child.name, nextValue);
                        this.markMenuAndPeersChanged(child, changed);
                    }
                }
                child.isDefaultValue = false;
                child.autoSelectedValue = undefined;
                child.autoSelectedPreviousValue = undefined;
                child.autoSelectedPreviousWasDefault = undefined;
                this.syncSymbolState(child);
                if (child.type === menuType.bool) {
                    this.processSelectStatements(child, false, changed);
                }
            }
            return changed;
        }

        if (typeof newValue !== "string" || newValue.trim().length === 0) {
            return changed;
        }

        const selectedName = newValue.trim();
        const selectedChild = this.choiceIndexByMenu.get(menu)?.memberByName.get(selectedName)
            ?? menu.children.find(child => child.name === selectedName);
        if (!selectedChild) {
            return changed;
        }

        menu.value = selectedName;
        menu.isDefaultValue = false;

        for (const child of menu.children) {
            if (child.type !== menuType.bool && child.type !== menuType.tristate) {
                continue;
            }
            const isSelected = child.name === selectedName;
            const nextValue = child.type === menuType.tristate
                ? (isSelected ? "y" : "n")
                : isSelected;

            if (child.name) {
                const prevValue = child.value;
                if (!this.sameMenuValue(prevValue, nextValue, child.type) || this.configValues[child.name] !== nextValue) {
                    child.value = nextValue;
                    this.configValues[child.name] = nextValue;
                    this.evaluator.setValue(child.name, nextValue);
                    this.markMenuAndPeersChanged(child, changed);
                }
            }

            child.isDefaultValue = false;
            child.autoSelectedValue = undefined;
            child.autoSelectedPreviousValue = undefined;
            child.autoSelectedPreviousWasDefault = undefined;
            this.syncSymbolState(child);

            if (child.type === menuType.bool) {
                this.processSelectStatements(child, isSelected, changed);
            }
        }

        return changed;
    }

    public getContext(): ConfigContext {
        return { ...this.configValues };
    }

    public getEvaluator(): ConditionEvaluator {
        return this.evaluator;
    }

    private buildDependencyGraph(menus: Menu[]): void {
        const nextDependencies = new Map<string, LazyDependencyInfo>();
        const walkOrder = new Map<string, number>();
        let walkSeq = 0;

        const ensureEntry = (targetMenu: Menu): LazyDependencyInfo => {
            let entry = nextDependencies.get(targetMenu.id);
            if (!entry) {
                entry = new LazyDependencyInfo(
                    targetMenu.id,
                    targetMenu.dependsOn || '',
                    targetMenu.promptCondition ?? targetMenu.dependsOn ?? ''
                );
                entry.order = walkOrder;
                nextDependencies.set(targetMenu.id, entry);
            }
            return entry;
        };

        const canHaveDefaultPropagation = (menu: Menu): boolean =>
            Boolean(menu.name) &&
            menu.type !== menuType.menu &&
            menu.type !== menuType.choice &&
            menu.type !== menuType.comment;

        type Defaults = NonNullable<Menu["defaults"]>;
        const resolveRef = (name: string): LazyDependencyInfo | undefined => {
            const menu = this.menuByName.get(name);
            return menu && ensureEntry(menu);
        };
        const defaultRefs = new Map<Defaults, Set<LazyDependencyInfo>>();
        const collectDefaultRefs = (rules: Defaults): Set<LazyDependencyInfo> => {
            const cached = defaultRefs.get(rules);
            if (cached) {
                return cached;
            }
            const refs = new Set<LazyDependencyInfo>();
            const collect = (expression: string) => {
                for (const name of this.extractReferencedConfigs(expression)) {
                    const ref = resolveRef(name);
                    if (ref) {
                        refs.add(ref);
                    }
                }
            };
            for (const def of rules) {
                if (def.condition?.trim()) {
                    collect(def.condition);
                }
                if (typeof def.value === "string" && def.value.trim()) {
                    collect(def.value.trim().replace(/^"(.*)"$/, '$1'));
                }
            }

            if (isSharedDefaults(rules)) {
                defaultRefs.set(rules, refs);
            }
            return refs;
        };

        const addReverseEdge = (
            refDepInfo: LazyDependencyInfo | undefined,
            menuId: string,
            menuAllowsDefaultPropagation: boolean,
            kind: "valueDefault" | "promptOnlyDefault" | "visibilityOnly"
        ): void => {
            if (!refDepInfo) {
                return;
            }

            if (menuAllowsDefaultPropagation && kind === "valueDefault") {
                (refDepInfo.eagerValue ??= new Set<string>()).add(menuId);
                return;
            }
            (refDepInfo.weakEdges ??= new Set<string>()).add(menuId);
            if (menuAllowsDefaultPropagation && kind === "promptOnlyDefault" && !refDepInfo.eagerValue?.has(menuId)) {
                (refDepInfo.promptEager ??= new Set<string>()).add(menuId);
            }
        };

        const defaultsGroups = new Map<Defaults, SharedDefaultsGroup>();

        const processMenu = (menu: Menu) => {
            const menuId = menu.id;
            if (!walkOrder.has(menuId)) {
                walkOrder.set(menuId, walkSeq);
            }
            walkSeq++;
            const menuAllowsDefaultPropagation = canHaveDefaultPropagation(menu);

            const existing = nextDependencies.get(menu.id);
            if (!existing) {
                ensureEntry(menu);
            } else {
                existing.dependsOn = menu.dependsOn || existing.dependsOn || '';
                existing.promptCondition = menu.promptCondition ?? existing.promptCondition ?? existing.dependsOn;
            }

            if (menu.dependsOn) {
                for (const refConfig of this.extractReferencedConfigs(menu.dependsOn)) {
                    addReverseEdge(resolveRef(refConfig), menuId, menuAllowsDefaultPropagation, "valueDefault");
                }
            }
            if (menu.promptCondition && menu.promptCondition !== menu.dependsOn) {
                for (const refConfig of this.extractReferencedConfigs(menu.promptCondition)) {
                    addReverseEdge(resolveRef(refConfig), menuId, menuAllowsDefaultPropagation, "promptOnlyDefault");
                }
            }

            if (menu.defaults && menu.defaults.length > 0) {
                if (isSharedDefaults(menu.defaults)) {
                    let group = defaultsGroups.get(menu.defaults);
                    if (!group) {
                        group = { ids: [], weakIds: [] };
                        defaultsGroups.set(menu.defaults, group);
                        for (const ref of collectDefaultRefs(menu.defaults)) {
                            (ref.groups ??= []).push(group);
                        }
                    }
                    (menuAllowsDefaultPropagation ? group.ids : group.weakIds).push(menuId);
                } else {
                    for (const ref of collectDefaultRefs(menu.defaults)) {
                        addReverseEdge(ref, menuId, menuAllowsDefaultPropagation, "valueDefault");
                    }
                }
            }

            const conditionMaps = [menu.selectConditions, menu.implyConditions];
            for (const conditions of conditionMaps) {
                if (!conditions) {
                    continue;
                }
                for (const condition of Object.values(conditions)) {
                    if (!condition || condition.trim().length === 0) {
                        continue;
                    }
                    this.extractReferencedConfigs(condition).forEach(refConfig => addReverseEdge(resolveRef(refConfig), menuId, menuAllowsDefaultPropagation, "visibilityOnly"));
                }
            }

        };

        walkMenus(menus, processMenu);
        this.dependencies = nextDependencies;
    }

    private extractConfigValues(menus: Menu[]): void {
        this.configValues = {};

        walkMenus(menus, (menu) => {

            if (menu.type === menuType.choice) {
                return;
            }

            if (menu.name && menu.value !== undefined && menu.value !== null) {
                this.configValues[menu.name] = menu.value;
            } else if (menu.name && menu.type !== menuType.menu && !Object.prototype.hasOwnProperty.call(this.configValues, menu.name)) {

                switch (menu.type) {
                    case menuType.bool:

                        this.configValues[menu.name] = false; // Default bool to false for context

                        break;
                    case menuType.tristate:
                        this.configValues[menu.name] = 'n';
                        break;
                    case menuType.int:

                        this.configValues[menu.name] = ""; // Default int to '' for context

                        break;
                    case menuType.string:
                        this.configValues[menu.name] = ""; // Default string to empty for context

                        break;
                    case menuType.hex:
                        this.configValues[menu.name] = ""; // Default hex to '' for context (B2-06, was "0x0")

                        break;
                    default:
                        this.configValues[menu.name] = null;
                }
            }
        });

    }

    private extractReferencedConfigs(expression: string): string[] {
        const cached = this.referencedConfigsCache.get(expression);
        if (cached) {
            return cached;
        }

        const configs = new Set<string>();
        const result: string[] = [];

        KCONFIG_SYMBOL_NAME_GLOBAL_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = KCONFIG_SYMBOL_NAME_GLOBAL_RE.exec(expression)) !== null) {
            const token = match[0];
            if (/^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|[0-9]+)$/.test(token)) {
                continue;
            }
            if (!this.isKeyword(token) && !configs.has(token)) {
                configs.add(token);
                result.push(token);
            }
        }

        if (this.referencedConfigsCache.size >= VisibilityManager.REFERENCED_CONFIGS_CACHE_LIMIT) {
            this.referencedConfigsCache.clear();
        }
        this.referencedConfigsCache.set(expression, result);
        return result;
    }

    private isKeyword(str: string): boolean {
        return str === 'y' || str === 'm' || str === 'n';
    }

    private rebuildIndexes(menus: Menu[]): void {
        this.menuById.clear();
        this.choiceMenus = [];
        this.choiceByMemberId.clear();
        this.choiceIndexByMenu.clear();
        this.selectSourcesByTarget.clear();
        this.menuParentByChildId.clear();
        this.choiceMemberIds.clear();
        this.menuByName.clear();
        this.menusByName.clear();

        let detectedModules: string | null = null;
        const nonBooleanNames = new Set<string>();
        const declaredTypes = new Map<string, KconfigSymbolType>();

        const stack: Array<{ menu: Menu; parentId: string | null; choice?: Menu }> = [];
        for (let i = menus.length - 1; i >= 0; i--) {
            stack.push({
                menu: menus[i],
                parentId: null,
            });
        }
        while (stack.length > 0) {
            const current = stack.pop();
            if (!current || !current.menu) {
                continue;
            }
            const menu = current.menu;

            if (menu.id) {
                this.menuById.set(menu.id, menu);
                this.menuParentByChildId.set(menu.id, current.parentId);
            }
            if (menu.type === menuType.choice && menu.children && menu.children.length > 0) {
                this.choiceMenus.push(menu);
            }

            if (current.choice && menu.id) {
                this.choiceByMemberId.set(menu.id, current.choice);
            }

            if (menu.name) {
                if (!this.menuByName.has(menu.name)) {
                    this.menuByName.set(menu.name, menu);
                }
                const group = this.menusByName.get(menu.name);
                if (group) {
                    group.push(menu);
                } else {
                    this.menusByName.set(menu.name, [menu]);
                }

                if (!detectedModules && menu.optionModules) {
                    detectedModules = menu.name;
                }
                if (
                    menu.type === menuType.int || menu.type === menuType.hex || menu.type === menuType.string
                ) {
                    nonBooleanNames.add(menu.name);
                }
                const declared = VisibilityManager.declaredSymbolType(menu.type);
                if (declared) {
                    const previous = declaredTypes.get(menu.name);
                    if (previous && previous !== declared) {

                        Logger.warn(
                            `${menu.name} defined with multiple types, ${previous} versus ${declared}; ` +
                            `using ${declared} for relational comparisons`
                        );
                    }
                    declaredTypes.set(menu.name, declared);
                }
            }

            if (menu.children && menu.children.length > 0) {

                if (menu.type === menuType.choice) {
                    for (const child of menu.children) {
                        if (child && child.id) {
                            this.choiceMemberIds.add(child.id);
                        }
                    }
                }

                const childChoice = menu.type === menuType.choice ? menu : current.choice;
                for (let i = menu.children.length - 1; i >= 0; i--) {
                    stack.push({
                        menu: menu.children[i],
                        parentId: menu.id,
                        choice: childChoice,
                    });
                }
            }
        }

        if (!detectedModules) {
            const fallback = this.findMenuByName('MODULES');
            if (fallback && fallback.name) {
                detectedModules = fallback.name;
            }
        }
        this.modulesSymbolName = detectedModules;

        this.nonBooleanSymbols = nonBooleanNames;
        this.symbolTypes = declaredTypes;

        for (let order = 0; order < this.choiceMenus.length; order++) {
            const choice = this.choiceMenus[order];
            const childNames = new Set<string>();
            const namedChildren: Menu[] = [];
            const valueMembers: Menu[] = [];
            for (const child of choice.children ?? []) {
                if (!child.name) {
                    continue;
                }
                childNames.add(child.name);
                namedChildren.push(child);
                if (child.type === menuType.bool || child.type === menuType.tristate) {
                    valueMembers.push(child);
                }
            }
            const members = valueMembers.length > 0 ? valueMembers : namedChildren;
            const memberByName = new Map<string, Menu>();
            for (const member of members) {
                if (member.name && !memberByName.has(member.name)) {
                    memberByName.set(member.name, member);
                }
            }
            this.choiceIndexByMenu.set(choice, { order, childNames, members, memberByName });
        }
    }

    private findMenuById(id: string): Menu | null {
        if (!id) {
            return null;
        }
        return this.menuById.get(id) ?? null;
    }

    private findMenuByName(name: string): Menu | null {
        if (!name) {
            return null;
        }
        return this.menuByName.get(name) ?? null;
    }

    private getMenusByName(name: string): Menu[] {
        if (!name) {
            return [];
        }
        return this.menusByName.get(name) ?? [];
    }

    private mergeSelectedByForName(name: string): string[] {
        const merged = new Set<string>();
        for (const menu of this.getMenusByName(name)) {
            if (menu.selectedBy) {
                menu.selectedBy.forEach((selector) => merged.add(selector));
            }
        }
        return Array.from(merged);
    }

    private syncSymbolState(source: Menu): void {
        if (!source.name) {
            return;
        }
        const group = this.getMenusByName(source.name);
        if (group.length <= 1) {
            return;
        }

        const selectedBy = this.mergeSelectedByForName(source.name);

        for (const menu of group) {
            if (menu === source) {
                continue;
            }

            if (source.type === menuType.choice || menu.type === menuType.choice) {
                continue;
            }
            menu.value = source.value;
            menu.isDefaultValue = source.isDefaultValue;
            menu.autoSelectedValue = source.autoSelectedValue;
            menu.autoSelectedPreviousValue = source.autoSelectedPreviousValue;
            menu.autoSelectedPreviousWasDefault = source.autoSelectedPreviousWasDefault;
            menu.selectedBy = [...selectedBy];
        }
    }

    private normalizeTristateValue(value: any): 'n' | 'm' | 'y' {
        if (typeof value === 'string') {
            const lower = value.toLowerCase();
            if (lower === 'y' || lower === 'm' || lower === 'n') {
                return lower as 'n' | 'm' | 'y';
            }
            if (lower === 'true' || lower === '2') {
                return 'y';
            }
            if (lower === '1') {
                return 'm';
            }
            return 'n';
        }
        if (typeof value === 'number') {
            if (value >= 2) {
                return 'y';
            }
            if (value === 1) {
                return 'm';
            }
            return 'n';
        }
        if (typeof value === 'boolean') {
            return value ? 'y' : 'n';
        }
        return 'n';
    }

    private clampTristateValue(allowed: Array<'n' | 'm' | 'y'>, current: 'n' | 'm' | 'y'): 'n' | 'm' | 'y' {
        const currentIndex = this.tristateOrder.indexOf(current);
        if (currentIndex === -1) {
            return allowed[0];
        }

        for (let i = currentIndex; i < this.tristateOrder.length; i++) {
            const candidate = this.tristateOrder[i];
            if (allowed.includes(candidate)) {
                return candidate;
            }
        }

        for (let i = currentIndex - 1; i >= 0; i--) {
            const candidate = this.tristateOrder[i];
            if (allowed.includes(candidate)) {
                return candidate;
            }
        }

        return allowed[0];
    }

    private getMenuTriStrength(menu: Menu | null): number {
        if (!menu) {
            return 0;
        }
        const value = menu.value;
        if (menu.type === menuType.bool) {
            if (value === true || value === 'y' || value === 2) {
                return 2;
            }
            return 0;
        }
        if (menu.type === menuType.tristate) {
            if (value === 'y' || value === true || value === 2) {
                return 2;
            }
            if (value === 'm' || value === 1) {
                return 1;
            }
            return 0;
        }
        return 0;
    }

    private setMenuStrength(menu: Menu, strength: number): void {
        if (!menu || !menu.name) {
            return;
        }

        if (menu.type === menuType.bool) {
            const nextValue = strength > 0;
            if (menu.value !== nextValue) {
                menu.value = nextValue;
                this.configValues[menu.name] = nextValue;
                this.evaluator.setValue(menu.name, nextValue);
            }
            menu.autoImpliedValue = nextValue;
            return;
        }

        if (menu.type === menuType.tristate) {
            const nextValue = strength >= 2 ? 'y' : strength === 1 ? 'm' : 'n';
            if (menu.value !== nextValue) {
                menu.value = nextValue;
                this.configValues[menu.name] = nextValue;
                this.evaluator.setValue(menu.name, nextValue);
            }
            if (strength > 0) {
                menu.autoImpliedValue = nextValue as 'y' | 'm';
            }
            return;
        }
    }

    private applyImplyConstraints(
        changedMenus?: Set<string>,
        frontierIds?: Set<string> | null,
        precomputedDirtyNames?: Set<string>
    ): Set<string> {
        const changed = changedMenus ?? new Set<string>();
        if (this.implySources.length === 0) {
            return changed;
        }

        if (precomputedDirtyNames === undefined && (frontierIds === undefined || frontierIds === null)) {
            const impliedTargets = new Set<string>();
            const firstRoundChangedNames = new Set<string>();
            const limit = this.propagatorIterationLimit();
            let iterations = 1;

            if (this.applyImplyConstraintsOnce(changed, impliedTargets, firstRoundChangedNames)) {
                let workTargets = new Set<string>();
                firstRoundChangedNames.forEach((name) => {
                    this.implyTargetsByWatcherName.get(name)?.forEach((target) => {
                        workTargets.add(target);
                    });
                });

                while (workTargets.size > 0) {
                    if (iterations >= limit) {
                        Logger.warn(`[IMPLY] imply propagation exceeded ${limit} iterations; stopping early.`);
                        break;
                    }
                    iterations++;
                    const nextWorkTargets = new Set<string>();
                    for (const targetName of workTargets) {
                        const targetMenu = this.findMenuByName(targetName);
                        if (!targetMenu) {
                            continue;
                        }
                        const strength = this.computeMaxImplyStrengthFromSources(targetName);
                        if (
                            strength <= 0
                            || !this.symbolDirectDepSatisfied(targetMenu)
                            || (this.userValueSymbols.has(targetName) && this.isPromptVisible(targetMenu))
                        ) {
                            continue;
                        }
                        impliedTargets.add(targetName);
                        const currentStrength = this.getMenuTriStrength(targetMenu);
                        if (strength > currentStrength) {
                            this.setMenuStrength(targetMenu, strength);
                            this.markMenuAndPeersChanged(targetMenu, changed);
                            this.syncSymbolState(targetMenu);
                            this.implyTargetsByWatcherName.get(targetName)?.forEach((nextTarget) => {
                                nextWorkTargets.add(nextTarget);
                            });
                        }
                    }
                    workTargets = nextWorkTargets;
                }
            }

            this.releaseStaleImplies(impliedTargets, changed);
            return changed;
        }

        const dirtyNames = precomputedDirtyNames ?? (frontierIds ? this.namesFromIds(frontierIds) : new Set<string>());
        if (dirtyNames.size === 0) {
            return changed;
        }
        const candidateTargets = new Set<string>();
        dirtyNames.forEach((name) => {
            this.implyTargetsByWatcherName.get(name)?.forEach((target) => {
                candidateTargets.add(target);
            });
        });
        if (candidateTargets.size === 0) {
            return changed;
        }

        const activeImpliedTargets = new Set<string>();
        const staleCheckTargets = new Set<string>(candidateTargets);
        const limit = this.propagatorIterationLimit();
        let workTargets = candidateTargets;
        let iterations = 0;

        while (workTargets.size > 0) {
            if (iterations >= limit) {
                Logger.warn(`[IMPLY] imply propagation exceeded ${limit} iterations; stopping early.`);
                break;
            }
            iterations++;
            const nextWorkTargets = new Set<string>();
            for (const targetName of workTargets) {
                const targetMenu = this.findMenuByName(targetName);
                if (!targetMenu) {
                    activeImpliedTargets.delete(targetName);
                    continue;
                }
                const strength = this.computeMaxImplyStrengthFromSources(targetName);
                if (
                    strength <= 0
                    || !this.symbolDirectDepSatisfied(targetMenu)
                    || (this.userValueSymbols.has(targetName) && this.isPromptVisible(targetMenu))
                ) {
                    activeImpliedTargets.delete(targetName);
                    continue;
                }
                activeImpliedTargets.add(targetName);
                const currentStrength = this.getMenuTriStrength(targetMenu);
                if (strength > currentStrength) {
                    this.setMenuStrength(targetMenu, strength);
                    this.markMenuAndPeersChanged(targetMenu, changed);
                    this.syncSymbolState(targetMenu);
                    nextWorkTargets.add(targetName);
                    this.implyTargetsByWatcherName.get(targetName)?.forEach((nextTarget) => {
                        nextWorkTargets.add(nextTarget);
                        staleCheckTargets.add(nextTarget);
                    });
                }
            }
            workTargets = nextWorkTargets;
        }

        for (const targetName of staleCheckTargets) {
            if (activeImpliedTargets.has(targetName)) {
                continue;
            }
            for (const menu of this.getMenusByName(targetName)) {
                this.releaseStaleImplyForMenu(menu, changed);
            }
        }
        return changed;
    }

    private applyImplyConstraintsOnce(
        changed: Set<string>,
        impliedTargets: Set<string>,
        changedTargetNames?: Set<string>
    ): boolean {
        const impliedStrength = new Map<string, number>();

        for (const menu of this.implySources) {
            const sourceStrength = this.getMenuTriStrength(menu);
            if (sourceStrength <= 0) {
                continue;
            }

            if (menu.dependsOn && !this.safeEval(menu.dependsOn)) {
                continue;
            }

            for (const targetName of menu.implies ?? []) {
                const condition = menu.implyConditions?.[targetName];
                if (condition && !this.safeEval(condition)) {
                    continue;
                }

                let effectiveStrength = sourceStrength;
                if (menu.type === menuType.bool && effectiveStrength > 0) {
                    effectiveStrength = 2;
                }

                const existing = impliedStrength.get(targetName) ?? 0;
                impliedStrength.set(targetName, Math.max(existing, effectiveStrength));
            }
        }

        let anyChange = false;
        impliedStrength.forEach((strength, targetName) => {
            const targetMenu = this.findMenuByName(targetName);
            if (!targetMenu) {
                return;
            }

            if (!this.symbolDirectDepSatisfied(targetMenu)) {
                return;
            }

            if (this.userValueSymbols.has(targetName) && this.isPromptVisible(targetMenu)) {
                return;
            }

            impliedTargets.add(targetName);

            const currentStrength = this.getMenuTriStrength(targetMenu);
            if (strength > currentStrength) {
                this.setMenuStrength(targetMenu, strength);
                this.markMenuAndPeersChanged(targetMenu, changed);
                this.syncSymbolState(targetMenu);
                changedTargetNames?.add(targetName);
                anyChange = true;
            }
        });

        return anyChange;
    }

    private releaseStaleImplies(impliedTargets: Set<string>, changed: Set<string>): void {
        for (const menu of this.implyTargets) {
            if (menu.name && impliedTargets.has(menu.name)) {
                continue;
            }
            this.releaseStaleImplyForMenu(menu, changed);
        }

    }

    private releaseStaleImplyForMenu(menu: Menu, changed: Set<string>): void {
        if (menu.autoImpliedValue === undefined) {
            return;
        }
        menu.autoImpliedValue = undefined;
        if (menu.name && this.userValueSymbols.has(menu.name)) {
            return;
        }
        if (this.reapplyDefaultsForMenu(menu, changed)) {
            this.markMenuAndPeersChanged(menu, changed);
            this.syncSymbolState(menu);
        }
    }

    private updateTristateAllowedValues(
        changedMenus?: Set<string>,
        frontierIds?: Set<string> | null,
        precomputedDirtyNames?: Set<string>
    ): Set<string> {
        const changed = changedMenus ?? new Set<string>();
        if (this.tristateMenus.length === 0) {
            return changed;
        }

        let targetMenus: Menu[];
        if (precomputedDirtyNames === undefined && (frontierIds === undefined || frontierIds === null)) {
            targetMenus = this.tristateMenus;
        } else {
            const dirtyNames = precomputedDirtyNames ?? (frontierIds ? this.namesFromIds(frontierIds) : new Set<string>());
            if (dirtyNames.size === 0) {
                return changed;
            }
            if (this.modulesSymbolName && dirtyNames.has(this.modulesSymbolName)) {
                targetMenus = this.tristateMenus;
            } else {
                const seen = new Set<Menu>();
                targetMenus = [];
                dirtyNames.forEach((name) => {
                    const watchers = this.tristateWatchersByName.get(name);
                    if (!watchers) {
                        return;
                    }
                    for (const menu of watchers) {
                        if (!seen.has(menu)) {
                            seen.add(menu);
                            targetMenus.push(menu);
                        }
                    }
                });
            }
        }
        if (targetMenus.length === 0) {
            return changed;
        }
        const modulesEnabled = this.isModulesEnabled();

        const determineAllowed = (menu: Menu): { allowed: Array<'n' | 'm' | 'y'>; weakRevDepStrength: number } | undefined => {
            if (menu.type !== menuType.tristate) {
                return undefined;
            }

            const allowed = new Set<'n' | 'm' | 'y'>(this.tristateOrder);

            const depStrength: number =
                menu.dependsOn && menu.dependsOn.trim() !== ''
                    ? this.evaluator.evaluateTri(menu.dependsOn, undefined, false)
                    : 2;

            if (!modulesEnabled) {
                allowed.delete('m');
            }

            {

                if (depStrength <= 0) {
                    allowed.delete('m');
                    allowed.delete('y');
                } else if (depStrength === 1) {
                    allowed.delete('y');
                }
            }

            const weakRevDepStrength = this.getActiveImplyStrength(menu);
            if (weakRevDepStrength >= 2 && (allowed.has('m') || allowed.has('y'))) {

                allowed.delete('m');
                allowed.add('y');
            }

            const visibilityForAllowed: number = this.isPromptVisible(menu) ? depStrength : 0;
            const revDepPeakForAllowed = this.remainingSelectorsMaxStrength(menu, "");
            if (visibilityForAllowed === 0) {
                allowed.clear();
            } else if (revDepPeakForAllowed >= 2) {
                allowed.clear();
                allowed.add('y');
            } else if (revDepPeakForAllowed === 1) {
                if (weakRevDepStrength >= 2 && visibilityForAllowed === 2) {

                    allowed.clear();
                    allowed.add('y');
                } else if (visibilityForAllowed === 1) {

                    allowed.clear();
                    allowed.add('m');
                } else {

                    allowed.delete('n');
                }
            }

            const sorted = this.tristateOrder.filter(v => allowed.has(v));

            return { allowed: sorted, weakRevDepStrength };
        };

        for (const menu of targetMenus) {
            const result = determineAllowed(menu);

            if (result !== undefined) {
                const { allowed, weakRevDepStrength } = result;

                if (!this.sameTristateAllowedValues(menu.allowedTristateValues, allowed)) {
                    menu.allowedTristateValues = allowed;
                    this.markMenuAndPeersChanged(menu, changed);
                }
                let promoteStrength: number | undefined;
                const hasPromoteImply = (): boolean => {
                    if (menu.name === undefined) {
                        return false;
                    }
                    if (promoteStrength === undefined) {

                        promoteStrength = weakRevDepStrength > 0
                            ? weakRevDepStrength
                            : this.getActiveImplyStrength(menu, { ignoreDirectDep: true });
                    }
                    return promoteStrength >= 2;
                };

                const implyPromotes = menu.name !== undefined
                    && this.triStrengthOfValue(menu.value) === 1
                    && hasPromoteImply();
                if (implyPromotes) {
                    menu.value = 'y';
                    this.configValues[menu.name as string] = 'y';
                    this.evaluator.setValue(menu.name as string, 'y');
                    this.markMenuAndPeersChanged(menu, changed);
                } else if (menu.name !== undefined
                    && this.normalizeTristateValue(menu.value) === 'y'
                    && hasPromoteImply()) { /* intentionally empty */

                } else if (allowed.length === 0) {

                    const current = this.normalizeTristateValue(menu.value);
                    if (menu.name && current !== menu.value) {
                        menu.value = current;
                        this.markMenuAndPeersChanged(menu, changed);
                    }
                    if (menu.name) {
                        this.configValues[menu.name] = this.normalizeTristateValue(menu.value);
                        this.evaluator.setValue(menu.name, this.normalizeTristateValue(menu.value));
                    }
                } else if (menu.name && !this.syncTristateUserValueWithinCap(menu, allowed, changed)) {
                    const normalized = this.normalizeTristateValue(menu.value);
                    if (!allowed.includes(normalized)) {
                        const replacement = this.clampTristateValue(allowed, normalized);
                        if (menu.value !== replacement) {
                            menu.value = replacement;
                            this.markMenuAndPeersChanged(menu, changed);
                        }
                        this.configValues[menu.name] = replacement;
                        this.evaluator.setValue(menu.name, replacement);
                        if (menu.isDefaultValue !== false) {
                            menu.isDefaultValue = true;
                        }
                    }
                }
            } else if (menu.allowedTristateValues) {
                delete menu.allowedTristateValues;
            }
        }

        return changed;
    }

    private syncTristateUserValueWithinCap(
        menu: Menu,
        allowed: Array<'n' | 'm' | 'y'>,
        changed: Set<string>
    ): boolean {
        if (!menu.name || !this.userValueSymbols.has(menu.name) || !this.userValues.has(menu.name)) {
            return false;
        }
        if (!this.isPromptVisible(menu)) {
            return false;
        }
        if (this.isChoiceMember(menu)) {
            return false;
        }
        if (menu.autoSelectedValue !== undefined) {
            return false;
        }

        const userValue = this.normalizeTristateValue(this.userValues.get(menu.name));
        const target = allowed.includes(userValue)
            ? userValue
            : this.clampTristateValue(allowed, userValue);

        const suppressedByCap =
            this.tristateOrder.indexOf(target) < this.tristateOrder.indexOf(userValue);
        if (suppressedByCap) {
            this.markValueSuppressed(menu);
        } else {
            this.valueSuppressedIds.delete(this.suppressionKey(menu));
        }

        const current = this.normalizeTristateValue(menu.value);
        if (current !== target) {
            menu.value = target;
            this.applyValueToContext(menu.name, target);
            this.markMenuAndPeersChanged(menu, changed);
        }
        return true;
    }

    private sameTristateAllowedValues(
        a: Array<'n' | 'm' | 'y'> | undefined,
        b: Array<'n' | 'm' | 'y'>
    ): boolean {
        if (!a || a.length !== b.length) {
            return false;
        }
        return a.every((value, index) => value === b[index]);
    }

    private isModulesEnabled(): boolean {
        if (!this.modulesSymbolName) {
            return false;
        }

        const value = this.configValues[this.modulesSymbolName];
        if (value === undefined || value === null) {
            return false;
        }

        if (typeof value === 'boolean') {
            return value;
        }

        if (typeof value === 'number') {
            return value >= 1;
        }

        if (typeof value === 'string') {
            const lower = value.toLowerCase();
            if (lower === 'y' || lower === 'yes' || lower === 'true' || lower === '1') {
                return true;
            }
            if (lower === 'm' || lower === '2') {
                return true;
            }
            return false;
        }

        return false;
    }

    private collectAllMenuIds(): Set<string> {
        return new Set(this.menuById.keys());
    }

    private markMenuAndPeersChanged(menu: Menu | null, changed: Set<string>): void {
        if (!menu) {
            return;
        }
        if (menu.id) {
            changed.add(menu.id);
        }
        if (!menu.name) {
            return;
        }
        const peers = this.getMenusByName(menu.name);
        for (const peer of peers) {
            if (peer.id) {
                changed.add(peer.id);
            }
        }
    }

    private collectAffectedItemsFromSeeds(seedIds: Iterable<string>): Set<string> {
        const affected = new Set<string>();
        const visitedNames = new Set<string>();
        const queue: string[] = [];
        let queueIndex = 0;

        const enqueue = (itemId?: string) => {
            if (!itemId || affected.has(itemId)) {
                return;
            }
            affected.add(itemId);
            queue.push(itemId);
        };

        for (const seedId of seedIds) {
            enqueue(seedId);
        }

        while (queueIndex < queue.length) {
            const currentId = queue[queueIndex++];
            if (!currentId) {
                continue;
            }

            const depInfo = this.dependencies.get(currentId);
            if (depInfo) {
                depInfo.dependents.forEach((dependentId) => enqueue(dependentId));
            }

            const currentMenu = this.findMenuById(currentId);
            if (currentMenu?.name && !visitedNames.has(currentMenu.name)) {
                visitedNames.add(currentMenu.name);
                const peers = this.getMenusByName(currentMenu.name);
                for (const peer of peers) {
                    enqueue(peer.id);
                }
            }

            if (currentMenu && currentMenu.type === menuType.choice && currentMenu.children) {
                for (const child of currentMenu.children) {
                    enqueue(child.id);
                }
            }

            let ancestorId = this.menuParentByChildId.get(currentId) ?? null;
            while (ancestorId) {
                if (affected.has(ancestorId)) {
                    break;
                }
                enqueue(ancestorId);
                ancestorId = this.menuParentByChildId.get(ancestorId) ?? null;
            }
        }

        return affected;
    }

    private collectReadonlyCandidateIds(baseIds: Iterable<string>): Set<string> {
        const candidates = new Set<string>();
        const visitedNames = new Set<string>();
        const queue: string[] = [];
        let queueIndex = 0;

        const enqueueById = (id?: string) => {
            if (!id || candidates.has(id)) {
                return;
            }
            candidates.add(id);
            queue.push(id);
        };

        const enqueueByName = (name?: string) => {
            if (!name || visitedNames.has(name)) {
                return;
            }
            visitedNames.add(name);
            const peers = this.getMenusByName(name);
            for (const peer of peers) {
                enqueueById(peer.id);
            }
        };

        for (const id of baseIds) {
            enqueueById(id);
        }

        while (queueIndex < queue.length) {
            const currentId = queue[queueIndex++];
            if (!currentId) {
                continue;
            }
            const currentMenu = this.findMenuById(currentId);
            if (!currentMenu) {
                continue;
            }

            if (currentMenu.select && currentMenu.select.length > 0) {
                for (const targetName of currentMenu.select) {
                    enqueueByName(targetName);
                }
            }

            if (currentMenu.selectedBy && currentMenu.selectedBy.length > 0) {
                for (const selectorName of currentMenu.selectedBy) {
                    enqueueByName(selectorName);
                }
            }
        }

        return candidates;
    }

    private hasVisibleDescendant(menu: Menu): boolean {

        const stack: Array<{ node: Menu; choice?: Menu }> = [];
        const children = menu.children;
        if (children && children.length > 0) {
            for (let i = children.length - 1; i >= 0; i -= 1) {
                stack.push({ node: children[i] });
            }
        }
        while (stack.length > 0) {
            const entry = stack.pop();
            if (!entry) {
                continue;
            }
            const node = entry.node;

            const choice = node.type === menuType.choice ? node : entry.choice;

            if (node.isImplicitContainer) {
                const kids = node.children;
                if (kids) {
                    for (let i = kids.length - 1; i >= 0; i -= 1) {
                        stack.push({ node: kids[i], choice });
                    }
                }
                continue;
            }
            if (node.hasPrompt && this.isChoiceMemberVisible(node, choice)) {
                return true;
            }
            const kids = node.children;
            if (kids) {
                for (let i = kids.length - 1; i >= 0; i -= 1) {
                    stack.push({ node: kids[i], choice });
                }
            }
        }
        return false;
    }

    private updateItemVisibility(
        itemId: string,
        options?: { skipDescendantCheck?: boolean; refreshedChoiceIds?: Set<string> }
    ): void {
        if (options?.refreshedChoiceIds?.has(itemId)) {
            return;
        }
        const menu = this.findMenuById(itemId);
        if (!menu) {
            return;
        }

        try {

            if ((menu.type === menuType.menu || menu.isMenuconfig === true) && !!menu.title && menu.hasPrompt !== true) {
                menu.hasPrompt = true;
            }

            if (!menu.hasPrompt) {
                if (menu.isImplicitContainer || (!options?.skipDescendantCheck && this.hasVisibleDescendant(menu))) {

                    menu.isVisible = false; // The config itself is not visible
                    menu.isContainerVisible = true; // But it acts as a visible container for its children
                    menu.isImplicitContainer = true;
                } else {
                    menu.isVisible = false;
                    menu.isContainerVisible = false;
                }

            }

            const depInfo = this.dependencies.get(itemId);
            const visibilityCondition = depInfo
                ? (depInfo.promptCondition ?? depInfo.dependsOn)
                : '';
            const enclosingChoiceForEarlyExit = this.choiceByMemberId.get(itemId);
            if (enclosingChoiceForEarlyExit) {
                this.updateItemVisibility(enclosingChoiceForEarlyExit.id, options);
                if (enclosingChoiceForEarlyExit.isVisible === false) {
                    if (menu.hasPrompt) {
                        menu.isVisible = false;
                        menu.isContainerVisible = false;
                    }
                    return;
                }
            }
            if (!depInfo || !visibilityCondition) {

                if (menu.hasPrompt) {
                    menu.isVisible = true;
                    menu.isContainerVisible = true;
                }
                return;
            }

            try {

                const dependencyResult = this.evaluator.evaluate(visibilityCondition, true);

                if (menu.hasPrompt) {
                    menu.isVisible = dependencyResult;

                    const isPlainSymbol = this.isPlainSymbolMenu(menu);
                    if (!dependencyResult && isPlainSymbol && !options?.skipDescendantCheck && this.hasVisibleDescendant(menu)) {
                        menu.isContainerVisible = true;
                    } else {
                        menu.isContainerVisible = dependencyResult;
                    }
                } else if (menu.isImplicitContainer) {

                    menu.isVisible = false;
                    menu.isContainerVisible = dependencyResult; // Container is visible if dependencies are met
                } else {

                    menu.isVisible = false;
                    menu.isContainerVisible = false;
                }

            } catch (error) {

                Logger.warn(`Failed to evaluate visibility for ${menu.name}: ${visibilityCondition}. Error: ${error}`);

                menu.isVisible = menu.hasPrompt ? true : false;
                menu.isContainerVisible = menu.hasPrompt ? true : (menu.isImplicitContainer ? true : false);
            }
        } finally {
            if (menu.type === menuType.choice && options?.refreshedChoiceIds) {
                options.refreshedChoiceIds.add(itemId);
            }
        }
    }

    private updateAllVisibility(): void {
        const options = {
            skipDescendantCheck: true,
            refreshedChoiceIds: new Set<string>(),
        };

        walkMenus(this.allMenus, (menu) => {
            this.updateItemVisibility(menu.id, options);
        });

        this.refreshContainerVisibilityForHiddenPromptedSymbols(this.allMenus);
    }

    private isPlainSymbolMenu(menu: Menu): boolean {
        return (
            menu.type !== menuType.menu &&
            menu.type !== menuType.choice &&
            menu.type !== menuType.comment &&
            menu.isMenuconfig !== true
        );
    }

    private hasVisibleDescendantUsingCachedVisibility(menu: Menu): boolean {
        const children = menu.children;
        if (!children || children.length === 0) {
            return false;
        }
        const stack: Menu[] = [];
        for (let i = children.length - 1; i >= 0; i -= 1) {
            stack.push(children[i]);
        }
        while (stack.length > 0) {
            const node = stack.pop();
            if (!node) {
                continue;
            }
            if (node.isVisible === true) {
                return true;
            }
            if (node.hasPrompt && this.isPlainSymbolMenu(node)) {
                if (node.isContainerVisible === true) {
                    return true;
                }
                continue;
            }
            const kids = node.children;
            if (kids && kids.length > 0) {
                for (let i = kids.length - 1; i >= 0; i -= 1) {
                    stack.push(kids[i]);
                }
            }
        }
        return false;
    }

    private refreshHiddenPromptedAncestors(itemIds: Iterable<string>): void {
        const ancestorIds = new Set<string>();
        for (const itemId of itemIds) {
            let currentId: string | null = itemId;
            while (currentId) {
                if (ancestorIds.has(currentId)) {
                    break;
                }
                ancestorIds.add(currentId);
                currentId = this.menuParentByChildId.get(currentId) ?? null;
            }
        }
        if (ancestorIds.size === 0) {
            return;
        }

        const pendingChildren = new Map<string, number>();
        for (const id of ancestorIds) {
            const parentId = this.menuParentByChildId.get(id) ?? null;
            if (parentId && ancestorIds.has(parentId)) {
                pendingChildren.set(parentId, (pendingChildren.get(parentId) ?? 0) + 1);
            }
        }

        const queue: string[] = [];
        for (const id of ancestorIds) {
            if (!pendingChildren.has(id)) {
                queue.push(id);
            }
        }

        let queueIndex = 0;
        while (queueIndex < queue.length) {
            const currentId = queue[queueIndex++];
            const menu = this.findMenuById(currentId);
            if (menu) {
                if (menu.hasPrompt && this.isPlainSymbolMenu(menu) && menu.isVisible === false) {
                    menu.isContainerVisible = this.hasVisibleDescendantUsingCachedVisibility(menu);
                } else if (!menu.hasPrompt && !menu.isImplicitContainer && this.hasVisibleDescendantUsingCachedVisibility(menu)) {
                    menu.isVisible = false;
                    menu.isImplicitContainer = true;
                    const depInfo = this.dependencies.get(menu.id);
                    const visibilityCondition = depInfo
                        ? (depInfo.promptCondition ?? depInfo.dependsOn)
                        : '';
                    if (depInfo && visibilityCondition) {
                        menu.isContainerVisible = this.evaluator.evaluate(visibilityCondition, true);
                    } else {
                        menu.isContainerVisible = true;
                    }
                }
            }

            const parentId = this.menuParentByChildId.get(currentId) ?? null;
            if (parentId && ancestorIds.has(parentId)) {
                const remaining = (pendingChildren.get(parentId) ?? 1) - 1;
                if (remaining <= 0) {
                    pendingChildren.delete(parentId);
                    queue.push(parentId);
                } else {
                    pendingChildren.set(parentId, remaining);
                }
            }
        }
    }

    private refreshContainerVisibilityForHiddenPromptedSymbols(menus: Menu[]): void {
        if (!menus || menus.length === 0) {
            return;
        }

        const nodeMenus: Menu[] = [];
        const nodeExpanded: boolean[] = [];
        const nodeParentIdx: number[] = [];
        const nodeChildVisible: boolean[] = [];
        const stack: number[] = [];

        for (let i = menus.length - 1; i >= 0; i -= 1) {
            const idx = nodeMenus.length;
            nodeMenus.push(menus[i]);
            nodeExpanded.push(false);
            nodeParentIdx.push(-1);
            nodeChildVisible.push(false);
            stack.push(idx);
        }

        while (stack.length > 0) {
            const idx = stack.pop();
            if (idx === undefined) {
                continue;
            }
            const menu = nodeMenus[idx];
            if (!nodeExpanded[idx]) {
                nodeExpanded[idx] = true;
                stack.push(idx);
                const children = menu.children;
                if (children && children.length > 0) {
                    for (let i = children.length - 1; i >= 0; i -= 1) {
                        const childIdx = nodeMenus.length;
                        nodeMenus.push(children[i]);
                        nodeExpanded.push(false);
                        nodeParentIdx.push(idx);
                        nodeChildVisible.push(false);
                        stack.push(childIdx);
                    }
                }
                continue;
            }
            const childVisible = nodeChildVisible[idx];
            if (menu.hasPrompt && this.isPlainSymbolMenu(menu) && menu.isVisible === false) {
                menu.isContainerVisible = childVisible;
            } else if (!menu.hasPrompt && !menu.isImplicitContainer && childVisible) {
                menu.isVisible = false;
                menu.isImplicitContainer = true;
                const depInfo = this.dependencies.get(menu.id);
                const visibilityCondition = depInfo
                    ? (depInfo.promptCondition ?? depInfo.dependsOn)
                    : '';
                if (depInfo && visibilityCondition) {
                    menu.isContainerVisible = this.evaluator.evaluate(visibilityCondition, true);
                } else {
                    menu.isContainerVisible = true;
                }
            }
            const parentIdx = nodeParentIdx[idx];
            if (parentIdx >= 0 && (menu.isVisible === true || childVisible)) {
                nodeChildVisible[parentIdx] = true;
            }
        }
    }

    private processSelectStatements(menu: Menu, isEnabled: boolean, changed?: Set<string>): void {
        const queueMenus: Menu[] = [];
        const queueEnabled: boolean[] = [];
        const pendingEnabled = new Set<string>();
        const pendingDisabled = new Set<string>();
        const visitedEnabled = new Set<string>();
        const visitedDisabled = new Set<string>();

        const enqueue: SelectPropagationEnqueue = (target, targetEnabled, valueChanged) => {
            const key = target.name || target.id;
            const pending = targetEnabled ? pendingEnabled : pendingDisabled;
            const visited = targetEnabled ? visitedEnabled : visitedDisabled;
            if (pending.has(key)) {
                return;
            }
            if (visited.has(key) && !valueChanged) {
                return;
            }
            pending.add(key);
            queueMenus.push(target);
            queueEnabled.push(targetEnabled);
        };

        const maxIterations = Math.max(
            VisibilityManager.SELECT_PROPAGATION_MIN_ITERATIONS,
            this.menuById.size * VisibilityManager.SELECT_PROPAGATION_ITERATION_FACTOR
        );

        enqueue(menu, isEnabled, true);

        let head = 0;
        let iterations = 0;
        while (head < queueMenus.length) {
            if (iterations >= maxIterations) {
                Logger.warn(
                    `[SELECT_PROCESSOR] select propagation from ${menu.name || menu.id} exceeded ` +
                    `${maxIterations} iterations (${queueMenus.length - head} items left); stopping early. ` +
                    `The Kconfig tree likely contains a pathological select cycle.`
                );
                break;
            }
            iterations++;

            const current = queueMenus[head];
            const currentEnabled = queueEnabled[head];
            head++;

            const key = current.name || current.id;
            if (currentEnabled) {
                pendingEnabled.delete(key);
                visitedEnabled.add(key);
            } else {
                pendingDisabled.delete(key);
                visitedDisabled.add(key);
            }

            this.applySelectStatements(current, currentEnabled, changed, enqueue);
        }
    }

    private applySelectStatements(
        menu: Menu,
        isEnabled: boolean,
        changed: Set<string> | undefined,
        enqueue: SelectPropagationEnqueue
    ): void {

        const depsOk = !menu.dependsOn || this.safeEval(menu.dependsOn);
        const selectorEnabled =
            menu.type === menuType.bool
                ? menu.value === true
                : menu.type === menuType.tristate
                    ? this.triStrengthOfValue(menu.value) > 0
                    : false;
        const effectivelyEnabled = isEnabled && depsOk && selectorEnabled;

        if (!menu.select || menu.select.length === 0) {
            return;
        }

        for (const selectTarget of menu.select) {

            const selectCondition = menu.selectConditions?.[selectTarget];
            let conditionMet = true;
            if (selectCondition && selectCondition.trim().length > 0) {
                conditionMet = this.safeEval(selectCondition);
            }
            const selectActive = effectivelyEnabled && conditionMet;

            const targetMenu = this.findMenuByName(selectTarget);

            if (targetMenu && this.isChoiceMember(targetMenu)) {
                continue;
            }
            if (targetMenu) {
                const keepActiveViaPeer = !selectActive && Boolean(menu.name) && this.isSelectActive(menu.name, selectTarget);
                if (selectActive || keepActiveViaPeer) {

                    this.addSelectRelationship(menu, targetMenu);
                    this.autoSelectTarget(targetMenu, menu, changed, enqueue);
                } else {

                    this.removeSelectRelationship(menu, targetMenu);
                    this.checkAutoDeselectTarget(targetMenu, menu, changed, enqueue);
                }
            }
        }
    }

    private isSelectActive(selectorName: string, targetName: string): boolean {

        const targetMenu = this.findMenuByName(targetName);
        if (targetMenu
            && targetMenu.type !== menuType.bool
            && targetMenu.type !== menuType.tristate) {
            return false;
        }

        if (targetMenu && this.isChoiceMember(targetMenu)) {
            return false;
        }
        const sources = this.selectSourcesByTarget.get(targetName);
        if (!sources || sources.size === 0) {
            return false;
        }
        for (const selector of this.getMenusByName(selectorName)) {
            if (!sources.has(selector)) {
                continue;
            }
            if (!this.isSelectorEffectivelyEnabled(selector)) {
                continue;
            }
            const condition = selector.selectConditions?.[targetName];
            if (condition && condition.trim().length > 0 && !this.safeEval(condition)) {
                continue;
            }
            return true;
        }
        return false;
    }

    private hasActiveSelectForcing(menu: Menu): boolean {
        if (!menu.name || !menu.selectedBy || menu.selectedBy.length === 0) {
            return false;
        }
        return menu.selectedBy.some(selectorName => this.isSelectActive(selectorName, menu.name));
    }

    private safeEval(expr: string): boolean {
        return this.evaluator.evaluate(expr, false);
    }

    private addSelectRelationship(selector: Menu, target: Menu): void {
        if (!target.selectedBy) {
            target.selectedBy = [];
        }
        if (!target.selectedBy.includes(selector.name)) {
            target.selectedBy.push(selector.name);
            if (target.name && target.type !== menuType.choice) {
                const group = this.getMenusByName(target.name);
                if (group.length > 1) {
                    for (const peer of group) {
                        if (peer === target || peer.type === menuType.choice) {
                            continue;
                        }
                        if (!peer.selectedBy) {
                            peer.selectedBy = [selector.name];
                        } else if (!peer.selectedBy.includes(selector.name)) {
                            peer.selectedBy.push(selector.name);
                        }
                    }
                }
            }
        }
    }

    private removeSelectRelationship(selector: Menu, target: Menu): void {
        if (target.selectedBy) {
            const index = target.selectedBy.indexOf(selector.name);
            if (index > -1) {
                target.selectedBy.splice(index, 1);
            }
        }
        if (target.name && target.type !== menuType.choice) {
            const group = this.getMenusByName(target.name);
            if (group.length > 1) {
                for (const peer of group) {
                    if (peer === target || peer.type === menuType.choice || !peer.selectedBy) {
                        continue;
                    }
                    const peerIndex = peer.selectedBy.indexOf(selector.name);
                    if (peerIndex > -1) {
                        peer.selectedBy.splice(peerIndex, 1);
                    }
                }
            }
        }
    }

    private autoSelectTarget(
        target: Menu,
        selector: Menu,
        changed: Set<string> | undefined,
        enqueue: SelectPropagationEnqueue
    ): void {
        if (target.type === menuType.bool) {

            if (target.autoSelectedValue === undefined) {
                target.autoSelectedPreviousValue = target.value;
                target.autoSelectedPreviousWasDefault = target.isDefaultValue;
            }

            const valueChanged = target.value !== true;
            const metadataChanged = target.autoSelectedValue !== true || target.isDefaultValue !== false;

            target.value = true;
            target.autoSelectedValue = true; // 标记为自动选择的值
            target.isDefaultValue = false;
            this.configValues[target.name] = true;
            this.evaluator.setValue(target.name, true);
            if (valueChanged && changed) {
                this.markMenuAndPeersChanged(target, changed);
            }
            if (valueChanged || metadataChanged) {
                this.syncSymbolState(target);
            }

            if (target.select && target.select.length > 0) {
                enqueue(target, true, valueChanged);
            }
        } else if (target.type === menuType.tristate) {

            const selectorStrength = this.triStrengthOfValue(selector.value);
            const currentStrength = this.triStrengthOfValue(target.value);
            if (selectorStrength <= currentStrength) {
                return;
            }
            const nextValue = selectorStrength >= 2 ? "y" : "m";
            if (target.autoSelectedValue === undefined) {
                target.autoSelectedPreviousValue = target.value;
                target.autoSelectedPreviousWasDefault = target.isDefaultValue;
            }
            const valueChanged = target.value !== nextValue;
            const metadataChanged = target.autoSelectedValue !== nextValue || target.isDefaultValue !== false;
            target.value = nextValue;
            target.autoSelectedValue = nextValue;
            target.isDefaultValue = false;
            this.configValues[target.name] = nextValue;
            this.evaluator.setValue(target.name, nextValue);
            if (valueChanged && changed) {
                this.markMenuAndPeersChanged(target, changed);
            }
            if (valueChanged || metadataChanged) {
                this.syncSymbolState(target);
            }
            if (target.select && target.select.length > 0) {

                enqueue(target, true, valueChanged);
            }
        }
    }

    private checkAutoDeselectTarget(
        target: Menu,
        selector: Menu,
        changed: Set<string> | undefined,
        enqueue: SelectPropagationEnqueue
    ): void {

        const remainingMaxStrength = this.remainingSelectorsMaxStrength(target, selector.name);
        const hasOtherActiveSelectors = remainingMaxStrength > 0;

        if (hasOtherActiveSelectors && target.type === menuType.tristate) {
            const nextValue = remainingMaxStrength >= 2 ? "y" : "m";
            if (target.value !== nextValue) {
                target.value = nextValue;
                target.autoSelectedValue = nextValue;
                this.configValues[target.name] = nextValue;
                this.evaluator.setValue(target.name, nextValue);
                if (changed) {
                    this.markMenuAndPeersChanged(target, changed);
                }
                this.syncSymbolState(target);
            }
            return;
        }

        if (!hasOtherActiveSelectors && target.autoSelectedValue) {

            const userValueRestorable = !!target.name
                && this.userValues.has(target.name)
                && this.isPromptVisible(target)
                && this.symbolDirectDepSatisfied(target);
            const restoredValue = userValueRestorable
                ? this.userValues.get(target.name)
                : this.defaultDrivenValue(target, "runtime").value;
            if (userValueRestorable) {

                this.valueSuppressedIds.delete(this.suppressionKey(target));
            } else {

                this.markValueSuppressed(target);
            }

            const valueChanged = !this.areMenuValuesEqual(target.value, restoredValue, target.type);
            target.value = restoredValue;
            target.autoSelectedValue = undefined; // 清除自动选择标记
            target.autoSelectedPreviousValue = undefined;
            target.autoSelectedPreviousWasDefault = undefined;

            target.isDefaultValue = !userValueRestorable;

            this.configValues[target.name] = restoredValue;
            this.evaluator.setValue(target.name, restoredValue);
            if (changed) {

                this.markMenuAndPeersChanged(target, changed);
            }

            if (target.select && target.select.length > 0 && target.type === menuType.bool) {
                const isEnabledAfterRestore = restoredValue === true;
                enqueue(target, isEnabledAfterRestore, valueChanged);
            }
            this.syncSymbolState(target);
        } else if (!hasOtherActiveSelectors && target.value === true) { /* intentionally empty */

        }
    }

    private updateReadonlyStates(candidateIds?: Set<string>): Set<string> {

        const changed = new Set<string>();
        let totalProcessed = 0;
        let readonlyCount = 0;
        let selectedByCount = 0;

        const activeSelectorsCache = new Map<string, {
            selectedBy: string[];
            activeSelectors: string[];
            maxStrength: number;
            maxStrengthComputed: boolean;
        }>();
        const sameStringArray = (a: string[], b: string[]): boolean => {
            if (a === b) {
                return true;
            }
            if (a.length !== b.length) {
                return false;
            }
            for (let i = 0; i < a.length; i++) {
                if (a[i] !== b[i]) {
                    return false;
                }
            }
            return true;
        };

        const processMenu = (menu: Menu) => {
            totalProcessed++;

            if ((!menu.selectedBy || menu.selectedBy.length === 0) && menu.isReadonly === false && menu.readonlyReason === undefined) {
                return;
            }

            const wasReadonly = menu.isReadonly;
            const previousReadonlyReason = menu.readonlyReason;
            const previousValue = menu.value;
            menu.isReadonly = false;
            menu.readonlyReason = undefined;

            if (menu.selectedBy && menu.selectedBy.length > 0) {
                selectedByCount++;

                const isTristate = menu.type === menuType.tristate;
                let cached = menu.name ? activeSelectorsCache.get(menu.name) : undefined;
                if (!cached || !sameStringArray(cached.selectedBy, menu.selectedBy)) {
                    const computedActive: string[] = [];
                    let maxStrength = 0;
                    for (const selectorName of menu.selectedBy) {
                        if (!this.isSelectActive(selectorName, menu.name)) {
                            continue;
                        }
                        computedActive.push(selectorName);
                        if (isTristate && maxStrength < 2 && selectorName !== '') {
                            for (const sel of this.getMenusByName(selectorName)) {
                                const strength = this.triStrengthOfValue(sel.value);
                                if (strength > maxStrength) {
                                    maxStrength = strength;
                                    if (maxStrength >= 2) {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    cached = {
                        selectedBy: menu.selectedBy,
                        activeSelectors: computedActive,
                        maxStrength,
                        maxStrengthComputed: isTristate,
                    };
                    if (menu.name) {
                        activeSelectorsCache.set(menu.name, cached);
                    }
                } else if (isTristate && !cached.maxStrengthComputed) {
                    let maxStrength = 0;
                    for (const selectorName of cached.activeSelectors) {
                        if (maxStrength >= 2) {
                            break;
                        }
                        if (selectorName !== '') {
                            for (const sel of this.getMenusByName(selectorName)) {
                                const strength = this.triStrengthOfValue(sel.value);
                                if (strength > maxStrength) {
                                    maxStrength = strength;
                                    if (maxStrength >= 2) {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    cached.maxStrength = maxStrength;
                    cached.maxStrengthComputed = true;
                }

                const activeSelectors = isTristate && cached.maxStrength < 2 ? [] : cached.activeSelectors;

                if (activeSelectors.length > 0) {
                    menu.isReadonly = true;
                    readonlyCount++;

                    if (activeSelectors.length === 1) {
                        menu.readonlyReason = `此选项被 ${activeSelectors[0]} 自动选择`;
                    } else {
                        menu.readonlyReason = `此选项被以下配置自动选择: ${activeSelectors.join(', ')}`;
                    }

                }
            }

            if (
                wasReadonly !== menu.isReadonly ||
                previousReadonlyReason !== menu.readonlyReason ||
                !this.areMenuValuesEqual(previousValue, menu.value, menu.type)
            ) {
                this.markMenuAndPeersChanged(menu, changed);
            }
        };

        if (!candidateIds) {
            this.menuById.forEach((menu) => {
                processMenu(menu);
            });
        } else {
            candidateIds.forEach((id) => {
                const menu = this.findMenuById(id);
                if (menu) {
                    processMenu(menu);
                }
            });
        }

        return changed;
    }

    private isSelectorEffectivelyEnabled(selector: Menu): boolean {
        if (!selector) {
            return false;
        }

        if (selector.type === menuType.bool) {
            if (selector.value !== true) {
                return false;
            }
        } else if (selector.type === menuType.tristate) {
            if (this.triStrengthOfValue(selector.value) <= 0) {
                return false;
            }
        } else {
            return false;
        }
        if (!selector.dependsOn || selector.dependsOn.trim() === '') {
            return true;
        }

        const depsOk = this.evaluator.evaluate(selector.dependsOn, false);
        return !!depsOk;
    }
}
