import { randomUUID } from 'node:crypto';

export type RemoteControlAction = 'pause' | 'resume' | 'skip' | 'stop' | 'leave' | 'clear' | 'play' | 'seek' | 'volume';

export interface RemoteControlCommand {
    id: string;
    instanceId: string;
    guildId: string;
    actorDiscordId: string;
    createdAt: number;
    expiresAt: number;
    action: RemoteControlAction;
    args: { query?: string; voiceChannelId?: string; textChannelId?: string; seconds?: number; volume?: number };
    expectedTrackId?: string | null;
}

export interface RemoteControlResult {
    id: string;
    status: 'succeeded' | 'rejected' | 'expired' | 'failed';
    code: string;
    completedAt: number;
}

export interface RemoteControlOptions {
    url?: string;
    token?: string;
    siteToken?: string;
    botId: string;
    /** Return only public catalogue metadata and state, never tokens or signed stream URLs. */
    getSnapshot: () => unknown | Promise<unknown>;
    /** Re-fetch guild membership/permissions and check voice policy before EVERY execution. */
    authorize: (command: RemoteControlCommand) => boolean | Promise<boolean>;
    execute: (command: RemoteControlCommand, signal: AbortSignal) => { ok: boolean; code?: string } | Promise<{ ok: boolean; code?: string }>;
    /** Receives a fixed diagnostic code; errors, URLs, and response bodies are never forwarded. */
    onError?: (code: string) => void;
    fetch?: typeof globalThis.fetch;
    now?: () => number;
    instanceId?: string;
    pollIntervalMs?: number;
    requestTimeoutMs?: number;
    maxResponseBytes?: number;
    maxSnapshotBytes?: number;
    setTimeout?: typeof globalThis.setTimeout;
    clearTimeout?: typeof globalThis.clearTimeout;
}

export function remoteControlConfigFromEnv(env: NodeJS.ProcessEnv = process.env): Pick<RemoteControlOptions, 'url' | 'token' | 'siteToken'> {
    return {
        url: env.REMOTE_CONTROL_URL,
        token: env.REMOTE_CONTROL_TOKEN,
        siteToken: env.REMOTE_CONTROL_SITE_TOKEN,
    };
}

const MAX_COMMANDS = 16;
const MAX_RECEIPTS = 1_024;
const MAX_COMMAND_TTL = 60_000;
const CLOCK_SKEW = 5_000;
const STOP_TIMEOUT_MS = 2_000;
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DISCORD_ID = /^\d{17,20}$/;
const ACTIONS = new Set<RemoteControlAction>(['pause', 'resume', 'skip', 'stop', 'leave', 'clear', 'play', 'seek', 'volume']);
const RESULT_CODES = new Set([
    'ok', 'forbidden', 'no_queue', 'no_track', 'not_playing', 'not_in_voice', 'different_voice',
    'stale_track', 'invalid_argument', 'unknown_guild', 'identity_unavailable', 'unavailable',
    'execution_failed', 'busy', 'not_found', 'remote_control_disabled',
]);

class BridgeError extends Error {
    constructor(readonly code: string) { super(code); }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
    return Number.isInteger(value) && value! >= minimum && value! <= maximum ? value! : fallback;
}

function normalizeOrigin(raw: string): string | null {
    try {
        const url = new URL(raw);
        if (url.protocol !== 'https:' || url.username || url.password || raw.includes('?') || raw.includes('#') ||
            (url.pathname !== '/' && url.pathname !== '')) return null;
        return url.origin;
    } catch { return null; }
}

