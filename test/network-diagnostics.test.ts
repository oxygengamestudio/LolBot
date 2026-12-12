import assert from 'node:assert/strict';
import test from 'node:test';
import { NetworkDiagnostics } from '../src/utils/networkDiagnostics.js';

function captureLogs() {
    const events: Array<{ level: string; message: string; data: any }> = [];
    return {
        events,
        log: {
            info: (message: string, data?: unknown) => events.push({ level: 'info', message, data }),
            warn: (message: string, data?: unknown) => events.push({ level: 'warn', message, data }),
        },
    };
}

test('network diagnostics use only the fixed public Discord targets without authentication', async () => {
    const captured = captureLogs();
    const hosts: string[] = [];
    const requests: Array<{ input: unknown; init?: RequestInit }> = [];
    const diagnostics = new NetworkDiagnostics({
        lookup: async hostname => {
            hosts.push(hostname);
            return [{ address: '192.0.2.1', family: 4 }, { address: '2001:db8::1', family: 6 }];
        },
        fetch: async (input, init) => {
            requests.push({ input, init });
            return new Response('{"url":"wss://gateway.discord.gg"}', { status: 200 });
        },
        log: captured.log,
    });

    assert.equal(await diagnostics.run(), 'completed');
    assert.deepEqual(hosts.sort(), ['discord.com', 'gateway.discord.gg']);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].input, 'https://discord.com/api/v10/gateway');
    assert.equal(requests[0].init?.credentials, 'omit');
    assert.equal(requests[0].init?.redirect, 'error');
    assert.equal(new Headers(requests[0].init?.headers).has('authorization'), false);
    assert.equal(new Headers(requests[0].init?.headers).has('cookie'), false);
    const summary = captured.events.find(event => event.message === 'network_diagnostic_finished');
    assert.equal(summary?.data.successfulChecks, 3);
    assert.ok(captured.events.filter(event => event.message === 'network_diagnostic_dns')
        .every(event => event.data.durationMs >= 0 && event.data.addressCount === 2));
});

test('DNS and HTTPS failures retain error codes without retries or response payload logs', async () => {
    const captured = captureLogs();
    let requests = 0;
    const diagnostics = new NetworkDiagnostics({
        lookup: async () => { throw Object.assign(new Error('temporary DNS failure'), { code: 'EAI_AGAIN' }); },
        fetch: async () => {
            requests += 1;
            throw new Error('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
        },
        log: captured.log,
    });

    assert.equal(await diagnostics.run(), 'completed');
    assert.equal(requests, 1);
    assert.equal(captured.events.filter(event => event.data?.code === 'EAI_AGAIN').length, 2);
    assert.equal(captured.events.find(event => event.message === 'network_diagnostic_https')?.data.code, 'ECONNRESET');
    assert.equal(captured.events.find(event => event.message === 'network_diagnostic_finished')?.data.successfulChecks, 0);
});

test('stuck DNS and HTTPS checks finish within their deadline and abort the HTTP request', async () => {
    const captured = captureLogs();
    let signal: AbortSignal | null | undefined;
    const diagnostics = new NetworkDiagnostics({
        lookup: () => new Promise(() => undefined),
        fetch: async (_input, init) => {
            signal = init?.signal;
            return new Promise(() => undefined);
        },
        timeoutMs: 15,
        log: captured.log,
    });

    const startedAt = performance.now();
    assert.equal(await diagnostics.run(), 'completed');
    assert.ok(performance.now() - startedAt < 1_000, 'all three checks are bounded independently');
    assert.equal(signal?.aborted, true);
    assert.equal(captured.events.filter(event => event.data?.code === 'ETIMEDOUT').length, 3);
});

test('network diagnostics allow one active run and require 30 seconds between starts', async () => {
    const captured = captureLogs();
    let now = 0;
    let requestCount = 0;
    let release!: (response: Response) => void;
    const diagnostics = new NetworkDiagnostics({
        lookup: async () => [{ address: '192.0.2.1', family: 4 }],
        fetch: async () => {
            requestCount += 1;
            if (requestCount === 1) return new Promise<Response>(resolve => { release = resolve; });
            return new Response('{}');
        },
        now: () => now,
        log: captured.log,
    });

    const first = diagnostics.run();
    assert.equal(await diagnostics.run(), 'in_flight');
    await new Promise(resolve => setImmediate(resolve));
    release(new Response('{}'));
    assert.equal(await first, 'completed');
    now = 29_999;
    assert.equal(await diagnostics.run(), 'cooldown');
    assert.equal(requestCount, 1);
    now = 30_000;
    assert.equal(await diagnostics.run(), 'completed');
    assert.equal(requestCount, 2);
});

test('console diagnostics reject arbitrary URLs and leave other commands untouched', async () => {
    const captured = captureLogs();
    let lookups = 0;
    const diagnostics = new NetworkDiagnostics({
        lookup: async () => { lookups += 1; return []; },
        fetch: async () => new Response('{}', { status: 503 }),
        log: captured.log,
    });
    assert.equal(diagnostics.handleControlCommand('lolbot:diagnose-network https://other.example'), false);
    assert.equal(diagnostics.handleControlCommand('lolbot:ready challenge'), false);
    assert.equal(lookups, 0);
    assert.equal(diagnostics.handleControlCommand('lolbot:diagnose-network'), true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(lookups, 2);
    const https = captured.events.find(event => event.message === 'network_diagnostic_https');
    assert.equal(https?.level, 'warn');
    assert.equal(https?.data.status, 503);
});
