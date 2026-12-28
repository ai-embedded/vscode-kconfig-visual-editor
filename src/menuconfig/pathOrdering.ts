
export function comparePathsDeterministically(a: string, b: string): number {
    if (a < b) {
        return -1;
    }
    if (a > b) {
        return 1;
    }
    return 0;
}

export function sortPathsDeterministically(paths: readonly string[]): string[] {
    return [...paths].sort(comparePathsDeterministically);
}