function validateCommand(value: unknown): RemoteControlCommand | null {
    if (!isRecord(value) || typeof value.id !== 'string' || !OPAQUE_ID.test(value.id) ||
        typeof value.instanceId !== 'string' || !OPAQUE_ID.test(value.instanceId) ||
        typeof value.guildId !== 'string' || !DISCORD_ID.test(value.guildId) ||
        typeof value.actorDiscordId !== 'string' || !DISCORD_ID.test(value.actorDiscordId) ||
        !Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.expiresAt) ||
        (value.expiresAt as number) <= (value.createdAt as number) ||
        (value.expiresAt as number) - (value.createdAt as number) > MAX_COMMAND_TTL ||
        typeof value.action !== 'string' || !ACTIONS.has(value.action as RemoteControlAction) ||
        !isRecord(value.args)) return null;
    if (value.expectedTrackId !== undefined && value.expectedTrackId !== null &&
        (typeof value.expectedTrackId !== 'string' || value.expectedTrackId.length > 256 || /[\x00-\x1f]/.test(value.expectedTrackId))) return null;

    const args = value.args;
    const action = value.action as RemoteControlAction;
    const keys = Object.keys(args);
    if (action === 'play') {
        if (keys.some(key => !['query', 'voiceChannelId', 'textChannelId'].includes(key)) ||
            typeof args.query !== 'string' || !args.query.trim() || args.query.length > 2_000 || /[\x00-\x1f]/.test(args.query)) return null;
        for (const key of ['voiceChannelId', 'textChannelId']) {
            if (args[key] !== undefined && (typeof args[key] !== 'string' || !DISCORD_ID.test(args[key] as string))) return null;
        }
    } else if (action === 'seek') {
        if (keys.length !== 1 || typeof args.seconds !== 'number' || !Number.isFinite(args.seconds) || args.seconds < 0 || args.seconds > 604_800) return null;
    } else if (action === 'volume') {
        if (keys.length !== 1 || typeof args.volume !== 'number' || !Number.isFinite(args.volume) || args.volume < 0 || args.volume > 200) return null;
    } else if (keys.length !== 0) return null;

    return {
        id: value.id, instanceId: value.instanceId, guildId: value.guildId, actorDiscordId: value.actorDiscordId,
        createdAt: value.createdAt as number, expiresAt: value.expiresAt as number, action,
        args: { ...args },
        ...(value.expectedTrackId !== undefined ? { expectedTrackId: value.expectedTrackId as string | null } : {}),
    };
}

/**
 * Outbound-only HTTPS bridge. The server must bind commands to the instanceId from
 * the latest poll, retain them until acknowledged/expired, and NEVER reassign a
 * command to a new instanceId. This makes process restarts fail closed rather than
 * replaying a skip/play whose result was lost. Receipts survive network failures
 * in memory; an execution and its receipt cannot be atomically persisted together.
 */
export class RemoteControlService {
    readonly enabled: boolean;
    readonly instanceId: string;
    private readonly origin: string | null;
    private readonly request: typeof globalThis.fetch;
    private readonly now: () => number;
    private readonly schedule: typeof globalThis.setTimeout;
    private readonly cancelTimer: typeof globalThis.clearTimeout;
    private readonly pollIntervalMs: number;
    private readonly requestTimeoutMs: number;
    private readonly maxResponseBytes: number;
    private readonly maxSnapshotBytes: number;
    private readonly receipts = new Map<string, { result: RemoteControlResult; until: number; pending: boolean }>();
    private timer: ReturnType<typeof setTimeout> | null = null;
    private controller: AbortController | null = null;
    private cycle: Promise<void> | null = null;
    private running = false;
    private stopped = false;
    private failures = 0;

    constructor(private readonly options: RemoteControlOptions) {
        this.origin = options.url ? normalizeOrigin(options.url.trim()) : null;
        this.instanceId = options.instanceId ?? randomUUID();
        this.enabled = Boolean(this.origin && options.token?.trim() && OPAQUE_ID.test(options.botId) && OPAQUE_ID.test(this.instanceId));
        this.request = options.fetch ?? globalThis.fetch;
        this.now = options.now ?? Date.now;
        this.schedule = options.setTimeout ?? globalThis.setTimeout;
        this.cancelTimer = options.clearTimeout ?? globalThis.clearTimeout;
        this.pollIntervalMs = boundedInteger(options.pollIntervalMs, 2_000, 250, 60_000);
        this.requestTimeoutMs = boundedInteger(options.requestTimeoutMs, 10_000, 50, 30_000);
        this.maxResponseBytes = boundedInteger(options.maxResponseBytes, 256 * 1024, 128, 1024 * 1024);
        this.maxSnapshotBytes = boundedInteger(options.maxSnapshotBytes, 256 * 1024, 128, 1024 * 1024);
    }

