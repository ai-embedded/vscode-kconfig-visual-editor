import * as fs from "fs";
import * as path from "path";
import { Menu, menuType } from "./Menu";
import {
    getQuotedKconfigStringBody,
    isKconfigExpression,
    quotedBoolDefaultValue,
    quotedTristateDefaultValue,
} from "./defaultValueSemantics";
import { clampToRangeBounds, formatRangeBound, parseSymbolValueLiteral, RangeBound } from "./rangeBounds";
import { ConditionEvaluator, ConfigContext } from "./ConditionEvaluator";
import { walkMenus } from "./menuTreeWalk";
import { insertUnknownBlocks, UnknownBlock, detectLineEndings } from "./configLineMerge";
import { Logger } from "../logger/logger";

export interface SymbolAssignment {
    name: string;
    type: menuType;
    value: string | number;
}

export interface KconfigWriteOptions {
    menus: Menu[];
    assignments?: SymbolAssignment[];
    configOut?: string;
    headerOut?: string;
    defconfigOut?: string;
    configHeader?: string;
    headerHeader?: string;
    saveOld?: boolean;

    unknownLines?: readonly UnknownBlock[];
}

interface MinConfigContext {

    choiceMembers: Set<string>;

    choiceDefaultSelections: Map<string, boolean>;

    promptConditionsByName: Map<string, string[]>;

    silentOptionalChoiceMembers: Set<string>;

    silentOptionalChoiceMenuIds: Set<string>;

    visibleChoiceNames: Set<string>;

    choiceByName: Map<string, Menu>;
}

const HEX_BODY_RE = /^[0-9a-fA-F]+$/;

export class KconfigWriter {
    private evaluator: ConditionEvaluator;
    private readonly defaultValues: Map<string, any>;

    private readonly onBeforeDefconfigCollect?: () => void;

    constructor(
        defaultValues: Map<string, any>,
        evaluator?: ConditionEvaluator,
        onBeforeDefconfigCollect?: () => void
    ) {
        this.defaultValues = defaultValues;
        this.evaluator = evaluator || new ConditionEvaluator();
        this.onBeforeDefconfigCollect = onBeforeDefconfigCollect;
    }

    public updateContext(context: ConfigContext): void {
        this.evaluator.updateContext(context);
    }

    public collectAssignments(menus: Menu[]): SymbolAssignment[] {
        return this.collectAssignmentsWithContext(menus);
    }

    private collectAssignmentsWithContext(menus: Menu[], precomputedContext?: MinConfigContext): SymbolAssignment[] {
        this.onBeforeDefconfigCollect?.();
        const assignments: SymbolAssignment[] = [];

        const context = precomputedContext ?? this.collectMinConfigContext(menus);
        const serializedCache = new Map<Menu, SymbolAssignment | null>();
        const getSerialized = (item: Menu): SymbolAssignment | null => {
            const cached = serializedCache.get(item);
            if (cached !== undefined) {
                return cached;
            }
            const result = this.serializeMenuValue(item);
            serializedCache.set(item, result);
            return result;
        };
        const chosen = this.chooseRepresentativeNodes(
            menus,
            item => this.shouldWriteToConfig(item, context) && getSerialized(item) !== null,
            true
        );
        for (const node of chosen.values()) {
            if (this.isOmittedByMinConfigRules(node, context)) {
                continue;
            }
            const assignment = getSerialized(node);
            if (assignment) {
                assignments.push(assignment);
            }
        }
        return assignments;
    }

    private isOmittedByMinConfigRules(menu: Menu, context: MinConfigContext): boolean {
        if (!menu.name) {
            return false;
        }
        const { choiceMembers, choiceDefaultSelections } = context;

        if (
            !choiceMembers.has(menu.name) &&
            (this.hasZeroVisibility(menu, context) || this.isForcedByActiveSelect(menu))
        ) {
            return true;
        }

        if (
            choiceMembers.has(menu.name) &&
            menu.type === menuType.bool &&
            this.toTristate(menu.value) === "y" &&
            choiceDefaultSelections.has(menu.name)
        ) {
            const inOptionalChoice = choiceDefaultSelections.get(menu.name) === true;
            if (!inOptionalChoice) {
                return true;
            }
            if (menu.isDefaultValue === true) {
                return true;
            }
        }
        return false;
    }

