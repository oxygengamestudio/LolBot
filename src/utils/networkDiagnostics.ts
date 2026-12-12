import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { logger } from './Logger.js';
import { getDiscordLoginErrorCode } from './discordLogin.js';

const DNS_TARGETS = ['discord.com', 'gateway.discord.gg'] as const;
const GATEWAY_URL = 'https://discord.com/api/v10/gateway';
const COOLDOWN_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 5_000;

type DiagnosticLogger = {
    info: (message: string, data?: unknown) => void;
    warn: (message: string, data?: unknown) => void;
};
type NetworkDiagnosticOptions = {
    lookup?: (hostname: string) => Promise<LookupAddress[]>;
    fetch?: typeof fetch;
    now?: () => number;
    timeoutMs?: number;
    log?: DiagnosticLogger;
};
type DiagnosticRunResult = 'completed' | 'in_flight' | 'cooldown';

export class NetworkDiagnostics {
    private readonly resolveHost: (hostname: string) => Promise<LookupAddress[]>;
    private readonly request: typeof fetch;
    private readonly now: () => number;
    private readonly timeoutMs: number;
    private readonly log: DiagnosticLogger;
    private inFlight: Promise<void> | null = null;
    private lastStartedAt = Number.NEGATIVE_INFINITY;

    constructor(options: NetworkDiagnosticOptions = {}) {
        this.resolveHost = options.lookup ?? (hostname => lookup(hostname, { all: true }));
        this.request = options.fetch ?? globalThis.fetch;
        this.now = options.now ?? (() => performance.now());
        this.timeoutMs = Math.max(1, Math.min(DEFAULT_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
        this.log = options.log ?? logger.createModuleLogger('NetworkDiagnostics');
    }

    handleControlCommand(line: string): boolean {
        if (line !== 'lolbot:diagnose-network') return false;
        void this.run().catch(error => this.log.warn('network_diagnostic_failed', this.errorDetails(error)));
        return true;
    }

    async run(): Promise<DiagnosticRunResult> {
        if (this.inFlight) {
            this.log.info('network_diagnostic_skipped', { reason: 'in_flight' });
            return 'in_flight';
        }
        const remainingMs = COOLDOWN_MS - (this.now() - this.lastStartedAt);
        if (remainingMs > 0) {
            this.log.info('network_diagnostic_skipped', { reason: 'cooldown', remainingMs: Math.ceil(remainingMs) });
            return 'cooldown';
        }
        this.lastStartedAt = this.now();
        const work = this.runChecks();
        this.inFlight = work;
        try {
            await work;
            return 'completed';
        } finally {
            if (this.inFlight === work) this.inFlight = null;
        }
    }

    private async runChecks(): Promise<void> {
        const startedAt = this.now();
        this.log.info('network_diagnostic_started', { timeoutMs: this.timeoutMs, cooldownMs: COOLDOWN_MS });
        const results = await Promise.all([
            ...DNS_TARGETS.map(hostname => this.checkDns(hostname)),
            this.checkGatewayHttps(),
        ]);
        this.log.info('network_diagnostic_finished', {
            durationMs: this.elapsed(startedAt), successfulChecks: results.filter(Boolean).length, totalChecks: results.length,
        });
    }

    private async checkDns(hostname: typeof DNS_TARGETS[number]): Promise<boolean> {
        const startedAt = this.now();
        try {
            const addresses = await this.withTimeout(Promise.resolve().then(() => this.resolveHost(hostname)));
            this.log.info('network_diagnostic_dns', {
                hostname, durationMs: this.elapsed(startedAt), ok: true,
                addressCount: addresses.length, families: [...new Set(addresses.map(address => address.family))],
            });
            return true;
        } catch (error) {
            this.log.warn('network_diagnostic_dns', {
                hostname, durationMs: this.elapsed(startedAt), ok: false, ...this.errorDetails(error),
            });
            return false;
        }
    }

    private async checkGatewayHttps(): Promise<boolean> {
        const startedAt = this.now();
        const controller = new AbortController();
        try {
            const request = Promise.resolve().then(() => this.request(GATEWAY_URL, {
                method: 'GET', headers: { Accept: 'application/json' },
                credentials: 'omit', redirect: 'error', signal: controller.signal,
            }));
            const response = await this.withTimeout(request, () => controller.abort());
            // Only status and timing are needed; do not log response bodies or credentials.
            if (response.body) void response.body.cancel().catch(() => undefined);
            const details = {
                hostname: 'discord.com', path: '/api/v10/gateway', durationMs: this.elapsed(startedAt),
                status: response.status, ok: response.ok,
            };
            if (response.ok) this.log.info('network_diagnostic_https', details);
            else this.log.warn('network_diagnostic_https', details);
            return response.ok;
        } catch (error) {
            this.log.warn('network_diagnostic_https', {
                hostname: 'discord.com', path: '/api/v10/gateway', durationMs: this.elapsed(startedAt),
                ok: false, ...this.errorDetails(error),
            });
            return false;
        }
    }

    private withTimeout<T>(work: Promise<T>, onTimeout?: () => void): Promise<T> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(Object.assign(new Error(`Diagnostic deadline exceeded (${this.timeoutMs}ms)`), { code: 'ETIMEDOUT' }));
                onTimeout?.();
            }, this.timeoutMs);
            work.then(resolve, reject).finally(() => clearTimeout(timer));
        });
    }

    private elapsed(startedAt: number): number {
        return Math.max(0, Math.round(this.now() - startedAt));
    }

    private errorDetails(error: unknown): { code: string; message: string } {
        return {
            code: getDiscordLoginErrorCode(error) ?? 'UNKNOWN',
            message: error instanceof Error ? error.message : String(error),
        };
    }
}

export const networkDiagnostics = new NetworkDiagnostics();
