import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RemoteControlService, remoteControlConfigFromEnv, type RemoteControlCommand, type RemoteControlOptions } from '../src/services/RemoteControlService.js';

const now = 1_800_000_000_000;
const instanceId = 'instance-a';
const guildId = '123456789012345678';
const actorDiscordId = '234567890123456789';
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const command = (changes: Partial<RemoteControlCommand> = {}): RemoteControlCommand => ({
    id: 'command-1', instanceId, guildId, actorDiscordId, createdAt: now - 1_000, expiresAt: now + 30_000,
    action: 'skip', args: {}, ...changes,
});

function setup(overrides: Partial<RemoteControlOptions> = {}) {
    const executed: RemoteControlCommand[] = [];
    const authorized: RemoteControlCommand[] = [];
    const errors: string[] = [];
    const requests: Array<{ url: string; init: RequestInit; body: any }> = [];
    let commands: unknown[] = [command()];
    let ack: () => Response | Promise<Response> = () => json({ acknowledged: true });
    const options: RemoteControlOptions = {
        url: 'https://dashboard.example', token: 'bridge-secret', siteToken: 'site-secret', botId: 'music-bot',
        instanceId, now: () => now,
        getSnapshot: () => ({ guilds: [{ id: guildId, currentTrack: { id: 'track-1', title: 'Song' } }] }),
        authorize: async value => { authorized.push(value); return true; },
        execute: async value => { executed.push(value); return { ok: true }; },
        onError: code => { errors.push(code); },
        fetch: async (url, init) => {
            requests.push({ url: String(url), init: init!, body: JSON.parse(String(init!.body)) });
            return String(url).endsWith('/poll') ? json({ commands }) : ack();
        },
        ...overrides,
    };
    return {
        service: new RemoteControlService(options), executed, authorized, errors, requests,
        setCommands: (value: unknown[]) => { commands = value; },
        setAck: (value: typeof ack) => { ack = value; },
    };
}

test('bridge stays disabled without complete configuration and rejects unsafe base URLs', async () => {
    for (const values of [
        { url: undefined }, { token: undefined }, { token: ' ' },
        { url: 'http://dashboard.example' }, { url: 'https://user:password@dashboard.example' },
        { url: 'https://dashboard.example?token=secret' }, { url: 'https://dashboard.example#fragment' },
        { url: 'https://dashboard.example/path' }, { botId: 'bad bot' },
    ]) {
        const result = setup(values);
        assert.equal(result.service.enabled, false);
        assert.equal(result.service.start(), false);
        await result.service.pollOnce();
        assert.equal(result.requests.length, 0);
    }
    assert.deepEqual(remoteControlConfigFromEnv({ REMOTE_CONTROL_URL: 'https://site.example', REMOTE_CONTROL_TOKEN: 'secret' }), {
        url: 'https://site.example', token: 'secret', siteToken: undefined,
    });
});

test('poll uses only the configured origin, private headers and validated execution', async () => {
    const result = setup();
    await result.service.pollOnce();
    assert.equal(result.executed.length, 1);
    assert.equal(result.authorized.length, 1);
    assert.equal(result.requests.length, 2);
    const poll = result.requests[0];
    assert.equal(poll.url, 'https://dashboard.example/api/bridge/poll');
    assert.equal(poll.init.redirect, 'error');
    assert.equal(poll.init.cache, 'no-store');
    assert.equal(poll.init.method, 'POST');
    assert.deepEqual(poll.init.headers, {
        'Content-Type': 'application/json', Authorization: 'Bearer bridge-secret',
        'OAI-Sites-Authorization': 'Bearer site-secret',
    });
    assert.equal(poll.body.version, 1);
    assert.equal(poll.body.instanceId, instanceId);
    assert.equal(poll.body.botId, 'music-bot');
    assert.deepEqual(result.requests[1].body.result, { id: 'command-1', status: 'succeeded', code: 'ok', completedAt: now });
    assert.deepEqual(result.errors, []);
});

