import * as vscode from "vscode";

export function getConfiguredEspIdfPaths(scope?: vscode.Uri): string[] {
    const kconfigConf = vscode.workspace.getConfiguration?.("kconfig", scope);
    const idfConf = vscode.workspace.getConfiguration?.("idf", scope);

    const explicitIdfPath =
        typeof kconfigConf?.get === "function"
            ? kconfigConf.get<string>("espIdf.idfPath", "")
            : "";
    const customExtraVars =
        typeof idfConf?.get === "function"
            ? idfConf.get<Record<string, unknown>>("customExtraVars")
            : undefined;
    const customExtraIdfPath =
        typeof customExtraVars?.IDF_PATH === "string" ? customExtraVars.IDF_PATH : undefined;
    const legacyIdfPath =
        typeof idfConf?.get === "function" ? idfConf.get<string>("espIdfPath") : undefined;

    return [explicitIdfPath, customExtraIdfPath, legacyIdfPath].filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0
    );
}

export function getConfiguredZephyrBasePaths(scope?: vscode.Uri): string[] {
    const kconfigConf = vscode.workspace.getConfiguration?.("kconfig", scope);
    const explicitZephyrBase =
        typeof kconfigConf?.get === "function"
            ? kconfigConf.get<string>("zephyr.zephyrBase", "")
            : "";
    return [explicitZephyrBase].filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0
    );
}
