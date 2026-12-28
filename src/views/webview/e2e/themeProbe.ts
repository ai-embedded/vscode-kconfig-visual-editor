
export type DetectedTheme = "default" | "modern" | "unknown";

export interface ScrollContainerProbe {

    container: HTMLElement | null;

    virtualized: boolean;

    selector: string;
}

export function detectThemeFrom(root: ParentNode): ScrollContainerProbe {
    const pick = (selector: string): HTMLElement | null =>
        (root.querySelector(selector) as HTMLElement | null);

    const scrollable = pick("#scrollable");
    if (scrollable) {
        return { container: scrollable, virtualized: true, selector: "#scrollable" };
    }

    const tableBody = pick(".table-body");
    if (tableBody) {
        return { container: tableBody, virtualized: false, selector: ".table-body" };
    }

    const legacyList = pick(".config-list");
    if (legacyList) {
        return { container: legacyList, virtualized: true, selector: ".config-list" };
    }

    const doc = (root as Document).scrollingElement
        ?? (root as Node).ownerDocument?.scrollingElement
        ?? null;
    return {
        container: (doc as HTMLElement | null) ?? null,
        virtualized: false,
        selector: doc ? "document.scrollingElement" : "none",
    };
}

export function themeOf(probe: ScrollContainerProbe): DetectedTheme {
    switch (probe.selector) {
        case "#scrollable":
        case ".config-list":
            return "default";
        case ".table-body":
            return "modern";
        default:
            return "unknown";
    }
}

export function probeScrollContainer(): ScrollContainerProbe {
    return detectThemeFrom(document);
}

export function describeProbe(probe: ScrollContainerProbe): string {
    return `theme=${themeOf(probe)} selector=${probe.selector} virtualized=${String(probe.virtualized)}`;
}