test('fresh authorization denies commands and expiry is rechecked after permission fetch', async () => {
    const denied = setup({ authorize: async () => false });
    await denied.service.pollOnce();
    assert.equal(denied.executed.length, 0);
    assert.equal(denied.requests[1].body.result.code, 'forbidden');

    let clock = now;
    const expired = setup({ now: () => clock, authorize: async () => { clock += 31_000; return true; } });
    await expired.service.pollOnce();
    assert.equal(expired.executed.length, 0);
    assert.equal(expired.requests[1].body.result.status, 'expired');
});

test('malformed, expired, future and previous-process commands never execute', async () => {
    const cases: Array<[unknown, string]> = [
        [command({ instanceId: 'previous-process' }), 'wrong_instance'],
        [command({ expiresAt: now - 1 }), 'expired'],
        [command({ createdAt: now + 6_000, expiresAt: now + 20_000 }), 'invalid_command'],
        [command({ expiresAt: now + 60_000 }), 'invalid_command'],
        [command({ guildId: '../other-guild' }), 'invalid_command'],
        [command({ actorDiscordId: 'untrusted-user' }), 'invalid_command'],
        [command({ action: 'volume', args: { volume: 201 } }), 'invalid_command'],
        [command({ action: 'seek', args: { seconds: -1 } }), 'invalid_command'],
        [command({ action: 'play', args: { query: ' ' } }), 'invalid_command'],
        [command({ action: 'play', args: { query: 'Song', voiceChannelId: 'not-a-snowflake' } }), 'invalid_command'],
        [command({ args: { query: 'unexpected' } }), 'invalid_command'],
        [{ ...command(), action: 'shell', args: { command: 'whoami' } }, 'invalid_command'],
    ];
    for (const [value, code] of cases) {
        const result = setup();
        result.setCommands([value]);
        await result.service.pollOnce();
        assert.equal(result.executed.length, 0, code);
        assert.equal(result.authorized.length, 0, code);
        assert.equal(result.requests[1].body.result.code, code);
    }
});

test('valid action arguments are retained for the adapter', async () => {
    const commands = [
        command({ id: 'play', action: 'play', args: { query: 'Song', voiceChannelId: guildId, textChannelId: actorDiscordId } }),
        command({ id: 'seek', action: 'seek', args: { seconds: 42.5 }, expectedTrackId: 'track-1' }),
        command({ id: 'volume', action: 'volume', args: { volume: 80 } }),
    ];
    const result = setup();
    result.setCommands(commands);
    await result.service.pollOnce();
    assert.deepEqual(result.executed, commands);
});

test('lost result acknowledgement is retried before polling, without repeating execution', async () => {
    const result = setup();
    result.setAck(() => { throw new Error('token=do-not-log'); });
    await result.service.pollOnce();
    assert.equal(result.executed.length, 1);
    assert.deepEqual(result.errors, ['bridge_unavailable']);
    result.setAck(() => json({ acknowledged: true }));
    await result.service.pollOnce();
    assert.equal(result.executed.length, 1);
    assert.equal(result.requests[2].url, 'https://dashboard.example/api/bridge/result');
    assert.equal(result.requests[3].url, 'https://dashboard.example/api/bridge/poll');
    assert.equal(result.requests[4].body.result.id, 'command-1');
    // Even a changed payload with the same command ID returns the original receipt.
    result.setCommands([command({ action: 'play', args: { query: 'different' } })]);
    await result.service.pollOnce();
    assert.equal(result.executed.length, 1);
});

test('non-acknowledged result stays pending and errors do not expose provider text', async () => {
    const result = setup();
    result.setAck(() => json({ acknowledged: false, message: 'secret provider body' }));
    await result.service.pollOnce();
    await result.service.pollOnce();
    assert.equal(result.executed.length, 1);
    assert.deepEqual(result.errors, ['invalid_result_ack', 'invalid_result_ack']);
    assert.equal(result.requests.filter(item => item.url.endsWith('/poll')).length, 1);
});