    private collectMinConfigContext(menus: Menu[]): MinConfigContext {
        const choiceMembers = new Set<string>();
        const choiceDefaultSelections = new Map<string, boolean>();
        const promptConditionsByName = new Map<string, string[]>();

        const candidateSilentNames = new Set<string>();

        const silentOptionalChoiceMenuIds = new Set<string>();
        const visibleChoiceNames = new Set<string>();

        const choiceByName = new Map<string, Menu>();

        const promptNodesByName = new Map<string, Array<{ condition: string; insideChoice: boolean }>>();

        type ContextFrame = {
            items: Menu[];
            index: number;
            enclosingChoice: Menu | null;
            inSilentOptionalChoice: boolean;
        };
        const stack: ContextFrame[] = [{
            items: menus,
            index: 0,
            enclosingChoice: null,
            inSilentOptionalChoice: false,
        }];

        while (stack.length > 0) {
            const frame = stack[stack.length - 1];
            if (frame.index >= frame.items.length) {
                stack.pop();
                continue;
            }
            const item = frame.items[frame.index++];
            const inChoice = frame.enclosingChoice !== null;

            if (inChoice && frame.enclosingChoice) {
                if (item.name) {
                    choiceMembers.add(item.name);
                    choiceByName.set(item.name, frame.enclosingChoice);
                }
                if (frame.inSilentOptionalChoice) {
                    if (item.name) {
                        candidateSilentNames.add(item.name);
                    }

                    if (item.type === menuType.menu) {
                        silentOptionalChoiceMenuIds.add(item.id);
                    }
                }
            }

            if (item.name && item.hasPrompt !== false) {
                const existing = promptConditionsByName.get(item.name);

                const condition = item.promptCondition ?? "";
                if (existing) {
                    existing.push(condition);
                } else {
                    promptConditionsByName.set(item.name, [condition]);
                }

                const entry = { condition, insideChoice: inChoice };
                const nodeEntries = promptNodesByName.get(item.name);
                if (nodeEntries) {
                    nodeEntries.push(entry);
                } else {
                    promptNodesByName.set(item.name, [entry]);
                }
            }

            if (item.type === menuType.choice) {
                if (item.name && item.isVisible !== false) {
                    visibleChoiceNames.add(item.name);
                }
                const selected = this.choiceDefaultSelectionMember(item);
                if (selected) {
                    choiceDefaultSelections.set(selected, item.isOptional === true);
                }
                const nextInSilentOptionalChoice =
                    frame.inSilentOptionalChoice ||
                    (item.isOptional === true && this.isOptionalChoiceInNMode(item));
                if (item.children && item.children.length > 0) {
                    stack.push({
                        items: item.children,
                        index: 0,
                        enclosingChoice: item,
                        inSilentOptionalChoice: nextInSilentOptionalChoice,
                    });
                }
            } else if (item.children && item.children.length > 0) {
                stack.push({
                    items: item.children,
                    index: 0,
                    enclosingChoice: frame.enclosingChoice,
                    inSilentOptionalChoice: frame.inSilentOptionalChoice,
                });
            }
        }

        const silentOptionalChoiceMembers = new Set<string>();
        for (const name of candidateSilentNames) {
            if (this.symbolVisibilityIsZero(name, { choiceByName, promptNodesByName })) {
                silentOptionalChoiceMembers.add(name);
            }
        }

        return {
            choiceMembers,
            choiceDefaultSelections,
            promptConditionsByName,
            silentOptionalChoiceMembers,
            silentOptionalChoiceMenuIds,
            visibleChoiceNames,
            choiceByName,
        };
    }

    private symbolVisibilityIsZero(
        name: string,
        context: {
            choiceByName: Map<string, Menu>;
            promptNodesByName: Map<string, Array<{ condition: string; insideChoice: boolean }>>;
        },
    ): boolean {

        const choice = context.choiceByName.get(name);
        const choiceInNMode = choice ? this.isOptionalChoiceInNMode(choice) : false;
        const nodes = context.promptNodesByName.get(name) ?? [];
        let vis = 0;
        for (const node of nodes) {
            if (node.insideChoice) {

                if (!choiceInNMode) {
                    vis = 2;
                }
                continue;
            }
            const value = node.condition.trim() === "" ? "y" : node.condition;
            if (this.evaluator.evaluate(value, false)) {
                vis = 2;
            }
        }
        if (vis === 0) {
            return true;
        }

        if (choice) {
            const choiceIsTristate = choice.choiceType === menuType.tristate;

            if (choiceIsTristate && this.choiceTriValueIsNotY(choice)) {

                return true;
            }
        }
        return false;
    }

    private choiceTriValueIsNotY(choice: Menu): boolean {
        return this.isOptionalChoiceInNMode(choice);
    }

    private isOptionalChoiceInNMode(choice: Menu): boolean {
        if (choice.value !== null && choice.value !== undefined && choice.value !== "") {
            return false;
        }
        return !(choice.children || []).some(child => child.type === menuType.bool && child.value === true);
    }

    private isSilentOptionalChoiceMember(menu: Menu, context: MinConfigContext): boolean {

        return !!menu.name && context.silentOptionalChoiceMembers.has(menu.name);
    }

    private hasZeroVisibility(menu: Menu, context: MinConfigContext): boolean {
        if (!menu.name) {
            return false;
        }
        const conditions = context.promptConditionsByName.get(menu.name);
        if (!conditions || conditions.length === 0) {
            return true;
        }
        for (const condition of conditions) {
            const trimmed = condition.trim();
            if (trimmed === "" || this.evaluator.evaluate(trimmed, true)) {
                return false;
            }
        }
        return true;
    }

    private choiceDefaultSelectionMember(choice: Menu): string | null {
        const boolMembers = (choice.children || []).filter(m => m.name && m.type === menuType.bool);
        if (boolMembers.length === 0) {
            return null;
        }

        const isMemberVisible = (member: Menu): boolean => {
            if (member.promptCondition !== undefined) {
                return member.promptCondition.trim() === ""
                    ? true
                    : this.evaluator.evaluate(member.promptCondition, true);
            }
            return this.isDependencySatisfied(member.dependsOn);
        };

        const defaults = choice.defaults || [];
        let memberByName: Map<string, Menu> | undefined;
        if (boolMembers.length > 8 && defaults.length > 1) {
            memberByName = new Map<string, Menu>();
            for (const member of boolMembers) {
                if (!memberByName.has(member.name)) {
                    memberByName.set(member.name, member);
                }
            }
        }

        for (const def of defaults) {
            if (def.condition && def.condition.trim().length > 0 && !this.evaluator.evaluate(def.condition, false)) {
                continue;
            }
            const targetName = String(def.value).trim();
            const member = memberByName
                ? memberByName.get(targetName)
                : boolMembers.find(m => m.name === targetName);
            if (member && isMemberVisible(member)) {
                return member.name;
            }
        }
        const firstVisible = boolMembers.find(m => isMemberVisible(m));
        return firstVisible ? firstVisible.name : null;
    }

