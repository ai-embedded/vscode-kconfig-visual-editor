
import { menuType, type Menu } from "../../../menuconfig/Menu";

export const DUPLICATE_SYMBOL_KEY = "__duplicate__";

const EXCLUDED_TYPES: ReadonlySet<string> = new Set([
    menuType.menu,
    menuType.comment,
    menuType.choice,
]);

function stringifyValue(value: unknown): string {
    if (value === true) return "y";
    if (value === false) return "n";
    if (value === null || value === undefined) return "";
    return String(value);
}

export function walkMenus(items: readonly Menu[], visit: (menu: Menu) => boolean): void {
    const walk = (list: readonly Menu[]): boolean => {
        for (const menu of list ?? []) {
            if (visit(menu) === false) return false;
            if (walk(menu.children ?? []) === false) return false;
        }
        return true;
    };
    walk(items ?? []);
}

export function collectSymbolValues(items: readonly Menu[]): Record<string, string> {
    const symbols: Record<string, string> = Object.create(null) as Record<string, string>;
    const duplicates: string[] = [];

    walkMenus(items, (menu) => {
        if (menu.name && !EXCLUDED_TYPES.has(menu.type)) {
            if (Object.prototype.hasOwnProperty.call(symbols, menu.name)) {

                duplicates.push(menu.name);
            } else {
                symbols[menu.name] = stringifyValue(menu.value);
            }
        }
        return true;
    });
    if (duplicates.length > 0) {
        symbols[DUPLICATE_SYMBOL_KEY] = JSON.stringify(duplicates);
    }
    return symbols;
}

export function collectSymbolReadonly(items: readonly Menu[]): Record<string, boolean> {
    const readonly: Record<string, boolean> = Object.create(null) as Record<string, boolean>;
    walkMenus(items, (menu) => {
        if (menu.name && !EXCLUDED_TYPES.has(menu.type)) {
            if (!Object.prototype.hasOwnProperty.call(readonly, menu.name)) {
                readonly[menu.name] = menu.isReadonly === true;
            }
        }
        return true;
    });
    return readonly;
}
