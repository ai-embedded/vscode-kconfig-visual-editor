
import type { SdkEnvironment } from "../sdk/types";

export interface AutoOpenContext {

    filePath: string;

    sdk?: SdkEnvironment;

    enabled: boolean;

    fileExists: (path: string) => boolean;

    projectRoot?: string;
}

export function isProjectRootKconfig(context: AutoOpenContext): boolean {
    if (!context.enabled) {
        return false;
    }

    const filePath = normalizePath(context.filePath);

    const root = context.sdk?.mainKconfigFile;
    if (root && filePath === normalizePath(root)) {
        return true;
    }

    if (context.sdk?.kind === "esp-idf" && context.projectRoot) {
        const candidate = normalizePath(
            joinPath(normalizePath(context.projectRoot), "main", "Kconfig.projbuild")
        );
        if (filePath === candidate && context.fileExists(candidate)) {
            return true;
        }
    }

    return false;
}

function joinPath(base: string, ...segments: string[]): string {
    return [base, ...segments].join("/");
}

export function shouldAutoOpen(context: AutoOpenContext): boolean {
    return isProjectRootKconfig(context);
}

export function isKconfigDocument(filePath: string | undefined): boolean {
    if (!filePath) {
        return false;
    }
    const name = filePath.replace(/\\/g, "/").split("/").pop() ?? "";

    if (/(^|\.)kconfig$/i.test(name) || name.toLowerCase().startsWith("kconfig")) {
        return true;
    }
    return /^config\.in$/i.test(name);
}

function normalizePath(p: string): string {
    return p.replace(/\\/g, "/").replace(/\/+$/, "");
}
