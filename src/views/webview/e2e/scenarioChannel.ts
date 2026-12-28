
const REQUEST_TIMEOUT_FLOOR_MS = 30_000;

const PER_ACTION_BUDGET_MS = 20_000;

function createNonce(): string {
    const bytes = new Uint8Array(32);

    (globalThis as { crypto?: Crypto }).crypto?.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export const E2E_COMMAND_ID = 'kconfig.__runE2E';

interface WebviewLike {
    postMessage(message: unknown): Thenable<boolean>;
}

interface PendingRequest {
    nonce: string;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

export class ScenarioChannel {
    private readonly pending = new Map<string, PendingRequest>();

    private seq = 0;

    public constructor(private readonly webview: WebviewLike) { /* intentionally empty */ }

    public async request(actions: readonly unknown[]): Promise<unknown> {
        const nonce = createNonce();
        const requestId = `kconfig-e2e-${++this.seq}`;
        const timeoutMs = Math.max(
            REQUEST_TIMEOUT_FLOOR_MS,
            actions.length * PER_ACTION_BUDGET_MS,
        );

        const result = new Promise<unknown>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(nonce);
                reject(new Error(`scenario request ${requestId} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            this.pending.set(nonce, { nonce, resolve, reject, timer });
        });

        const posted = await this.webview.postMessage({
            type: 'kconfigE2ERequest',
            requestId,
            nonce,
            actions,
        });
        if (!posted) {
            const entry = this.pending.get(nonce);
            if (entry) {
                clearTimeout(entry.timer);
                this.pending.delete(nonce);
            }
            throw new Error('postMessage failed (the webview is gone or its listener is not registered yet)');
        }

        return result;
    }

    public complete(message: unknown): boolean {
        if (!message || typeof message !== 'object') {
            return false;
        }
        const record = message as { type?: unknown; nonce?: unknown };
        if (record.type !== 'kconfigE2EResult' || typeof record.nonce !== 'string') {
            return false;
        }
        const entry = this.pending.get(record.nonce);
        if (!entry) {
            return false;
        }
        clearTimeout(entry.timer);
        this.pending.delete(record.nonce);
        entry.resolve(message);
        return true;
    }

    public abort(reason: string): void {
        for (const entry of this.pending.values()) {
            clearTimeout(entry.timer);
            entry.reject(new Error(`scenario channel aborted: ${reason}`));
        }
        this.pending.clear();
    }
}
