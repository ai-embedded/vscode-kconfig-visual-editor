
export function getQuotedKconfigStringBody(value: unknown): string | undefined {
    if (typeof value !== "string") {
        return undefined;
    }

    const trimmed = value.trim();
    if (trimmed.length < 2) {
        return undefined;
    }

    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first !== '"' && first !== "'") || last !== first) {
        return undefined;
    }

    return trimmed.slice(1, -1);
}

export function quotedBoolDefaultValue(value: string): boolean {
    return value === "y" || value === "m";
}

export function quotedTristateDefaultValue(value: string): "y" | "m" | "n" {
    return value === "y" || value === "m" || value === "n"
        ? value
        : "n";
}

export function isKconfigExpression(value: unknown): boolean {
    if (typeof value !== "string") {
        return false;
    }

    const trimmed = value.trim();
    if (trimmed.length === 0) {
        return false;
    }

    return !KCONFIG_TRISTATE_CONSTANTS.has(trimmed);
}

const KCONFIG_TRISTATE_CONSTANTS = new Set(["y", "m", "n"]);
