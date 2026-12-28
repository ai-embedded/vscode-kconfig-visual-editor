import * as os from "os";
import * as path from "path";

export const DEFAULT_PKGS_DIR_SETTING = "~/.env/packages";

export type RtThreadPkgsDirSource =
    | "configuration"
    | "environment"
    | "rt-thread"
    | "default"
    | "fallback"
    | "none";

export function formatPkgsDirForConfig(
    resolvedPath: string,
    _source: RtThreadPkgsDirSource,
    homeDir: string = os.homedir()
): string {
    if (!resolvedPath) {
        return resolvedPath;
    }

    if (!isDefaultPkgsDirValue(resolvedPath, homeDir)) {
        return resolvedPath;
    }

    return DEFAULT_PKGS_DIR_SETTING;
}

export function isDefaultPkgsDirValue(value: string, homeDir: string = os.homedir()): boolean {
    if (!value) {
        return false;
    }

    const expanded = value.replace(/^~(?=$|[\\/])/, homeDir);
    const normalizedValue = path.normalize(expanded);
    const normalizedDefault = path.normalize(path.join(homeDir, ".env", "packages"));

    return normalizedValue === normalizedDefault;
}