    private chooseRepresentativeNodes(
        menus: Menu[],
        passes: (menu: Menu) => boolean,
        pruneSkippedSubtrees: boolean = false
    ): Map<string, Menu> {
        const groups = new Map<string, Menu[]>();

        walkMenus(menus, item => {
            if (!item.name || item.type === menuType.menu || item.type === menuType.choice) {
                return true;
            }
            if (pruneSkippedSubtrees && this.shouldSkipSymbol(item)) {
                return false;
            }
            const group = groups.get(item.name);
            if (group) {
                group.push(item);
            } else {
                groups.set(item.name, [item]);
            }
            return true;
        });

        const chosen = new Map<string, Menu>();
        for (const [name, group] of groups) {
            const representative = group.find(menu => !this.shouldSkipSymbol(menu) && passes(menu));
            if (representative) {
                chosen.set(name, representative);
            }
        }
        return chosen;
    }

    public async write(options: KconfigWriteOptions): Promise<void> {
        const needsConfig = Boolean(options.configOut);
        const needsHeader = Boolean(options.headerOut);
        const needsDefconfigCollect = Boolean(options.defconfigOut) && options.assignments === undefined;

        const sharedContext =
            needsConfig || needsHeader || needsDefconfigCollect
                ? this.collectMinConfigContext(options.menus)
                : undefined;
        const sharedChosenNodes =
            (needsConfig || needsHeader) && sharedContext
                ? this.chooseRepresentativeNodes(options.menus, item => this.shouldWriteToConfig(item, sharedContext))
                : undefined;

        if (options.configOut) {
            await this.writeConfigFile(
                options.configOut,
                options.menus,
                options.configHeader,
                options.saveOld !== false,
                options.unknownLines,
                sharedContext,
                sharedChosenNodes
            );
        }

        if (options.headerOut) {
            await this.writeHeaderFile(
                options.headerOut,
                options.menus,
                options.headerHeader,
                sharedContext,
                sharedChosenNodes
            );
        }

        if (options.defconfigOut) {
            const assignments = options.assignments ?? this.collectAssignmentsWithContext(options.menus, sharedContext);
            await this.writeDefconfigFile(options.defconfigOut, assignments, options.configHeader);
        }
    }

    private async writeConfigFile(
        filename: string,
        menus: Menu[],
        header?: string,
        saveOld: boolean = true,
        unknownLines?: readonly UnknownBlock[],
        precomputedContext?: MinConfigContext,
        precomputedChosenNodes?: Map<string, Menu>
    ): Promise<void> {
        const lines = this.generateConfigLines(menus, precomputedContext, precomputedChosenNodes);
        let content = header ? header : "";
        if (lines.length > 0) {
            if (content && !content.endsWith("\n")) {
                content += "\n";
            }
            content += lines.join("\n");
            if (!content.endsWith("\n")) {
                content += "\n";
            }
        }

        let preReadExisting: string | null | undefined;
        if (unknownLines && unknownLines.length > 0) {
            let eol: "\n" | "\r\n" = "\n";
            try {
                const existing = await fs.promises.readFile(filename, "utf8");
                preReadExisting = existing;
                eol = detectLineEndings(existing).eol;
            } catch (error) {
                const code = (error as NodeJS.ErrnoException | null)?.code;
                if (code === "ENOENT") {
                    preReadExisting = null;
                }
            }
            content = insertUnknownBlocks(content, unknownLines, eol);
        }

        await this.writeFileIfChanged(filename, content, saveOld, preReadExisting);
    }

    private async writeHeaderFile(
        filename: string,
        menus: Menu[],
        header?: string,
        precomputedContext?: MinConfigContext,
        precomputedChosenNodes?: Map<string, Menu>
    ): Promise<void> {
        const lines = this.generateHeaderLines(menus, precomputedContext, precomputedChosenNodes);
        let content = header ? header : "";
        if (lines.length > 0) {
            if (content && !content.endsWith("\n")) {
                content += "\n";
            }
            content += lines.join("\n");
            if (!content.endsWith("\n")) {
                content += "\n";
            }
        }

        await this.writeFileIfChanged(filename, content, false);
    }

    private async writeDefconfigFile(filename: string, assignments: SymbolAssignment[], header?: string): Promise<void> {
        const lines = assignments.map((assignment) => this.formatDefconfigLine(assignment)).filter((line) => line.length > 0);

        let content = header ? header : "";
        if (lines.length > 0) {
            if (content && !content.endsWith("\n")) {
                content += "\n";
            }
            content += lines.join("\n");
            if (!content.endsWith("\n")) {
                content += "\n";
            }
        }

        await this.writeFileIfChanged(filename, content, false);
    }