test('parallel poll calls share one cycle and serialize commands', async () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const order: string[] = [];
    const result = setup({ execute: async value => { order.push(value.id); if (value.id === 'one') await wait; return { ok: true }; } });
    result.setCommands([command({ id: 'one' }), command({ id: 'two' })]);
    const first = result.service.pollOnce();
    const second = result.service.pollOnce();
    assert.equal(first, second);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, ['one']);
    release();
    await first;
    assert.deepEqual(order, ['one', 'two']);
});

test('stop aborts pending transport and does not expose network errors', async () => {
    let abortObserved = false;
    const result = setup({ fetch: async (_url, init) => new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => { abortObserved = true; reject(new Error('private endpoint')); }, { once: true });
    }) });
    const polling = result.service.pollOnce();
    await new Promise(resolve => setImmediate(resolve));
    await result.service.stop();
    await polling;
    assert.equal(abortObserved, true);
    assert.deepEqual(result.errors, []);
});

test('stop while authorization is pending prevents execution', async () => {
    let release!: (allowed: boolean) => void;
    const authorization = new Promise<boolean>(resolve => { release = resolve; });
    const result = setup({ authorize: () => authorization });
    const polling = result.service.pollOnce();
    await new Promise(resolve => setImmediate(resolve));
    const stopping = result.service.stop();
    let stopped = false;
    void stopping.then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve));
    try {
        assert.equal(stopped, true, 'shutdown must not wait for Discord authorization');
    } finally {
        release(true);
        await Promise.all([polling, stopping]);
    }
    assert.equal(result.executed.length, 0);
    assert.equal(result.requests.length, 1);
});

test('stop cancels waiting for a snapshot and consumes a late read failure', async () => {
    let rejectRead!: (reason: Error) => void;
    const snapshot = new Promise<unknown>((_resolve, reject) => { rejectRead = reject; });
    const result = setup({ getSnapshot: () => snapshot });
    const polling = result.service.pollOnce();
    await new Promise(resolve => setImmediate(resolve));
    const stopping = result.service.stop();
    let stopped = false;
    void stopping.then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve));
    try {
        assert.equal(stopped, true, 'shutdown must not wait for a snapshot read');
    } finally {
        rejectRead(new Error('late private read error'));
        await Promise.all([polling, stopping]);
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(result.requests.length, 0);
    assert.equal(result.executed.length, 0);
    assert.deepEqual(result.errors, []);
});

test('stop returns within its deadline while keeping a late execution receipt and skipping the remaining batch', async () => {
    const timers: Array<{ callback: () => void; delay: number; cancelled: boolean }> = [];
    const setTimer = ((callback: () => void, delay: number) => {
        const timer = { callback, delay, cancelled: false };
        timers.push(timer);
        return timer;
    }) as unknown as typeof setTimeout;
    const clearTimer = ((timer: typeof timers[number]) => { timer.cancelled = true; }) as unknown as typeof clearTimeout;
    let release!: () => void;
    const execution = new Promise<void>(resolve => { release = resolve; });
    const executed: string[] = [];
    let executionSignal: AbortSignal | undefined;
    const result = setup({
        setTimeout: setTimer, clearTimeout: clearTimer,
        execute: async (value, signal) => {
            executed.push(value.id);
            executionSignal = signal;
            await execution;
            return { ok: true };
        },
    });
    result.setCommands([command({ id: 'one' }), command({ id: 'two' })]);
    const polling = result.service.pollOnce();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(executed, ['one']);
    const stopping = result.service.stop();
    const deadline = timers.at(-1)!;
    assert.equal(deadline.delay, 2_000);
    assert.equal(executionSignal?.aborted, true);
    deadline.callback();
    await stopping;
    assert.equal(deadline.cancelled, true);
    assert.equal(result.requests.length, 1);
    release();
    await polling;
    assert.deepEqual(executed, ['one']);
    assert.equal(result.requests.length, 1, 'no result transport after stop');

    // Restarting this service keeps its instance and the late successful receipt.
    result.setCommands([command({ id: 'one' })]);
    assert.equal(result.service.start(), true);
    await result.service.pollOnce();
    assert.deepEqual(executed, ['one']);
    assert.equal(result.requests[1].body.result.id, 'one');
    assert.equal(result.requests[1].body.result.status, 'succeeded');
    await result.service.stop();
});

