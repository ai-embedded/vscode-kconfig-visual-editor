import * as fs from "fs";
import * as path from "path";

export function resolveBuildDir(workspaceOrProjectDir: string, buildDirName: string): string {
    return path.isAbsolute(buildDirName)
        ? path.normalize(buildDirName)
        : path.resolve(workspaceOrProjectDir, buildDirName);
}

export function isRegularFile(target: string): boolean {
    try {
        return fs.statSync(target).isFile();
    } catch {
        return false;
    }
}

export function isDirectory(target: string): boolean {
    try {
        return fs.statSync(target).isDirectory();
    } catch {
        return false;
    }
}

export function readTextFile(target: string): string | undefined {
    try {
        return fs.readFileSync(target, "utf8");
    } catch {
        return undefined;
    }
}

export function statSignature(target: string): string {
    try {
        const stat = fs.statSync(target);
        return `${stat.mtimeMs}:${stat.size}`;
    } catch {
        return "<missing>";
    }
}

export function dedupePaths(paths: string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const entry of paths) {
        if (!seen.has(entry)) {
            seen.add(entry);
            result.push(entry);
        }
    }
    return result;
}
