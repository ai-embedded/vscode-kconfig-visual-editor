/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *    http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as vscode from 'vscode';

import { Logger } from '../logger/logger';
import { ParsedTreeCache } from './ParsedTreeCache';

export const KCONFIG_SOURCE_GLOB = '**/{Kconfig,Kconfig.*,kconfig,Config.in}';

export function isWatchedKconfigSourceFile(fsPath: string): boolean {
    const name = fileNameOf(fsPath);
    return name === 'Kconfig' || name === 'kconfig' || name === 'Config.in' || name.startsWith('Kconfig.');
}

export function fileNameOf(fsPath: string): string {
    const segments = fsPath.split(/[\\/]/).filter(segment => segment.length > 0);
    return segments.length > 0 ? segments[segments.length - 1] : fsPath;
}

type KconfigSourceEvent = 'created' | 'changed' | 'deleted';

export class FileWatcher {
    private readonly context: vscode.ExtensionContext;

    private readonly folderSubscriptions = new Map<string, vscode.Disposable[]>();
    private folderChangeListener: vscode.Disposable | undefined;
    private initialized = false;
    private disposed = false;

    constructor(context: vscode.ExtensionContext) {
        this.context = context;
    }

    public initialize(): void {
        if (this.disposed) {
            Logger.warn('[FILE_WATCHER] initialize() called on a disposed watcher, ignored');
            return;
        }

        if (this.initialized) {
            Logger.debug('[FILE_WATCHER] already initialized, ignoring duplicate initialize()');
            return;
        }
        this.initialized = true;

        this.context.subscriptions.push(this);

        for (const folder of vscode.workspace.workspaceFolders || []) {
            this.watchFolder(folder);
        }

        this.folderChangeListener = vscode.workspace.onDidChangeWorkspaceFolders(event => {
            for (const removed of event.removed) {
                this.unwatchFolder(removed.uri.toString());
            }
            for (const added of event.added) {
                this.watchFolder(added);
            }

            ParsedTreeCache.clearAll('workspace folders changed');
        });
    }

    private watchFolder(folder: vscode.WorkspaceFolder): void {
        const key = folder.uri.toString();
        if (this.folderSubscriptions.has(key)) {
            return;
        }

        const subscriptions: vscode.Disposable[] = [];

        const kconfigWatcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern(folder, KCONFIG_SOURCE_GLOB)
        );
        subscriptions.push(kconfigWatcher);
        subscriptions.push(kconfigWatcher.onDidCreate(uri => this.handleKconfigSourceEvent('created', uri)));
        subscriptions.push(kconfigWatcher.onDidChange(uri => this.handleKconfigSourceEvent('changed', uri)));
        subscriptions.push(kconfigWatcher.onDidDelete(uri => this.handleKconfigSourceEvent('deleted', uri)));

        this.folderSubscriptions.set(key, subscriptions);
        Logger.info(() => `[FILE_WATCHER] watching ${folder.uri.fsPath}`);
    }

    private unwatchFolder(key: string): void {
        const subscriptions = this.folderSubscriptions.get(key);
        if (!subscriptions) {
            return;
        }
        this.folderSubscriptions.delete(key);
        for (const subscription of subscriptions) {
            try {
                subscription.dispose();
            } catch (error) {
                Logger.error('[FILE_WATCHER] failed to dispose a watcher subscription', error as Error);
            }
        }
    }

    private handleKconfigSourceEvent(event: KconfigSourceEvent, uri: vscode.Uri): void {
        ParsedTreeCache.clearAll(`Kconfig source ${event}: ${uri.fsPath}`);
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.initialized = false;

        for (const key of Array.from(this.folderSubscriptions.keys())) {
            this.unwatchFolder(key);
        }
        this.folderSubscriptions.clear();

        this.folderChangeListener?.dispose();
        this.folderChangeListener = undefined;
    }
}
