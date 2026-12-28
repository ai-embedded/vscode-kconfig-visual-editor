
import { postMessageSafely, useMenuconfigStore } from "../store";
import type { Menu } from "../../../menuconfig/Menu";
import { buildFlatItems } from "../themes/default/menuconfigLogic";
import { collectSymbolReadonly, collectSymbolValues, DUPLICATE_SYMBOL_KEY, walkMenus } from "./symbolSnapshot";
import { describeCapabilities, observePageCapabilities, requireCapabilities } from "./capabilityProbe";
import { describeProbe, probeScrollContainer, themeOf } from "./themeProbe";

export const E2E_ENABLED_FLAG = '__KCONFIG_E2E_ENABLED';

const DEFAULT_WAIT_TIMEOUT_MS = 15_000;

const WAIT_POLL_INTERVAL_MS = 50;

const SCROLL_SETTLE_TIMEOUT_MS = 500;

function ctxLogScrollSettleTimeout(expectedTop: number, actualTop: number): void {
    console.warn(
        `[scrollUntilVisible] scrollTop did not settle within ${SCROLL_SETTLE_TIMEOUT_MS}ms: `
        + `expected=${expectedTop} actual=${actualTop} (continuing; this theme may not write back scrollTop)`,
    );
}

const MAX_SEMANTIC_TEXT_LENGTH = 200;

export interface E2EAction {
    type: string;
    selector?: string;
    rootSelector?: string;
    timeoutMs?: number;
    key?: string;
    ctrl?: boolean;
    shift?: boolean;
    ms?: number;

    flag?: string;

    value?: unknown;
}

interface ActionEvent {
    action: E2EAction;
    at: string;
    ok: boolean;
    result?: unknown;
    error?: string;
}

export interface ExecuteResult {
    ok: boolean;
    events: ActionEvent[];
    semantics?: Array<{ selector: string; rootSelector?: string; nodes: unknown[] }>;
    error?: string;
}

export function enabled(): boolean {
    return (window as unknown as Record<string, unknown>)[E2E_ENABLED_FLAG] === true;
}

function now(): string {
    return new Date().toISOString();
}

function describeSelector(action: E2EAction): string {
    return action.selector ?? action.rootSelector ?? '(none)';
}

function truncate(text: string): string {
    return text.length > MAX_SEMANTIC_TEXT_LENGTH
        ? `${text.slice(0, MAX_SEMANTIC_TEXT_LENGTH)}…`
        : text;
}

function findMenuByName(items: readonly Menu[], selector: string | undefined): Menu | undefined {
    const targetName = String(selector ?? "").replace(/^#/, "");
    let found: Menu | undefined;
    walkMenus(items, (menu) => {
        if (menu.name === targetName) {
            found = menu;
            return false;
        }
        return true;
    });
    return found;
}

async function waitForElement(selector: string, timeoutMs: number): Promise<Element> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const element = document.querySelector(selector);
        if (element) {
            return element;
        }
        if (Date.now() >= deadline) {
            throw new Error(`waitForElement timed out after ${timeoutMs}ms: ${selector}`);
        }
        await new Promise(resolve => setTimeout(resolve, WAIT_POLL_INTERVAL_MS));
    }
}

function semanticOf(element: Element): Record<string, unknown> {
    const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();

    const asInput = element as HTMLInputElement;
    const inputValue = typeof asInput.value === "string" ? truncate(asInput.value) : undefined;

    const disabled = (element as HTMLInputElement).disabled;
    const readOnly = (element as HTMLInputElement).readOnly;

    const role = element.getAttribute("role");
    const hasInteractiveControl = role === "checkbox" || element.querySelector("input,select,button") !== null;
    const staticValueText = element.querySelector(".kconfig-value-fixed") !== null;

    const visible = (element as HTMLElement).offsetParent !== null;
    return {
        tag: element.tagName.toLowerCase(),
        text: truncate(text),
        ...(inputValue === undefined ? {} : { inputValue }),
        ...(element.id ? { id: element.id } : {}),
        ...(typeof disabled === "boolean" ? { disabled } : {}),
        ...(typeof readOnly === "boolean" ? { readOnly } : {}),

        hasInteractiveControl,
        ...(staticValueText ? { staticValueText } : {}),
        visible,
        dataAttrs: Object.fromEntries(
            Array.from(element.attributes)
                .filter(attr => attr.name.startsWith("data-"))
                .map(attr => [attr.name, attr.value]),
        ),
    };
}

