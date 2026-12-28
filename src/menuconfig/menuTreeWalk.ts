import { Menu } from "./Menu";

export type MenuVisitResult = void | boolean;

export function walkMenus(roots: Menu[], visit: (menu: Menu) => MenuVisitResult): void {
    const stack: Menu[] = [];
    for (let i = roots.length - 1; i >= 0; i--) {
        stack.push(roots[i]);
    }
    while (stack.length > 0) {
        const menu = stack.pop();
        if (!menu) {
            continue;
        }
        if (visit(menu) === false) {
            continue;
        }
        const children = menu.children;
        if (children && children.length > 0) {
            for (let i = children.length - 1; i >= 0; i--) {
                stack.push(children[i]);
            }
        }
    }
}
