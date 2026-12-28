
export type ActionCapability =

    | "scrollContainer"

    | "progressSignal";

export type ProgressSignal =
    | { kind: "spacerHeight" }
    | { kind: "rowCount" }
    | { kind: "none" };

export interface ObservedCapabilities {

    container: HTMLElement | null;

    progressSignal: ProgressSignal;

    read: () => number;

    containerSelector: string | null;

    themeLabel: "default" | "modern" | "unknown";
}

const CONTAINER_CANDIDATES: ReadonlyArray<{
    selector: string;

    themeLabel: ObservedCapabilities["themeLabel"];
}> = [
    { selector: "#scrollable", themeLabel: "default" },
    { selector: ".table-body", themeLabel: "modern" },

    { selector: ".config-list", themeLabel: "default" },
];

export function detectProgressSignal(root: ParentNode): ProgressSignal {
    return observeProgress(root).signal;
}

export function observeProgress(root: ParentNode): { signal: ProgressSignal; read: () => number } {
    const spacer = root.querySelector(".virtual-spacer") as HTMLElement | null;
    if (spacer) {
        const height = Number.parseFloat(spacer.style.height || "0") || 0;
        if (height > 0) {

            return {
                signal: { kind: "spacerHeight" },
                read: () => {
                    if (!spacer.isConnected) {
                        return 0;
                    }
                    return Number.parseFloat(spacer.style.height || "0") || 0;
                },
            };
        }
    }

    const rowsNow = Array.from(root.querySelectorAll(".table-row, .virtual-config-row"));
    if (rowsNow.length > 0) {
        return {
            signal: { kind: "rowCount" },

            read: () => rowsNow.filter(row => row.isConnected).length,
        };
    }
    return { signal: { kind: "none" }, read: () => 0 };
}

export function observeCapabilities(root: ParentNode): ObservedCapabilities {
    for (const candidate of CONTAINER_CANDIDATES) {
        const el = root.querySelector(candidate.selector) as HTMLElement | null;
        if (!el) {
            continue;
        }
        const progress = observeProgress(root);
        return {
            container: el,
            progressSignal: progress.signal,
            read: progress.read,
            containerSelector: candidate.selector,
            themeLabel: candidate.themeLabel,
        };
    }
    return {
        container: null,
        progressSignal: { kind: "none" },
        read: () => 0,
        containerSelector: null,
        themeLabel: "unknown",
    };
}

export function requireCapabilities(
    observed: ObservedCapabilities,
    needed: readonly ActionCapability[],
): void {
    const missing: string[] = [];
    for (const capability of needed) {
        if (capability === "scrollContainer" && !observed.container) {
            missing.push("scrollContainer（找不到已知的滚动容器：#scrollable / .table-body / .config-list）");
        }
        if (capability === "progressSignal" && observed.progressSignal.kind === "none") {
            missing.push("progressSignal（观测不到渲染进度：既无 .virtual-spacer 也无可计数的行容器）");
        }
    }
    if (missing.length > 0) {
        throw new Error(
            `动作的前置能力观测不到：${missing.join("；")}。`
                + `当前容器=${observed.containerSelector ?? "none"} theme=${observed.themeLabel}。`
                + "这是「执行环境不具备该能力」，不是「主题没登记」——"
                + "若这是新主题，请在 capabilityProbe 的 CONTAINER_CANDIDATES 里登记它的**容器**；"
                + "进度信号不用登记——它由 detectProgressSignal 从 DOM 实际内容推断"
                + "（有 .virtual-spacer 且高度非零 ⇒ spacerHeight；否则有行容器 ⇒ rowCount）。",
        );
    }
}

export function observePageCapabilities(): ObservedCapabilities {
    return observeCapabilities(document);
}

export function describeCapabilities(observed: ObservedCapabilities): string {
    return `theme=${observed.themeLabel} container=${observed.containerSelector ?? "none"} progress=${observed.progressSignal.kind}`;
}

export function readProgress(progress: ProgressSignal, root: ParentNode): number {
    if (progress.kind === "spacerHeight") {
        const spacer = root.querySelector(".virtual-spacer") as HTMLElement | null;
        return spacer ? Number.parseFloat(spacer.style.height || "0") || 0 : 0;
    }
    if (progress.kind === "rowCount") {

        return root.querySelectorAll(".table-row, .virtual-config-row").length;
    }
    return 0;
}