export async function executeScenarioActions(actions: readonly E2EAction[]): Promise<ExecuteResult> {
    if (!enabled()) {
        return { ok: false, events: [], error: "scenario executor disabled (flag not injected)" };
    }
    const events: ActionEvent[] = [];
    const semantics: ExecuteResult["semantics"] = [];

    for (const action of actions) {
        const started = now();
        try {
            let result: unknown;
            switch (action.type) {
                case "waitForElement": {
                    await waitForElement(action.selector ?? "", action.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
                    result = { found: true };
                    break;
                }
                case "click": {
                    const element = await waitForElement(action.selector ?? "", DEFAULT_WAIT_TIMEOUT_MS);
                    (element as HTMLElement).click();
                    result = { clicked: true };
                    break;
                }
                case "expandAllMenus": {

                    const store = useMenuconfigStore();

                    const caps = observePageCapabilities();
                    requireCapabilities(caps, ["progressSignal"]);

                    const progressOf = caps.read;

                    const probe = probeScrollContainer();

                    const searchActive = Boolean(
                        (store as unknown as { searchString?: { value?: unknown } }).searchString?.value,
                    );
                    if (searchActive) {
                        throw new Error(
                            "expandAllMenus 在搜索激活时是 no-op（store.isCollapseAllBlocked()），"
                                + "此刻无法验证「展开」是否生效。"
                                + "调用方应先清除搜索再展开——把它当成成功会掩盖未验证的步骤。",
                        );
                    }

                    const before = progressOf();
                    store.expandAllMenus();
                    const deadline = Date.now() + (action.timeoutMs ?? 10_000);
                    const samples: number[] = [];
                    let settled = false;

                    const nextFrame = () => new Promise<void>(resolve => {
                        let done = false;
                        const finish = () => {
                            if (done) {
                                return;
                            }
                            done = true;
                            resolve();
                        };
                        window.requestAnimationFrame(finish);

                        window.setTimeout(finish, 50);
                    });
                    while (Date.now() < deadline && !settled) {
                        await nextFrame();
                        samples.push(progressOf());
                        if (samples.length < 3) {
                            continue;
                        }
                        const last3 = samples.slice(-3);
                        const unchangedFor3Frames = last3.every(v => v === last3[0]);
                        if (!unchangedFor3Frames) {
                            continue;
                        }

                        if (last3[0] !== before || samples.length >= 30) {
                            settled = true;
                        }
                    }
                    const rows = document.querySelectorAll("[data-symbol]").length;

                    result = {
                        expanded: true,
                        rows,
                        spacerHeightBefore: before,
                        spacerHeightAfter: progressOf(),
                        theme: themeOf(probe),
                        virtualized: probe.virtualized,
                    };
                    break;
                }
                case "scrollUntilVisible": {

                    const selector = action.selector ?? "";

                    const caps = observePageCapabilities();
                    requireCapabilities(caps, ["scrollContainer"]);
                    const probe = probeScrollContainer();
                    const container = caps.container as HTMLElement;
                    if (!selector) {
                        throw new Error("scrollUntilVisible requires a selector");
                    }
                    if (!container) {
                        throw new Error("scrollUntilVisible: no scroll container found");
                    }
                    const step = Math.max(100, Math.floor(container.clientHeight / 2));

                    const waitFrames = async (frames: number) => {
                        for (let i = 0; i < frames; i += 1) {
                            await new Promise<void>(resolve => {
                                let done = false;
                                const finish = () => {
                                    if (done) {
                                        return;
                                    }
                                    done = true;
                                    resolve();
                                };
                                window.requestAnimationFrame(finish);
                                window.setTimeout(finish, 50);
                            });
                        }
                    };

                    const isInsideViewport = (): boolean => {
                        const el = document.querySelector(selector);
                        if (!el) {
                            return false;
                        }
                        const elRect = el.getBoundingClientRect();
                        const box = container.getBoundingClientRect();

                        const overlapTop = Math.max(elRect.top, box.top);
                        const overlapBottom = Math.min(elRect.bottom, box.bottom);
                        return overlapBottom > overlapTop;
                    };
                    let found = isInsideViewport();
                    let scrolls = 0;

                    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);

                    const positions: number[] = [];
                    for (let y = 0; y <= maxScroll; y += step) {
                        positions.push(y);
                    }

                    positions.push(-1, -1);

                    const scanDeadline = Date.now() + (action.timeoutMs ?? 20_000);
                    for (;;) {

                    const liveMaxNow = Math.max(0, container.scrollHeight - container.clientHeight);
                    const roundStep = Math.max(100, Math.floor(container.clientHeight / 2));
                    const roundPositions: number[] = [];
                    for (let yy = 0; yy <= liveMaxNow; yy += roundStep) {
                        roundPositions.push(yy);
                    }
                    roundPositions.push(-1, -1);
                    for (const y of roundPositions) {
                        if (found || scrolls >= 200 || Date.now() >= scanDeadline) {
                            break;
                        }

                        const liveMax = Math.max(0, container.scrollHeight - container.clientHeight);

                        const writeTop = y < 0 ? liveMax : Math.min(y, liveMax);
                        const topBeforeWrite = container.scrollTop;
                        container.scrollTop = writeTop;

                        if (Math.abs(container.scrollTop - writeTop) > 2) {
                            console.warn(
                                `[scrollUntilVisible] scrollTop write clamped/ignored: `
                                + `before=${topBeforeWrite} wrote=${writeTop} readBack=${container.scrollTop} `
                                + `liveMax=${liveMax} (scrollHeight=${container.scrollHeight} clientHeight=${container.clientHeight})`,
                            );
                        }

                        container.dispatchEvent(new Event("scroll"));

                        const settleBudget = Math.min(
                            SCROLL_SETTLE_TIMEOUT_MS,
                            Math.max(50, Math.floor((scanDeadline - Date.now()) / 4)),
                        );
                        const settleDeadline = Date.now() + settleBudget;

                        for (;;) {
                            if (isInsideViewport()) {

                                await waitFrames(2);
                                break;
                            }
                            if (Date.now() >= settleDeadline) {

                                ctxLogScrollSettleTimeout(writeTop, container.scrollTop);
                                const dbgEl = document.querySelector(selector);
                                const dbgSymbol = /data-symbol="([^"]+)"/.exec(selector)?.[1] ?? "";
                                const dbgRow = dbgSymbol
                                    ? document.querySelector(`[data-symbol="${dbgSymbol}"]`)
                                    : null;
                                const boxRect = container.getBoundingClientRect();
                                console.warn(
                                    `[scrollUntilVisible] miss: symbol=${dbgSymbol} `
                                    + `elInDom=${dbgEl !== null} rowInDom=${dbgRow !== null} `
                                    + `containerTop=${Math.round(boxRect.top)} containerBottom=${Math.round(boxRect.bottom)} `
                                    + (dbgEl
                                        ? `elTop=${Math.round(dbgEl.getBoundingClientRect().top)} elBottom=${Math.round(dbgEl.getBoundingClientRect().bottom)}`
                                        : "el=absent"),
                                );
                                break;
                            }
                            await waitFrames(1);
                        }
                        found = isInsideViewport();
                        scrolls += 1;
                    }

                    if (!found) {
                        await waitFrames(6);
                        found = isInsideViewport();
                    }

                    if (found || Date.now() >= scanDeadline) {
                        break;
                    }
                    }
                    if (!found) {

                        const store = useMenuconfigStore();
                        const flat = buildFlatItems((store.items ?? []) as Menu[], store.searchString);
                        const wanted = /data-symbol="([^"]+)"/.exec(selector)?.[1] ?? "";
                        const flatIndex = flat.findIndex(item => item.config.name === wanted);
                        const inDomNoInput =
                            document.querySelector(`[data-symbol="${wanted}"]`) !== null;

                        const usesVirtualScroll = caps.progressSignal.kind === "spacerHeight";
                        const renderedRows = Array.from(
                            document.querySelectorAll(
                                usesVirtualScroll ? ".virtual-config-row" : ".table-row",
                            ),
                        ).map(row => (row.querySelector("[data-symbol]") as HTMLElement | null)?.dataset.symbol
                            ?? (row.textContent || "").trim().slice(0, 24));
                        const inner = usesVirtualScroll
                            ? (document.querySelector(".virtual-inner") as HTMLElement | null)
                            : null;
                        const spacer = usesVirtualScroll
                            ? (document.querySelector(".virtual-spacer") as HTMLElement | null)
                            : null;
                        throw new Error(
                            `scrollUntilVisible: ${selector} not found after ${scrolls} scroll step(s)` +
                                `; container=${container.id || container.className || container.tagName}` +
                                ` clientHeight=${container.clientHeight} scrollHeight=${container.scrollHeight}` +
                                ` scrollTop=${container.scrollTop}` +
                                ` symbolRows=${document.querySelectorAll("[data-symbol]").length}` +
                                `; flatTotal=${flat.length} flatIndex=${flatIndex}` +
                                ` rowInDom=${inDomNoInput}` +
                                ` storeTotal=${store.items.length}` +
                                ` search=${JSON.stringify(store.searchString ?? "")}` +
                                `; ${describeProbe(probe)} caps=${describeCapabilities(observePageCapabilities())}` +
                                (usesVirtualScroll
                                    ? ` spacer=${spacer?.style.height ?? "?"} inner=${inner?.style.transform ?? "?"}`
                                    : "") +
                                ` rendered=${JSON.stringify(renderedRows)}` +
                                `; flatNames=${JSON.stringify(
                                    flat.slice(Math.max(0, flatIndex - 2), flatIndex + 3).map(i => i.config.name || i.config.id),
                                )}`,
                        );
                    }
                    result = { scrolls };
                    break;
                }
                case "key": {
                    const target = (action.selector
                        ? await waitForElement(action.selector, DEFAULT_WAIT_TIMEOUT_MS)
                        : document.body) as HTMLElement;
                    target.dispatchEvent(new KeyboardEvent("keydown", {
                        key: action.key,
                        ctrlKey: !!action.ctrl,
                        shiftKey: !!action.shift,
                        bubbles: true,
                    }));
                    result = { key: action.key };
                    break;
                }
                case "setInputValue": {

                    const element = (await waitForElement(
                        action.selector ?? "",
                        DEFAULT_WAIT_TIMEOUT_MS
                    )) as HTMLInputElement;
                    if (typeof element.value !== "string") {
                        throw new Error(`setInputValue target is not an input element: ${action.selector ?? ""}`);
                    }
                    if (element.disabled) {
                        throw new Error(`setInputValue target is disabled: ${action.selector ?? ""}`);
                    }
                    const nextValue = String(action.value ?? "");
                    const previousValue = element.value;
                    element.value = nextValue;

                    element.dispatchEvent(new Event("input", { bubbles: true }));
                    result = { value: nextValue, previousValue };
                    break;
                }
                case "blur": {

                    const element = await waitForElement(action.selector ?? "", DEFAULT_WAIT_TIMEOUT_MS);
                    element.dispatchEvent(new FocusEvent("blur"));
                    result = { blurred: true };
                    break;
                }
                case "selectChoiceOption": {

                    const element = (await waitForElement(
                        action.selector ?? "",
                        DEFAULT_WAIT_TIMEOUT_MS,
                    )) as HTMLSelectElement;
                    if (element.tagName !== "SELECT") {
                        throw new Error(
                            `selectChoiceOption target is not a <select> (got <${element.tagName.toLowerCase()}>): ` +
                                `${action.selector ?? ""}`,
                        );
                    }
                    if (element.disabled) {
                        throw new Error(`selectChoiceOption target is disabled: ${action.selector ?? ""}`);
                    }
                    const wanted = String(action.value ?? "");
                    const optionValues = Array.from(element.options).map(option => option.value);
                    if (!optionValues.includes(wanted)) {
                        throw new Error(
                            `selectChoiceOption: option ${JSON.stringify(wanted)} not in ` +
                                `${JSON.stringify(optionValues)} (${action.selector ?? ""})`,
                        );
                    }
                    const previousValue = element.value;
                    element.value = wanted;

                    element.dispatchEvent(new Event("change", { bubbles: true }));

                    if (element.value !== wanted) {
                        throw new Error(
                            `selectChoiceOption: value did not stick ` +
                                `(wanted ${JSON.stringify(wanted)}, now ${JSON.stringify(element.value)}) ` +
                                `(${action.selector ?? ""})`,
                        );
                    }
                    result = { previousValue, value: wanted, options: optionValues };
                    break;
                }
                case "cycleTristate": {

                    const target = String(action.value ?? "");
                    if (target !== "n" && target !== "m" && target !== "y") {
                        throw new Error(`cycleTristate target must be n/m/y, got ${JSON.stringify(target)}`);
                    }
                    const button = (await waitForElement(
                        action.selector ?? "",
                        DEFAULT_WAIT_TIMEOUT_MS
                    )) as HTMLElement;
                    if (button.tagName !== "BUTTON") {
                        throw new Error(
                            `cycleTristate target is not a <button> (got <${button.tagName.toLowerCase()}>): ` +
                                `${action.selector ?? ""}`
                        );
                    }
                    if ((button as HTMLButtonElement).disabled) {
                        throw new Error(`cycleTristate target is disabled: ${action.selector ?? ""}`);
                    }
                    const readTier = (): string => {
                        const match = /\b([nmy])\b/.exec(button.className);
                        return match ? match[1] : "";
                    };

                    const startTier = readTier();
                    if (startTier === "") {
                        throw new Error(
                            `cycleTristate cannot read current tier from class="${button.className}" ` +
                                `(${action.selector ?? ""})`,
                        );
                    }

                    const nextFrame = (): Promise<void> =>
                        new Promise<void>(resolve => {
                            let done = false;
                            const finish = () => {
                                if (done) return;
                                done = true;
                                resolve();
                            };
                            window.requestAnimationFrame(finish);

                            window.setTimeout(finish, 50);
                        });

                    const maxClicks = 3;
                    let clicks = 0;
                    while (readTier() !== target) {
                        if (clicks >= maxClicks) {
                            throw new Error(
                                `cycleTristate cannot reach "${target}" from "${startTier}" in ${maxClicks} click(s); ` +
                                    `now on "${readTier()}" (${action.selector ?? ""})`,
                            );
                        }
                        button.click();
                        clicks += 1;
                        await nextFrame();
                    }
                    const endTier = readTier();
                    if (endTier !== target) {
                        throw new Error(
                            `cycleTristate ended on "${endTier}", expected "${target}" ` +
                                `(start="${startTier}", clicks=${clicks}, ${action.selector ?? ""})`,
                        );
                    }
                    result = { startTier, endTier, clicks };
                    break;
                }
                case "sleep": {
                    await new Promise(resolve => setTimeout(resolve, action.ms ?? 0));
                    result = { ms: action.ms ?? 0 };
                    break;
                }
                case "setSymbolValue": {

                    const store = useMenuconfigStore();
                    const targetName = String(action.selector ?? "").replace(/^#/, "");
                    const found = findMenuByName(store.items ?? [], action.selector);
                    if (!found) {
                        throw new Error(`no menu named "${targetName}" in the webview tree`);
                    }
                    if (found.type !== "bool") {
                        throw new Error(`menu "${targetName}" is not a bool (type=${String(found.type)})`);
                    }
                    const previousValue = found.value;
                    const setOk = store.setMenuValueById(String(found.id), action.value);
                    if (!setOk) {
                        throw new Error(`setMenuValueById failed for ${targetName}`);
                    }
                    store.sendNewValue(found);
                    result = { name: targetName, previousValue, value: action.value, sent: true };
                    break;
                }
                case "getSymbolValue": {

                    const store = useMenuconfigStore();
                    const targetName = String(action.selector ?? "").replace(/^#/, "");
                    const found = findMenuByName(store.items ?? [], action.selector);
                    if (!found) {
                        throw new Error(`no menu named "${targetName}" in the webview tree`);
                    }
                    result = {
                        name: targetName,
                        value: found.value,
                        type: found.type,
                        isVisible: found.isVisible,

                        isReadonly: found.isReadonly === true,
                        readonlyReason: found.readonlyReason ?? "",

                        range: Array.isArray(found.range) ? [...found.range] : null,
                    };
                    break;
                }
                case "readFlag": {

                    const name = String(action.flag ?? "");
                    const value = (window as unknown as Record<string, unknown>)[name];
                    result = { flag: name, present: name in window, value: value === undefined ? null : Boolean(value) };
                    break;
                }
                case "readAllSymbolValues": {

                    const store = useMenuconfigStore();
                    const symbols = collectSymbolValues(store.items ?? []);
                    result = {
                        symbols,

                        readonly: collectSymbolReadonly(store.items ?? []),
                        count: Object.keys(symbols).filter(key => key !== DUPLICATE_SYMBOL_KEY).length,
                    };
                    break;
                }
                case "readSemantic": {
                    const root = action.rootSelector
                        ? await waitForElement(action.rootSelector, DEFAULT_WAIT_TIMEOUT_MS)
                        : document;
                    const nodes = Array.from(root.querySelectorAll(action.selector ?? ""))
                        .slice(0, 500)
                        .map(semanticOf);
                    semantics.push({ selector: action.selector ?? "", rootSelector: action.rootSelector, nodes });
                    result = { count: nodes.length };
                    break;
                }
                default:
                    throw new Error(`unsupported action type: ${String(action.type)}`);
            }
            events.push({ action, at: started, ok: true, result });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            events.push({ action, at: started, ok: false, error: message });
            return {
                ok: false,
                events,
                error: `action ${action.type} on ${describeSelector(action)} failed: ${message}`,
            };
        }
    }

    return { ok: true, events, ...(semantics.length > 0 ? { semantics } : {}) };
}

export async function handleE2ERequest(
    request: { requestId?: unknown; nonce?: unknown; actions?: unknown },
    postBack: (message: unknown) => void,
): Promise<void> {
    if (!enabled()) {
        postBack({
            type: "kconfigE2EResult",
            requestId: request.requestId,
            nonce: request.nonce,
            ok: false,
            error: "scenario executor disabled",
        });
        return;
    }
    const actions = Array.isArray(request.actions) ? (request.actions as E2EAction[]) : [];
    const result = await executeScenarioActions(actions);
    postBack({
        type: "kconfigE2EResult",
        requestId: request.requestId,
        nonce: request.nonce,
        ok: result.ok,
        ...(result.error ? { error: result.error } : {}),
        ...(result.events ? { events: result.events } : {}),
        ...(result.semantics ? { semantics: result.semantics } : {}),
    });
}

export function postToHost(message: unknown): void {
    postMessageSafely(message);
}