    private generateConfigLines(
        menus: Menu[],
        precomputedContext?: MinConfigContext,
        precomputedChosenNodes?: Map<string, Menu>
    ): string[] {
        const lines: string[] = [];

        const context = precomputedContext ?? this.collectMinConfigContext(menus);

        const chosenConfigNodes =
            precomputedChosenNodes ?? this.chooseRepresentativeNodes(menus, item => this.shouldWriteToConfig(item, context));

        type Frame = {
            items: Menu[];
            index: number;
            parentMenu?: Menu;
            parentTitle?: string;
            printedHeader: boolean;
            contentStartIndex: number;
            hasChildNodes: boolean;
        };

        const stack: Frame[] = [{
            items: menus,
            index: 0,
            printedHeader: false,
            contentStartIndex: lines.length,
            hasChildNodes: menus.length > 0
        }];
        let afterEndComment = false;

        while (stack.length > 0) {
            const frame = stack[stack.length - 1];

            if (frame.index >= frame.items.length) {
                stack.pop();

                if (
                    frame.parentMenu &&
                    frame.printedHeader &&
                    frame.parentTitle !== undefined &&
                    (lines.length > frame.contentStartIndex ||
                     frame.hasChildNodes)
                ) {
                    lines.push(`# end of ${frame.parentTitle}`);
                    afterEndComment = true;
                }

                continue;
            }

            const item = frame.items[frame.index++];

            if (item.type === menuType.comment) {

                const commentTitle = item.title && item.title.length > 0 ? item.title : (item.prompt || "");
                if (commentTitle && this.isDependencySatisfied(item.dependsOn)) {
                    if (lines.length === 0 || lines[lines.length - 1] !== "") {
                        lines.push("");
                    }
                    lines.push("#");
                    lines.push(`# ${commentTitle}`);
                    lines.push("#");
                    afterEndComment = false;
                }

                continue;
            }

            if (item.type === menuType.menu) {
                const title = this.getMenuTitle(item);
                const shouldPrintMenu = this.shouldPrintMenuHeader(item, context);

                if (shouldPrintMenu) {
                    if (lines.length === 0 || lines[lines.length - 1] !== "") {
                        lines.push("");
                    }
                    lines.push("#");
                    lines.push(`# ${title}`);
                    lines.push("#");
                    afterEndComment = false;
                }

                const children = item.children && item.children.length > 0 ? item.children : [];
                stack.push({
                    items: children,
                    index: 0,
                    parentMenu: item,
                    parentTitle: title,
                    printedHeader: shouldPrintMenu,
                    contentStartIndex: lines.length,
                    hasChildNodes: children.length > 0
                });
                continue;
            }

            if (item.type === menuType.choice) {
                const children = item.children && item.children.length > 0 ? item.children : [];
                if (children.length > 0) {
                    stack.push({
                        items: children,
                        index: 0,
                        printedHeader: false,
                        contentStartIndex: lines.length,
                        hasChildNodes: children.length > 0
                    });
                }
                continue;
            }

            if (item.name && chosenConfigNodes.get(item.name) === item) {
                if (afterEndComment) {
                    if (lines.length === 0 || lines[lines.length - 1] !== "") {
                        lines.push("");
                    }
                    afterEndComment = false;
                }

                const line = this.formatConfigLine(item);
                if (line) {
                    lines.push(line);
                }
            }

            if (item.children && item.children.length > 0) {
                stack.push({
                    items: item.children,
                    index: 0,
                    printedHeader: false,
                    contentStartIndex: lines.length,
                    hasChildNodes: item.children.length > 0
                });
            }
        }

        return lines;
    }

    private getMenuTitle(menu: Menu): string {
        if (!menu) {
            return "";
        }
        if (typeof menu.title === "string" && (menu.title.length > 0 || menu.hasPrompt)) {
            return menu.title;
        }
        if (typeof menu.prompt === "string" && menu.prompt.length > 0) {
            return menu.prompt;
        }
        return menu.name ? menu.name.trim() : "";
    }

    private shouldPrintMenuHeader(menu: Menu, context?: MinConfigContext): boolean {
        if (!menu) {
            return false;
        }
        if (menu.isMainMenu) {
            return false;
        }

        if (context?.silentOptionalChoiceMenuIds.has(menu.id)) {
            return false;
        }

        if (!this.isDependencySatisfied(menu.dependsOn)) {
            return false;
        }

        if (menu.visibility && !this.isDependencySatisfied(menu.visibility)) {
            return false;
        }

        const title = this.getMenuTitle(menu);
        return title.length > 0 || (menu.type === menuType.menu && Boolean(menu.hasPrompt));
    }

    private isDependencySatisfied(dependsOn?: string): boolean {
        if (!dependsOn) {
            return true;
        }
        const trimmed = dependsOn.trim();
        if (trimmed === "" || trimmed === "y") {
            return true;
        }

        return this.evaluator.evaluate(trimmed, false);
    }

