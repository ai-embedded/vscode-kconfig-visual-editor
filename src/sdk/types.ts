
export type SdkKind = "esp-idf" | "zephyr" | "generic";

export interface SdkEnvironment {
    kind: SdkKind;

    projectRoot?: string;

    vars: Record<string, string>;

    mainKconfigFile: string;

    configFile: string;

    trackedFiles: string[];

    diagnostics: string[];
}

export type SdkResolveResult =
    | { ok: true; env: SdkEnvironment }
    | { ok: false; kind: SdkKind; reason: string; remedy?: string };
