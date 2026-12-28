import type { Menu } from "./Menu";

type Defaults = NonNullable<Menu["defaults"]>;

const shared = new WeakSet<Defaults>();

export function sealMergedDefaults(rules: Defaults): Defaults | undefined {

    if (rules.some(rule => typeof rule.value === "object" || typeof rule.value === "function")) {
        return;
    }
    for (const rule of rules) {
        Object.freeze(rule);
    }
    Object.freeze(rules);
    shared.add(rules);
    return rules;
}

export function isSharedDefaults(value: unknown): value is Defaults {
    return shared.has(value as Defaults);
}