    private shouldWriteToConfig(menu: Menu, context: MinConfigContext): boolean {
        if (this.isForcedByActiveSelect(menu)) {
            return true;
        }

        if (this.isSilentOptionalChoiceMember(menu, context)) {
            return false;
        }
        if (menu.hasPrompt === false) {
            return this.shouldWritePromptless(menu);
        }
        if (menu.promptCondition !== undefined) {

            let vis = menu.promptCondition.trim() === ''
                ? true
                : this.evaluator.evaluate(menu.promptCondition, true);

            if (vis && menu.isVisible === false) {
                vis = false;
            }

            if (!vis && menu.name) {
                const enclosingChoice = context.choiceByName.get(menu.name);
                if (
                    enclosingChoice?.name &&
                    enclosingChoice.isVisible === false &&
                    context.visibleChoiceNames.has(enclosingChoice.name) &&
                    (menu.promptCondition ?? menu.dependsOn ?? "") === (enclosingChoice.promptCondition ?? enclosingChoice.dependsOn ?? "")
                ) {
                    vis = true;
                }
            }
            if (!vis) {
                return this.hasForcingDefault(menu) || this.isForcedByActiveImply(menu);
            }
            return true;
        }
        return this.isDependencySatisfied(menu.dependsOn);
    }

    private hasForcingDefault(menu: Menu): boolean {
        if (!menu.defaults || menu.defaults.length === 0) {
            return false;
        }

        if (menu.dependsOn && !this.isDependencySatisfied(menu.dependsOn)) {
            return false;
        }
        for (const def of menu.defaults) {
            if (def.condition && def.condition.trim().length > 0 && !this.isDependencySatisfied(def.condition)) {
                continue;
            }
            if (menu.type === menuType.bool || menu.type === menuType.tristate) {
                const quotedBody = getQuotedKconfigStringBody(def.value);

                let defaultValue: "y" | "m" | "n";

                const numericBody = this.numericDefaultLiteral(def.value);
                if (numericBody !== null) {
                    defaultValue = "n";
                } else if (quotedBody !== undefined) {

                    defaultValue = menu.type === menuType.bool
                        ? (quotedBoolDefaultValue(quotedBody) ? "y" : "n")
                        : quotedTristateDefaultValue(quotedBody);
                } else if (isKconfigExpression(def.value)) {

                    defaultValue = this.triFromExpression(def.value);
                } else {
                    defaultValue = this.toTristate(def.value);
                }
                return defaultValue !== "n";
            }

            return true;
        }
        return false;
    }

