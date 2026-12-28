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

interface OutputChannelLike {
    appendLine(value: string): void;
    show(): void;
    dispose(): void;
}

interface DisposableLike {
    dispose?(): void;
}

interface ConfigurationChangeEventLike {
    affectsConfiguration(section: string): boolean;
}

interface WorkspaceConfigurationLike {
    get<T>(section: string, defaultValue: T): T;
}

interface VscodeLike {
    window?: {
        createOutputChannel?(name: string): OutputChannelLike;
    };
    workspace?: {
        getConfiguration?(section?: string): WorkspaceConfigurationLike;
        onDidChangeConfiguration?(
            listener: (e: ConfigurationChangeEventLike) => void
        ): DisposableLike | undefined;
    };
}

let vscode: VscodeLike | null;
try {

    vscode = require("vscode") as VscodeLike;
} catch {

    vscode = null;
}

export class Logger {
    private static resolveMessage(message: string | (() => string)): string {
        if (typeof message === "function") {
            try {
                return message();
            } catch (error) {
                return `[LOGGER_MESSAGE_FACTORY_ERROR] ${error instanceof Error ? error.message : String(error)}`;
            }
        }
        return message;
    }

    private static outputChannel: OutputChannelLike | null = null;
    private static cachedEnabled: boolean | null = null;
    private static configListener: DisposableLike | null = null;

    private static disposed = false;

    private static getOutputChannel(): OutputChannelLike | null {
        if (Logger.disposed) {
            return null;
        }
        if (!Logger.outputChannel && vscode?.window && typeof vscode.window.createOutputChannel === "function") {
            Logger.outputChannel = vscode.window.createOutputChannel("Kconfig");
        }
        return Logger.outputChannel;
    }

    private static disposeConfigListener(): void {
        if (Logger.configListener) {
            if (typeof Logger.configListener.dispose === "function") {
                Logger.configListener.dispose();
            }
            Logger.configListener = null;
        }
    }

    private static ensureConfigListener(): void {
        if (Logger.disposed || Logger.configListener) {
            return;
        }
        if (vscode?.workspace && typeof vscode.workspace.onDidChangeConfiguration === "function") {
            const listener = vscode.workspace.onDidChangeConfiguration((event) => {
                if (event.affectsConfiguration("kconfig.logging.enabled")) {
                    Logger.cachedEnabled = null;
                }
            });
            Logger.configListener = listener ?? null;
        }
    }

    public static isEnabled(): boolean {
        if (Logger.cachedEnabled !== null) {
            return Logger.cachedEnabled;
        }

        if (!vscode?.workspace || typeof vscode.workspace.getConfiguration !== "function") {
            Logger.cachedEnabled = false;
            return false;
        }

        Logger.ensureConfigListener();
        const enabled = vscode.workspace.getConfiguration("kconfig").get<boolean>("logging.enabled", false) === true;
        Logger.cachedEnabled = enabled;
        return enabled;
    }

    public static isWarnEnabled(): boolean {
        return Logger.isEnabled();
    }

    public static isInfoEnabled(): boolean {
        return Logger.isEnabled();
    }

    public static isDebugEnabled(): boolean {
        return Logger.isEnabled();
    }

    public static info(message: string | (() => string)): void {
        if (!Logger.isEnabled()) {
            return;
        }

        const timestamp = new Date().toISOString();
        const resolvedMessage = Logger.resolveMessage(message);
        const logMessage = `[${timestamp}] [INFO] ${resolvedMessage}`;
        const channel = Logger.getOutputChannel();
        if (channel) {
            channel.appendLine(logMessage);
        }
    }

    public static warn(message: string | (() => string)): void {
        if (!Logger.isEnabled()) {
            return;
        }

        const timestamp = new Date().toISOString();
        const resolvedMessage = Logger.resolveMessage(message);
        const logMessage = `[${timestamp}] [WARN] ${resolvedMessage}`;
        const channel = Logger.getOutputChannel();
        if (channel) {
            channel.appendLine(logMessage);
        }
    }

    public static error(message: string, error?: Error, context?: string): void {

        const timestamp = new Date().toISOString();
        let errorMessage = `[${timestamp}] [ERROR] ${message}`;

        if (context) {
            errorMessage += ` (Context: ${context})`;
        }

        const channel = Logger.getOutputChannel();
        if (channel) {
            channel.appendLine(errorMessage);
        }

        if (error) {
            const stackTrace = `[${timestamp}] [ERROR] Stack trace: ${error.stack || error.message}`;
            if (channel) {
                channel.appendLine(stackTrace);
            }
        }
    }

    public static debug(message: string | (() => string)): void {
        if (!Logger.isEnabled()) {
            return;
        }

        const timestamp = new Date().toISOString();
        const resolvedMessage = Logger.resolveMessage(message);
        const logMessage = `[${timestamp}] [DEBUG] ${resolvedMessage}`;
        const channel = Logger.getOutputChannel();
        if (channel) {
            channel.appendLine(logMessage);
        }
    }

    public static show(): void {
        const channel = Logger.getOutputChannel();
        if (channel) {
            channel.show();
        }
    }

    public static dispose(): void {
        if (Logger.outputChannel) {
            Logger.outputChannel.dispose();
            Logger.outputChannel = null;
        }
        Logger.disposeConfigListener();
        Logger.cachedEnabled = null;

        Logger.disposed = true;
    }

    public static reset(): void {
        Logger.disposeConfigListener();
        Logger.cachedEnabled = null;
        Logger.disposed = false;
    }
}
