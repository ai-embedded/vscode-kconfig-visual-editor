
import * as vscode from 'vscode';

import { Logger } from '../../../logger/logger';
import { ParsedTreeCache } from '../../../menuconfig/ParsedTreeCache';

export { ScenarioChannel, E2E_COMMAND_ID } from './scenarioChannel';
import { E2E_COMMAND_ID } from './scenarioChannel';

let runningUnderTest: boolean | undefined;

export function isRunningUnderTest(): boolean {
    return runningUnderTest === true;
}

export function queryCacheEpoch(): number {
    return ParsedTreeCache.currentEpoch();
}

export function registerScenarioBridge(
    context: vscode.ExtensionContext,
    options: {

        getPanel: () => PanelBridge | undefined;
    },
): vscode.Disposable | undefined {

    const extensionModeEnum = (vscode as { ExtensionMode?: { Test?: unknown } }).ExtensionMode;
    runningUnderTest = extensionModeEnum?.Test !== undefined
        && context.extensionMode === (extensionModeEnum.Test as vscode.ExtensionMode);

    if (!runningUnderTest) {
        Logger.debug(() => '[E2E] Test bridge not registered: not running under ExtensionMode.Test');
        return undefined;
    }
    Logger.info(() => '[E2E] Test bridge registered (ExtensionMode.Test)');

    return vscode.commands.registerCommand(
        E2E_COMMAND_ID,
        async (payload?: { kind?: string; actions?: unknown; path?: string }) => {

            if (payload?.kind === 'cacheEpoch') {
                return { ok: true, epoch: ParsedTreeCache.currentEpoch() };
            }
            const panel = options.getPanel();
            if (!panel) {
                return { ok: false, error: 'no menuconfig panel is open' };
            }

            if (payload?.kind === 'treeSymbols') {
                return { ok: true, symbols: panel.queryTreeSymbols() };
            }
            if (payload?.kind === 'snapshot') {
                return { ok: true, snapshot: panel.getScenarioSnapshot() };
            }

            if (payload?.kind === 'save') {
                const saved = await panel.requestSave();
                return { ok: saved, saved };
            }

            if (payload?.kind === 'saveDefconfig') {
                const target = typeof payload?.path === 'string' && payload.path ? payload.path : undefined;
                const saved = await panel.requestSaveDefconfig(target);
                return { ok: saved, saved };
            }
            if (payload?.kind === 'closePanel') {
                panel.disposePanel();
                return { ok: true, closed: true };
            }
            const actions = Array.isArray(payload?.actions) ? payload?.actions : [];
            if (actions.length === 0) {
                return { ok: false, error: 'no actions supplied' };
            }
            try {
                const result = await panel.runScenarioActions(actions);
                return { ok: true, ...(result as Record<string, unknown>) };
            } catch (error) {
                return { ok: false, error: error instanceof Error ? error.message : String(error) };
            }
    });
}

export interface PanelBridge {
    runScenarioActions(actions: readonly unknown[]): Promise<unknown>;

    getScenarioSnapshot(): Record<string, unknown>;

    requestSave(): Promise<boolean>;

    requestSaveDefconfig(filepath?: string): Promise<boolean>;

    queryTreeSymbols(): string[];

    disposePanel(): void;
}