    private numericDefaultLiteral(raw: unknown): number | null {
        if (typeof raw === "number") {
            return Number.isFinite(raw) ? raw : null;
        }
        if (typeof raw !== "string") {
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

    private triFromExpression(expression: string): "y" | "m" | "n" {
        const strength = this.evaluator.evaluateTri(expression, undefined, false);
        return strength >= 2 ? "y" : strength === 1 ? "m" : "n";
    }

    private isForcedByActiveImply(menu: Menu): boolean {
        if (menu.dependsOn && !this.isDependencySatisfied(menu.dependsOn)) {
            return false;
        }
        const implied = menu.autoImpliedValue;
        return implied === "y" || implied === "m" || implied === true;
    }

    private isForcedByActiveSelect(menu: Menu): boolean {
        if (menu.isReadonly === true) {

            return menu.type === menuType.bool || menu.type === menuType.tristate;
        }

        return menu.type === menuType.tristate && menu.autoSelectedValue !== undefined;
    }

    private shouldWritePromptless(menu: Menu): boolean {
        switch (menu.type) {
            case menuType.bool:
            case menuType.tristate:
                return this.toTristate(menu.value) !== "n";
            case menuType.int:
            case menuType.hex:
            case menuType.string:
                return this.hasActiveDefault(menu);
            default:
                return false;
        }
    }

    private hasActiveDefault(menu: Menu): boolean {
        if (!menu.defaults || menu.defaults.length === 0) {
            return false;
        }
        if (!this.isDependencySatisfied(menu.dependsOn)) {
            return false;
        }

        for (const def of menu.defaults) {

            if (def.condition && def.condition.trim().length > 0 && !this.evaluator.evaluate(def.condition, false)) {
                continue;
            }
            return true;
        }

        return false;
    }

    private activeQuotedDefaultBody(menu: Menu): string | undefined {
        if (!menu.defaults || menu.defaults.length === 0) {
            return undefined;
        }
        if (!this.isDependencySatisfied(menu.dependsOn)) {
            return undefined;
        }

        for (const def of menu.defaults) {
            if (def.condition && def.condition.trim().length > 0 && !this.evaluator.evaluate(def.condition, false)) {
                continue;
            }
            return getQuotedKconfigStringBody(def.value);
        }

        return undefined;
    }

    private valueMatchesActiveQuotedDefault(menu: Menu): boolean {
        const body = this.activeQuotedDefaultBody(menu);
        return body !== undefined && String(menu.value) === body;
    }

    private valueMatchesActiveDefaultText(menu: Menu, text: string): boolean {
        if (menu.isDefaultValue !== true) {
            return false;
        }
        if (!menu.defaults || menu.defaults.length === 0) {
            return false;
        }
        if (!this.isDependencySatisfied(menu.dependsOn)) {
            return false;
        }
        for (const def of menu.defaults) {
            if (def.condition && def.condition.trim().length > 0 && !this.evaluator.evaluate(def.condition, false)) {
                continue;
            }
            return String(def.value).trim() === text;
        }
        return false;
    }

    private shouldSkipSymbol(menu: Menu): boolean {
        if (!menu) {
            return false;
        }
        if (menu.optionDefconfigList) {
            return true;
        }
        if (menu.optionEnvVar) {
            return true;
        }
        return false;
    }

    private generateHeaderLines(
        menus: Menu[],
        precomputedContext?: MinConfigContext,
        precomputedChosenNodes?: Map<string, Menu>
    ): string[] {
        const lines: string[] = [];

        const context = precomputedContext ?? this.collectMinConfigContext(menus);
        const chosenHeaderNodes =
            precomputedChosenNodes ?? this.chooseRepresentativeNodes(menus, item => this.shouldWriteToConfig(item, context));

        walkMenus(menus, (item) => {
            if (
                item.name &&
                item.type !== menuType.menu &&
                item.type !== menuType.choice &&
                chosenHeaderNodes.get(item.name) === item
            ) {

                const entry = this.formatHeaderLines(item);
                lines.push(...entry);
            }

        });

        return lines;
    }

    private formatConfigLine(menu: Menu): string {
        const prefix = "CONFIG_" + menu.name;

        switch (menu.type) {
            case menuType.bool:
            case menuType.tristate: {
                const value = this.toTristate(menu.value);
                if (value === "n") {
                    return `# ${prefix} is not set`;
                }
                return `${prefix}=${value}`;
            }
            case menuType.int: {

                const value = this.normalizeIntValue(menu);
                return value === null ? "" : `${prefix}=${value}`;
            }
            case menuType.hex: {

                const value = this.normalizeHexValue(menu, "verbatim");
                return value === null ? "" : `${prefix}=${value}`;
            }
            case menuType.string: {
                const value = this.normalizeStringValue(menu);
                return value === null ? "" : `${prefix}="${this.escapeString(value)}"`;
            }
            default:
                return "";
        }
    }

    private formatHeaderLines(menu: Menu): string[] {
        const prefix = "CONFIG_" + menu.name;

        switch (menu.type) {
            case menuType.bool:
            case menuType.tristate: {
                const value = this.toTristate(menu.value);
                if (value === "y") {
                    return [`#define ${prefix} 1`];
                }
                if (value === "m") {
                    return [`#define ${prefix}_MODULE 1`];
                }
                return [];
            }
            case menuType.int: {

                const value = this.normalizeIntValue(menu);
                return value === null ? [] : [`#define ${prefix} ${value}`];
            }
            case menuType.hex: {

                const value = this.normalizeHexValue(menu, "header");
                return value === null ? [] : [`#define ${prefix} ${value}`];
            }
            case menuType.string: {
                const value = this.normalizeStringValue(menu);
                return value === null ? [] : [`#define ${prefix} "${this.escapeString(value)}"`];
            }
            default:
                return [];
        }
    }

    private formatDefconfigLine(assignment: SymbolAssignment): string {
        const prefix = "CONFIG_" + assignment.name;

        switch (assignment.type) {
            case menuType.bool:
            case menuType.tristate: {
                const value = assignment.value as string;
                if (value === "n") {
                    return `# ${prefix} is not set`;
                }
                return `${prefix}=${value}`;
            }
            case menuType.int:
                return `${prefix}=${assignment.value}`;
            case menuType.hex:
                return `${prefix}=${assignment.value}`;
            case menuType.string:
                return `${prefix}="${this.escapeString(String(assignment.value))}"`;
            default:
                return "";
        }
    }

    private serializeMenuValue(menu: Menu): SymbolAssignment | null {
        if (!menu.name) {
            return null;
        }

        if (this.shouldSkipSymbol(menu)) {
            return null;
        }

        switch (menu.type) {
            case menuType.bool:
            case menuType.tristate: {
                const value = this.toTristate(menu.value);
                const defaultRaw = this.defaultValues.get(menu.name);
                const defaultValue = this.toTristate(defaultRaw);
                if (value === defaultValue) {
                    return null;
                }
                return { name: menu.name, type: menu.type, value };
            }
            case menuType.int: {
                if (this.valueMatchesActiveQuotedDefault(menu)) {
                    return null;
                }
                const value = this.normalizeIntValue(menu);
                const defaultValue = this.normalizeDefaultInt(this.defaultValues.get(menu.name));

                if (value === null || value === "") {
                    return null;
                }

                if (defaultValue !== null && this.decimalLiteralsEqual(value, defaultValue)) {
                    return null;
                }
                return { name: menu.name, type: menu.type, value };
            }
            case menuType.hex: {
                if (this.valueMatchesActiveQuotedDefault(menu)) {
                    return null;
                }

                const value = this.normalizeHexValue(menu, "verbatim");
                const defaultValue = this.normalizeDefaultHex(this.defaultValues.get(menu.name));
                if (!value) {
                    return null;
                }
                if (defaultValue && value.toLowerCase() === defaultValue.toLowerCase()) {
                    return null;
                }
                return { name: menu.name, type: menu.type, value };
            }
            case menuType.string: {
                const value = this.normalizeStringValue(menu);
                const defaultValue = this.normalizeDefaultString(this.defaultValues.get(menu.name));
                if (value === null && defaultValue === null) {
                    return null;
                }
                if (value !== null && defaultValue !== null && value === defaultValue) {
                    return null;
                }
                if (value === null) {
                    return null;
                }
                return { name: menu.name, type: menu.type, value };
            }
            default:
                return null;
        }
    }

    private normalizeIntValue(menu: Menu): string | null {
        const raw = menu.value;
        if (raw === null || raw === undefined) {
            return null;
        }

        const text = String(raw).trim();

        const value = parseSymbolValueLiteral(text, 10);

        if (menu.range && menu.range.length >= 2) {

            const effective = value ?? 0n;
            const clamped = this.clampBigInt(effective, menu.range);
            if (clamped !== effective) {
                return clamped.toString();
            }
        }

        if (value === null) {
            if (text === '') {

                return '';
            }

            if (this.valueMatchesActiveQuotedDefault(menu)) {
                return String(raw);
            }

            if (this.valueMatchesActiveDefaultText(menu, text)) {
                return text;
            }

            return null;
        }

        if (this.valueMatchesActiveQuotedDefault(menu)) {
            return String(raw);
        }
        return text;
    }

    private normalizeHexValue(menu: Menu, form: "canonical" | "verbatim" | "header" = "canonical"): string | null {
        const raw = menu.value;

        if (raw === null || raw === undefined) {
            return null;
        }

        let rawText: string | null = null;
        let value: bigint | null;
        if (typeof raw === "number") {

            if (!Number.isFinite(raw) || !Number.isInteger(raw)) {
                return null;
            }
            value = BigInt(raw);
        } else {
            rawText = String(raw).trim();

            value = parseSymbolValueLiteral(rawText, 16);
            if (value === null && rawText === "") {

                if (menu.range && menu.range.length >= 2) {
                    const clamped = this.clampBigInt(0n, menu.range);
                    if (clamped !== 0n) {

                        return formatRangeBound(clamped, 16);
                    }
                }
                return form === "header" ? "0x" : "";
            }
        }

        if (value === null) {
            if (this.valueMatchesActiveQuotedDefault(menu)) {
                const literal = String(raw);
                if (form === "header" && !literal.startsWith("0x") && !literal.startsWith("0X")) {
                    return "0x" + literal;
                }
                return literal;
            }
            return null;
        }

        const clamped = menu.range && menu.range.length >= 2 ? this.clampBigInt(value, menu.range) : value;

        let written: string;
        if (clamped !== value) {
            written = formatRangeBound(clamped, 16);
        } else if (this.valueMatchesActiveQuotedDefault(menu)) {

            written = String(raw);
        } else if (rawText !== null && form !== "canonical") {
            written = rawText;
        } else {
            written = formatRangeBound(value, 16);
        }

        if (form === "header") {

            return written.startsWith("0x") || written.startsWith("0X") ? written : "0x" + written;
        }

        return written;
    }

    private clampBigInt(value: bigint, range: readonly RangeBound[]): bigint {
        return clampToRangeBounds(value, range);
    }

    private decimalLiteralsEqual(a: string, b: string): boolean {
        if (a === b) {
            return true;
        }

        const exactA = parseSymbolValueLiteral(a, 10);
        const exactB = parseSymbolValueLiteral(b, 10);
        return exactA !== null && exactB !== null ? exactA === exactB : false;
    }

    private normalizeStringValue(menu: Menu): string | null {
        const raw = menu.value;
        if (raw === null || raw === undefined) {
            return null;
        }
        return raw.toString();
    }

    private normalizeDefaultInt(value: any): string | null {
        if (value === null || value === undefined || value === "") {
            return null;
        }
        if (typeof value === "number") {
            return Number.isNaN(value) ? null : String(value);
        }
        const text = String(value).trim();

        if (parseSymbolValueLiteral(text, 10) !== null) {
            return text;
        }

        const parsed = parseInt(text, 10);
        return Number.isNaN(parsed) ? null : String(parsed);
    }

    private normalizeDefaultHex(value: any): string | null {
        if (value === null || value === undefined || value === "") {
            return null;
        }
        if (typeof value === "string") {
            if (value.startsWith("0x") || value.startsWith("0X")) {
                return value;
            }

            if (HEX_BODY_RE.test(value)) {
                return "0x" + value.toUpperCase();
            }

            const exact = parseSymbolValueLiteral(value, 16);
            if (exact !== null) {
                return formatRangeBound(exact, 16);
            }
        }
        const parsed = typeof value === "number" ? value : parseInt(value.toString(), 16);
        if (Number.isNaN(parsed)) {
            return null;
        }
        if (Number.isInteger(parsed)) {

            return formatRangeBound(BigInt(parsed), 16);
        }

        return "0x" + parsed.toString(16).toUpperCase();
    }

    private normalizeDefaultString(value: any): string | null {
        if (value === null || value === undefined) {
            return null;
        }
        return value.toString();
    }

    private toTristate(value: any): "y" | "m" | "n" {
        if (value === true || value === "y" || value === "Y" || value === 2) {
            return "y";
        }
        if (value === "m" || value === "M" || value === 1) {
            return "m";
        }
        return "n";
    }

    private escapeString(value: string): string {
        return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    }

    private async writeFileIfChanged(
        filename: string,
        content: string,
        saveOld: boolean,
        preReadExisting?: string | null
    ): Promise<void> {
        let existing: string | null = null;
        if (preReadExisting !== undefined) {
            existing = preReadExisting;
        } else {
            try {
                existing = await fs.promises.readFile(filename, "utf8");
            } catch (error) {

                const code = (error as NodeJS.ErrnoException | null)?.code;
                if (code !== "ENOENT") {
                    throw error;
                }
                existing = null;
            }
        }

        if (existing === content) {
            return;
        }

        if (saveOld && existing !== null) {
            await this.saveOldFile(filename, existing);
        }

        const targetPath = await this.resolveWriteTarget(filename);
        let existingStat: fs.Stats | null = null;
        try {
            existingStat = await fs.promises.stat(targetPath);
        } catch { /* intentionally empty */

        }

        if (existingStat !== null && existingStat.nlink > 1) {
            await this.ensureInPlaceBackup(filename, existing, saveOld);
            await this.writeInPlace(targetPath, content, existing);
            return;
        }

        const tempPath = path.join(
            path.dirname(targetPath),
            `${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
        );
        try {
            await fs.promises.writeFile(tempPath, content, "utf8");
        } catch (error) {

            const code = (error as NodeJS.ErrnoException | null)?.code;
            if (code === "EACCES" || code === "EROFS" || code === "EPERM") {
                Logger.warn(
                    `Cannot create a temporary file next to ${targetPath} (${code}); ` +
                        `falling back to a non-atomic in-place write.`
                );
                await this.ensureInPlaceBackup(filename, existing, saveOld);
                await this.writeInPlace(targetPath, content, existing);
                return;
            }
            await this.removeTempFile(tempPath);
            throw error;
        }

        try {
            if (existingStat !== null) {
                await fs.promises.chmod(tempPath, existingStat.mode);
            }
            await fs.promises.rename(tempPath, targetPath);
        } catch (error) {
            await this.removeTempFile(tempPath);
            throw error;
        }
    }

    private async ensureInPlaceBackup(filename: string, existing: string | null, alreadySaved: boolean): Promise<void> {
        if (existing === null || alreadySaved) {
            return;
        }
        await this.saveOldFile(filename, existing);
    }

    private async writeInPlace(targetPath: string, content: string, original: string | null): Promise<void> {
        const buffer = Buffer.from(content, "utf8");
        let handle: fs.promises.FileHandle;
        try {
            handle = await fs.promises.open(targetPath, "r+");
        } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code;
            if (code === "ENOENT") {

                await fs.promises.writeFile(targetPath, content, "utf8");
                return;
            }
            throw error;
        }

        let failure: unknown = null;
        try {
            await this.writeAllAt(handle, buffer);
            await handle.truncate(buffer.length);
        } catch (error) {
            failure = error;
            await this.rollbackInPlace(handle, targetPath, original);
        }

        try {
            await handle.close();
        } catch (closeError) {
            if (failure === null) {
                throw closeError;
            }
            const detail = closeError instanceof Error ? closeError.message : String(closeError);
            Logger.warn(`Closing ${targetPath} after a failed in-place write also failed: ${detail}`);
        }

        if (failure !== null) {
            throw failure;
        }
    }

    private async writeAllAt(handle: fs.promises.FileHandle, buffer: Buffer): Promise<void> {
        let written = 0;
        while (written < buffer.length) {
            const result = await handle.write(buffer, written, buffer.length - written, written);
            if (result.bytesWritten <= 0) {
                const error: NodeJS.ErrnoException = new Error(
                    `In-place write stalled after ${written}/${buffer.length} bytes`
                );
                error.code = "ENOSPC";
                throw error;
            }
            written += result.bytesWritten;
        }
    }

    private async rollbackInPlace(
        handle: fs.promises.FileHandle,
        targetPath: string,
        original: string | null
    ): Promise<void> {
        if (original === null) {

            return;
        }
        const restore = Buffer.from(original, "utf8");
        try {
            await this.writeAllAt(handle, restore);
            await handle.truncate(restore.length);
            Logger.warn(
                `In-place write to ${targetPath} failed; the previous content was restored in place.`
            );
        } catch (restoreError) {
            const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
            Logger.error(
                `In-place write to ${targetPath} failed and the previous content could not be ` +
                    `restored (${detail}). Recover it from the .old backup next to the target path.`
            );
        }
    }

    private async removeTempFile(tempPath: string): Promise<void> {
        try {
            await fs.promises.unlink(tempPath);
        } catch (_) { /* intentionally empty */

        }
    }

    private async resolveWriteTarget(filename: string): Promise<string> {
        try {
            return await fs.promises.realpath(filename);
        } catch { /* intentionally empty */

        }

        let current = filename;
        for (let hops = 0; hops < 8; hops++) {
            let st: fs.Stats;
            try {
                st = await fs.promises.lstat(current);
            } catch {
                break; // 这一级不存在：就在解析出的当前路径新建
            }
            if (!st.isSymbolicLink()) {
                break; // realpath 之前失败是权限一类的原因，按原路径处理
            }
            const link = await fs.promises.readlink(current);
            current = path.isAbsolute(link) ? link : path.join(path.dirname(current), link);
        }
        try {
            const parentReal = await fs.promises.realpath(path.dirname(current));
            return path.join(parentReal, path.basename(current));
        } catch {
            return current;
        }
    }

    private async saveOldFile(filename: string, content: string): Promise<void> {
        const backupPath = `${filename}.old`;
        try {
            await fs.promises.writeFile(backupPath, content, "utf8");
        } catch (error) {

            const detail = error instanceof Error ? error.message : String(error);
            Logger.warn(`Failed to write backup file ${backupPath}: ${detail}`);
        }
    }
}