    start(): boolean {
        if (!this.enabled || this.running) return false;
        this.running = true;
        this.stopped = false;
        this.queuePoll(0);
        return true;
    }

    async stop(): Promise<void> {
        this.running = false;
        this.stopped = true;
        if (this.timer) this.cancelTimer(this.timer);
        this.timer = null;
        this.controller?.abort();
        const cycle = this.cycle;
        if (!cycle) return;
        // An already-started adapter operation may not finish promptly. Keep its
        // cycle/receipt alive for deduplication, but never delay queue persistence
        // and the rest of shutdown indefinitely.
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([cycle, new Promise<void>(resolve => {
                deadline = this.schedule(resolve, STOP_TIMEOUT_MS);
            })]);
        } finally {
            if (deadline) this.cancelTimer(deadline);
        }
    }

    /** One bounded cycle; callers may use this for health checks and deterministic tests. */
    pollOnce(): Promise<void> {
        if (!this.enabled || this.stopped) return Promise.resolve();
        if (this.cycle) return this.cycle;
        this.controller = new AbortController();
        const signal = this.controller.signal;
        this.cycle = this.runCycle(signal).then(() => { this.failures = 0; }).catch((error: unknown) => {
            if (this.stopped) return;
            this.failures = Math.min(6, this.failures + 1);
            try { this.options.onError?.(error instanceof BridgeError ? error.code : 'bridge_unavailable'); } catch { /* Observer only. */ }
        }).finally(() => { this.cycle = null; this.controller = null; });
        return this.cycle;
    }

    private queuePoll(delay: number): void {
        if (!this.running) return;
        this.timer = this.schedule(() => {
            this.timer = null;
            void this.pollOnce().then(() => {
                this.queuePoll(Math.min(60_000, this.pollIntervalMs * 2 ** this.failures));
            });
        }, delay);
        this.timer.unref?.();
    }

    private async runCycle(signal: AbortSignal): Promise<void> {
        // Replay an already-completed result before asking for more commands.
        await this.flushResults(signal);
        for (const [id, receipt] of this.receipts) {
            if (!receipt.pending && receipt.until < this.now()) this.receipts.delete(id);
        }
        const snapshot = await this.readWithAbort(() => this.options.getSnapshot(), signal);
        if (signal.aborted) return;
        let snapshotJson: string | undefined;
        try { snapshotJson = JSON.stringify(snapshot); } catch { throw new BridgeError('invalid_snapshot'); }
        if (snapshotJson === undefined || Buffer.byteLength(snapshotJson) > this.maxSnapshotBytes) throw new BridgeError('snapshot_too_large');
        // Reuse the measured representation so a mutable snapshot/toJSON hook cannot
        // enlarge or change the payload between the size check and transmission.
        const response = await this.post('/api/bridge/poll', {
            version: 1, botId: this.options.botId, instanceId: this.instanceId, snapshot: JSON.parse(snapshotJson),
        }, signal);
        if (!isRecord(response) || !Array.isArray(response.commands) || response.commands.length > MAX_COMMANDS) throw new BridgeError('invalid_poll_response');
        for (const value of response.commands) {
            if (signal.aborted) return;
            if (!isRecord(value) || typeof value.id !== 'string' || !OPAQUE_ID.test(value.id)) throw new BridgeError('invalid_command_id');
            const previous = this.receipts.get(value.id);
            if (previous) {
                previous.pending = true;
                await this.flushResults(signal);
                continue;
            }
            if (this.receipts.size >= MAX_RECEIPTS) throw new BridgeError('receipt_capacity_reached');
            const command = validateCommand(value);
            const result = command ? await this.execute(command, signal) : this.result(value.id, 'rejected', 'invalid_command');
            if (!result) return;
            this.receipts.set(value.id, {
                result,
                until: Math.max(this.now(), Math.min(command?.expiresAt ?? this.now() + MAX_COMMAND_TTL, this.now() + MAX_COMMAND_TTL)) + CLOCK_SKEW,
                pending: true,
            });
            await this.flushResults(signal);
        }
    }

    private result(id: string, status: RemoteControlResult['status'], code: string): RemoteControlResult {
        return { id, status, code, completedAt: this.now() };
    }

    private async execute(command: RemoteControlCommand, signal: AbortSignal): Promise<RemoteControlResult | null> {
        if (command.instanceId !== this.instanceId) return this.result(command.id, 'rejected', 'wrong_instance');
        if (command.createdAt > this.now() + CLOCK_SKEW) return this.result(command.id, 'rejected', 'invalid_command');
        if (command.expiresAt <= this.now()) return this.result(command.id, 'expired', 'expired');
        try {
            const allowed = await this.readWithAbort(() => this.options.authorize(command), signal);
            if (signal.aborted) return null;
            if (!allowed) return this.result(command.id, 'rejected', 'forbidden');
            // Authorization may involve a network request. Recheck freshness afterwards.
            if (command.expiresAt <= this.now()) return this.result(command.id, 'expired', 'expired');
            const outcome = await this.options.execute(command, signal);
            const code = outcome.code && RESULT_CODES.has(outcome.code) ? outcome.code : outcome.ok ? 'ok' : 'execution_failed';
            return this.result(command.id, outcome.ok ? 'succeeded' : 'failed', code);
        } catch { return this.result(command.id, 'failed', 'execution_failed'); }
    }

    /** Cancel waiting for a read without allowing its eventual result to execute a command. */
    private readWithAbort<T>(read: () => T | Promise<T>, signal: AbortSignal): Promise<T> {
        if (signal.aborted) return Promise.reject(new BridgeError('bridge_aborted'));
        return new Promise<T>((resolve, reject) => {
            const onAbort = () => {
                signal.removeEventListener('abort', onAbort);
                reject(new BridgeError('bridge_aborted'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            // The promise handlers also consume a rejection arriving after abort.
            Promise.resolve().then(() => {
                if (signal.aborted) throw new BridgeError('bridge_aborted');
                return read();
            }).then(value => {
                signal.removeEventListener('abort', onAbort);
                if (signal.aborted) reject(new BridgeError('bridge_aborted'));
                else resolve(value);
            }, error => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            });
        });
    }

    private async flushResults(signal: AbortSignal): Promise<void> {
        for (const receipt of this.receipts.values()) {
            if (!receipt.pending || signal.aborted) continue;
            const response = await this.post('/api/bridge/result', {
                version: 1, botId: this.options.botId, instanceId: this.instanceId, result: receipt.result,
            }, signal);
            if (!isRecord(response) || response.acknowledged !== true) throw new BridgeError('invalid_result_ack');
            receipt.pending = false;
        }
    }

    private async post(path: string, body: unknown, signal: AbortSignal): Promise<unknown> {
        if (signal.aborted) throw new BridgeError('bridge_aborted');
        const timeout = new AbortController();
        const timer = this.schedule(() => timeout.abort(), this.requestTimeoutMs);
        timer.unref?.();
        const combined = AbortSignal.any([signal, timeout.signal]);
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.options.token!.trim()}`,
        };
        if (this.options.siteToken?.trim()) headers['OAI-Sites-Authorization'] = `Bearer ${this.options.siteToken.trim()}`;
        try {
            const response = await this.request(new URL(path, this.origin!).href, {
                method: 'POST', headers, body: JSON.stringify(body), signal: combined,
                redirect: 'error', cache: 'no-store',
            });
            if (!response.ok) {
                await response.body?.cancel();
                throw new BridgeError(response.status === 401 || response.status === 403 ? 'bridge_auth_failed' : 'bridge_http_error');
            }
            const declaredSize = Number(response.headers.get('content-length'));
            if (Number.isFinite(declaredSize) && declaredSize > this.maxResponseBytes) {
                await response.body?.cancel();
                throw new BridgeError('bridge_response_too_large');
            }
            if (!response.body) throw new BridgeError('invalid_bridge_response');
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    total += value.byteLength;
                    if (total > this.maxResponseBytes) {
                        await reader.cancel();
                        throw new BridgeError('bridge_response_too_large');
                    }
                    chunks.push(value);
                }
            } finally { reader.releaseLock(); }
            try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
            catch { throw new BridgeError('invalid_bridge_response'); }
        } finally { this.cancelTimer(timer); }
    }
}