test('request deadline aborts the transport and reports only a safe category', async () => {
    let deadline!: () => void;
    let cancelled = false;
    const result = setup({
        setTimeout: ((callback: () => void) => { deadline = callback; return {} as NodeJS.Timeout; }) as typeof setTimeout,
        clearTimeout: (() => { cancelled = true; }) as typeof clearTimeout,
        fetch: async (_url, init) => new Promise((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(new Error('private timeout URL')), { once: true });
        }),
    });
    const polling = result.service.pollOnce();
    await new Promise(resolve => setImmediate(resolve));
    deadline();
    await polling;
    assert.equal(cancelled, true);
    assert.deepEqual(result.errors, ['bridge_unavailable']);
});

test('expired receipts can be pruned without replaying an expired command', async () => {
    let clock = now;
    const result = setup({ now: () => clock });
    await result.service.pollOnce();
    clock += 40_000;
    await result.service.pollOnce();
    assert.equal(result.executed.length, 1);
    assert.equal(result.requests.at(-1)!.body.result.status, 'expired');
});

test('response byte limits and batch limits reject input before executing commands', async () => {
    const large = setup({ maxResponseBytes: 128, fetch: async () => new Response('x'.repeat(129)) });
    await large.service.pollOnce();
    assert.equal(large.executed.length, 0);
    assert.deepEqual(large.errors, ['bridge_response_too_large']);

    const batch = setup();
    batch.setCommands(Array.from({ length: 17 }, (_, index) => command({ id: `command-${index}` })));
    await batch.service.pollOnce();
    assert.equal(batch.executed.length, 0);
    assert.deepEqual(batch.errors, ['invalid_poll_response']);

    const invalidId = setup();
    invalidId.setCommands([command({ id: 'unbounded/invalid' })]);
    await invalidId.service.pollOnce();
    assert.equal(invalidId.executed.length, 0);
    assert.deepEqual(invalidId.errors, ['invalid_command_id']);
});

test('oversized or circular snapshots do not leave the process', async () => {
    const huge = setup({ maxSnapshotBytes: 128, getSnapshot: () => ({ data: 'x'.repeat(129) }) });
    await huge.service.pollOnce();
    assert.deepEqual(huge.errors, ['snapshot_too_large']);
    assert.equal(huge.requests.length, 0);
    const circular: any = {}; circular.self = circular;
    const invalid = setup({ getSnapshot: () => circular });
    await invalid.service.pollOnce();
    assert.deepEqual(invalid.errors, ['invalid_snapshot']);
});

test('execution exceptions and arbitrary result codes are reduced to safe fixed codes', async () => {
    for (const execute of [
        async () => { throw new Error('secret stream URL'); },
        async () => ({ ok: false, code: 'secret_token_value' }),
    ]) {
        const result = setup({ execute });
        await result.service.pollOnce();
        assert.equal(result.requests[1].body.result.code, 'execution_failed');
        assert.equal(result.requests[1].body.result.status, 'failed');
    }
});

test('scheduler backs off failed polls and stops without leaving scheduled work', async () => {
    const timers: Array<{ callback: () => void; delay: number; cancelled: boolean }> = [];
    const setTimer = ((callback: () => void, delay: number) => {
        const timer = { callback, delay, cancelled: false };
        timers.push(timer);
        return timer;
    }) as unknown as typeof setTimeout;
    const clearTimer = ((timer: typeof timers[number]) => { timer.cancelled = true; }) as unknown as typeof clearTimeout;
    const result = setup({ setTimeout: setTimer, clearTimeout: clearTimer, fetch: async () => new Response('denied', { status: 401 }) });
    assert.equal(result.service.start(), true);
    assert.equal(result.service.start(), false);
    assert.equal(timers[0].delay, 0);
    timers[0].callback();
    await result.service.pollOnce();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(timers.at(-1)!.delay, 4_000);
    assert.deepEqual(result.errors, ['bridge_auth_failed']);
    await result.service.stop();
    assert.equal(timers.at(-1)!.cancelled, true);
});
