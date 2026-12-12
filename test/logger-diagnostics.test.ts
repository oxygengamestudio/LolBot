import assert from 'node:assert/strict';
import test from 'node:test';
import { Logger, LogLevel } from '../src/utils/Logger.js';

test('temporary console diagnostics restore the original level and renew without becoming permanent', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const output: string[] = [];
    t.mock.method(console, 'log', (...values: unknown[]) => output.push(values.map(String).join(' ')));
    const log = new Logger(LogLevel.INFO);

    assert.equal(log.isLevelEnabled(LogLevel.TRACE), false);
    assert.equal(log.handleControlCommand('lolbot:log-level TRACE 2'), true);
    assert.equal(log.isLevelEnabled(LogLevel.TRACE), true);
    log.trace('Voice', 'first diagnostic');
    t.mock.timers.tick(1_000);
    assert.equal(log.handleControlCommand('lolbot:log-level DEBUG 3'), true);
    assert.equal(log.isLevelEnabled(LogLevel.TRACE), false);
    assert.equal(log.isLevelEnabled(LogLevel.DEBUG), true);
    t.mock.timers.tick(1_000);
    assert.equal(log.getLevel(), LogLevel.DEBUG, 'the superseded timer must not restore the old level early');
    t.mock.timers.tick(2_000);
    assert.equal(log.getLevel(), LogLevel.INFO, 'renewal restores the initial INFO, not temporary TRACE');
    assert.ok(output.some(line => line.includes('first diagnostic')));
    assert.ok(output.some(line => line.includes('restauré : INFO')));
});

test('console diagnostics reject malformed durations and leave readiness commands untouched', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(console, 'log', () => undefined);
    const log = new Logger(LogLevel.WARN);
    for (const command of [
        'lolbot:log-level TRACE 0', 'lolbot:log-level TRACE 3601',
        'lolbot:log-level TRACE -1', 'lolbot:log-level TRACE 1.5',
        'lolbot:log-level TRACE Infinity', 'lolbot:log-level UNKNOWN',
        'lolbot:log-level TRACE 9999999999999999999999',
    ]) {
        assert.equal(log.handleControlCommand(command), true);
        assert.equal(log.getLevel(), LogLevel.WARN);
    }
    assert.equal(log.handleControlCommand(`lolbot:ready ${'a'.repeat(64)}`), false);
    assert.equal(log.handleControlCommand('lolbot:clear-console'), false);
    assert.equal(log.handleControlCommand('lolbot:log-level TRACE'), true);
    t.mock.timers.tick(299_999);
    assert.equal(log.getLevel(), LogLevel.TRACE);
    t.mock.timers.tick(1);
    assert.equal(log.getLevel(), LogLevel.WARN);
});

test('TRACE redacts environment secrets, nested credentials, signed URLs and raw voice payloads', t => {
    const output: string[] = [];
    t.mock.method(console, 'log', (...values: unknown[]) => output.push(values.map(String).join(' ')));
    const previousToken = process.env.DISCORD_TOKEN;
    const previousKey = process.env.SAMPLE_API_KEY;
    process.env.DISCORD_TOKEN = 'synthetic-discord-token-for-redaction';
    process.env.SAMPLE_API_KEY = 'synthetic-api-key-for-redaction';
    t.after(() => {
        if (previousToken === undefined) delete process.env.DISCORD_TOKEN;
        else process.env.DISCORD_TOKEN = previousToken;
        if (previousKey === undefined) delete process.env.SAMPLE_API_KEY;
        else process.env.SAMPLE_API_KEY = previousKey;
    });
    const log = new Logger(LogLevel.TRACE);
    log.trace('Voice', `token value ${process.env.DISCORD_TOKEN}`, {
        note: `nested value ${process.env.SAMPLE_API_KEY}`,
        token: 'ephemeral-voice-token',
        headers: { Authorization: 'Bearer temporary-auth-token', Cookie: 'session=private-session' },
        source: 'https://user:private-password@media.example/audio.ogg?sig=private-signature&expire=123#private-fragment',
        endpoint: 'wss://gateway.example?access_token=private-gateway-token',
        webhook: 'https://discord.com/api/webhooks/123/private-webhook-token',
        secret_key: [10, 20, 30],
        guildId: 'visible-guild',
    });
    log.trace('Voice', '{"token":"raw-voice-token","secret_key":[99,88,77]}');
    log.error('HTTP', 'failed', new Error(`request ${process.env.DISCORD_TOKEN} https://cdn.example/a?X-Amz-Signature=private-stack-signature`));

    const joined = output.join('\n');
    for (const secret of [
        process.env.DISCORD_TOKEN!, process.env.SAMPLE_API_KEY!, 'ephemeral-voice-token',
        'temporary-auth-token', 'private-session', 'private-password', 'private-signature',
        'private-fragment', 'private-gateway-token', 'private-webhook-token',
        'raw-voice-token', '99,88,77', 'private-stack-signature',
    ]) assert.equal(joined.includes(secret), false, 'synthetic secret must not appear in logs');
    assert.match(joined, /visible-guild/);
    assert.match(joined, /media\.example\/audio\.ogg/);
    assert.match(joined, /redacted/);
});

test('objects and errors remain on one line and circular diagnostic data does not crash logging', t => {
    const output: string[] = [];
    t.mock.method(console, 'log', (...values: unknown[]) => output.push(values.map(String).join(' ')));
    const log = new Logger(LogLevel.INFO);
    const data: Record<string, unknown> = {
        reason: 'one\ntwo\rthree\u0085four\u2028five',
        uptimeSeconds: 123,
        count: 42n,
        error: new Error('failed\nnext line'),
    };
    data.circular = data;
    log.warn('Gateway', 'disconnect', data);

    assert.equal(output.length, 1);
    assert.doesNotMatch(output[0], /[\r\n\u0085\u2028]/);
    assert.match(output[0], /"uptimeSeconds":123/);
    assert.match(output[0], /\[Circular\]/);
    assert.match(output[0], /failed\\nnext line/);
});
