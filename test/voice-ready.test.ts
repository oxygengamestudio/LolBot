import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { getVoiceConnection, VoiceConnectionStatus, type VoiceConnection } from '@discordjs/voice';
import type { TextChannel, VoiceChannel } from 'discord.js';
import { audioWrapper } from '../src/audio/AudioWrapper.js';
import { mediaCacheManager } from '../src/audio/MediaCacheManager.js';
import { guildSettingsManager } from '../src/services/GuildSettingsManager.js';
import { incidentJournal } from '../src/services/IncidentJournal.js';
import { queueManager as queues } from '../src/services/QueueManager.js';

// Keep the real Discord state machine and entersState, with a silent local gateway.
let nextId = 100000000000000000n;
function fixture(t: TestContext) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(audioWrapper, 'cleanupGuildTemp', async () => {});
    t.mock.method(mediaCacheManager, 'clearUnused', () => {});
    const incidents = t.mock.method(incidentJournal, 'record', () => {});
    const id = String(++nextId);
    const settings = { ...guildSettingsManager.getDefaults(id), stayConnected: true };
    t.mock.method(guildSettingsManager, 'getSettings', async () => settings);
    const channels: (string | null)[] = [];
    const voiceAdapterCreator = () => ({
        sendPayload({ d }: { d: { channel_id: string | null } }) { channels.push(d.channel_id); return true; },
        destroy() {},
    });
    const guild = { voiceAdapterCreator };
    const create = () => queues.createQueue(id, { id: 'text' } as TextChannel,
        { id: 'voice', guild } as unknown as VoiceChannel);
    t.after(async () => {
        if (queues.hasQueue(id)) queues.deleteQueue(id, true);
        await tick();
        assert.equal(getVoiceConnection(id), undefined);
    });
    return { id, queue: create(), create, channels, guild, incidents };
}

function ready(connection: VoiceConnection) {
    // No networking object or WebSocket is needed for a local subscription.
    Object.assign(connection, { state: { ...connection.state, status: VoiceConnectionStatus.Ready } });
}

function assertReleased(connection: VoiceConnection) {
    assert.equal(connection.listenerCount('ready'), 0);
    assert.equal(connection.listenerCount('error'), 1, 'only the permanent error logger remains');
    assert.equal(connection.listenerCount('destroyed'), 1);
}

for (const reconnecting of [false, true]) {
    const limit = reconnecting ? 5_000 : 10_000;

    test(`deleting the queue releases a shared ${limit} ms join before its deadline`, async t => {
        const { id, queue, channels } = fixture(t);
        const timers = t.mock.method(globalThis, 'setTimeout');
        const cleared = t.mock.method(globalThis, 'clearTimeout');
        queue.isReconnecting = reconnecting;
        const joins = [queues.joinChannel(queue), queues.joinChannel(queue)];
        const old = queue.connection!;
        assert.equal(old.listenerCount('ready'), 1);
        t.mock.timers.tick(100);
        queues.deleteQueue(id, true);
        await tick();
        assertReleased(old);
        const deadline = timers.mock.calls.find(call => call.arguments[1] === limit);
        assert.ok(deadline && cleared.mock.calls.some(call => call.arguments[0] === deadline.result));
        assert.deepEqual(await Promise.all(joins), [null, null]);
        t.mock.timers.tick(30_000);
        await tick();
        assert.deepEqual(channels, ['voice', null]);
        assert.equal(queues.hasQueue(id), false);
    });

    test(`Ready just before ${limit} ms still subscribes the player`, async t => {
        const { queue } = fixture(t);
        queue.isReconnecting = reconnecting;
        const join = queues.joinChannel(queue);
        const connection = queue.connection!;
        t.mock.timers.tick(limit - 1);
        assert.equal(connection.listenerCount('ready'), 1);
        ready(connection);
        assert.equal(await join, connection);
        assert.ok('subscription' in connection.state && connection.state.subscription);
        assertReleased(connection);
    });
}

test('queue deletion cancels both waits even if the gateway fails during destruction', async t => {
    const { id, queue, channels } = fixture(t);
    const join = queues.joinChannel(queue);
    const connection = queue.connection!;
    connection.emit('disconnected');
    assert.equal(connection.listenerCount('ready'), 2);
    assert.ok('adapter' in connection.state);
    t.mock.method(connection.state.adapter, 'destroy', () => { throw new Error('gateway gone'); });
    queues.deleteQueue(id);
    await tick();
    assertReleased(connection);
    assert.equal(await join, null);
    assert.deepEqual(channels, ['voice', null]);
});

test('destruction during the initial gateway send fails without waiting for Ready', async t => {
    const { id, queue, guild } = fixture(t);
    queue.isReconnecting = true;
    guild.voiceAdapterCreator = () => ({
        sendPayload() { getVoiceConnection(id)!.destroy(false); return true; },
        destroy() {},
    });
    const joined = queues.joinChannel(queue);
    await tick();
    assert.equal(queue.connection, null);
    assert.equal(await joined, null);
});

test('a late Ready or error from a deleted queue cannot settle the replacement join', async t => {
    const { id, queue, create, channels } = fixture(t);
    const first = queues.joinChannel(queue);
    const old = queue.connection!;
    ready(old);
    queues.deleteQueue(id, true);
    const next = create();
    const second = queues.joinChannel(next);
    const replacement = next.connection!;
    old.emit('error', new Error('late gateway error'));
    assert.equal(await first, null);
    const shared = queues.joinChannel(next);
    assert.equal(next.connection, replacement);
    assert.equal(replacement.listenerCount('ready'), 1);
    ready(replacement);
    assert.deepEqual(await Promise.all([second, shared]), [replacement, replacement]);
    assert.deepEqual(channels, ['voice', null, 'voice']);
});

for (const control of ['stop', 'skip'] as const) {
    test(`/${control} keeps the pending connection available to the following session`, async t => {
        const { id, queue, channels } = fixture(t);
        const first = queues.joinChannel(queue);
        const connection = queue.connection!;
        if (control === 'skip') {
            queue.currentTrack = { id: 'A', title: 'A', url: '', duration: 1, thumbnail: '', requestedBy: '', requestedById: '' };
            queue.playback = 'playing';
        }
        assert.equal(queues[control](id), true);
        await tick();
        const second = queues.joinChannel(queue);
        assert.equal(connection.listenerCount('ready'), 1);
        ready(connection);
        assert.deepEqual(await Promise.all([first, second]), [connection, connection]);
        assert.deepEqual(channels, ['voice']);
    });
}

test('normal timeout, error and final timeout retain three attempts and their backoff', async t => {
    const { queue, channels } = fixture(t);
    const join = queues.joinChannel(queue);
    for (let attempt = 1; attempt <= 3; attempt++) {
        const connection = queue.connection!;
        if (attempt === 2) connection.emit('error', new Error('gateway failure'));
        else t.mock.timers.tick(10_000);
        await tick();
        assertReleased(connection);
        assert.equal(queue.connection, null);
        t.mock.timers.tick(749);
        await tick();
        assert.equal(queue.connection, null);
        t.mock.timers.tick(1);
        await tick();
    }
    assert.equal(await join, null);
    assert.deepEqual(channels, ['voice', null, 'voice', null, 'voice', null]);
});

for (const cause of ['unexpected destruction', '5 s recovery timeout']) {
    test(`${cause} cancels the 10 s join and hands off to a single new connection`, async t => {
        const { id, queue, channels } = fixture(t);
        const join = queues.joinChannel(queue);
        const old = queue.connection!;
        old.emit('disconnected');
        t.mock.timers.tick(4_999);
        await tick();
        assert.equal(old.listenerCount('ready'), 2);
        if (cause === 'unexpected destruction') old.destroy(false);
        else t.mock.timers.tick(1);
        await tick();
        assertReleased(old);
        assert.equal(await join, null);
        const replacement = queue.connection;
        assert.ok(replacement && replacement !== old);
        ready(replacement);
        await tick();
        assert.equal(queue.isReconnecting, false);
        assert.equal(queues.getQueue(id)?.connection, replacement);
        assert.deepEqual(channels, cause === 'unexpected destruction' ? ['voice', 'voice'] : ['voice', null, 'voice']);
        assertReleased(replacement);
    });
}

test('leaving during a real reconnect settles it without entering another backoff', async t => {
    const { id, queue, channels, incidents } = fixture(t);
    const join = queues.joinChannel(queue);
    const old = queue.connection!;
    ready(old);
    assert.equal(await join, old);
    old.destroy(false);
    await tick();
    const replacement = queue.connection;
    assert.ok(replacement && replacement !== old);
    assert.equal(replacement.listenerCount('ready'), 1);
    queues.deleteQueue(id, true);
    await tick();
    assertReleased(replacement);
    assert.deepEqual(incidents.mock.calls.map(call => call.arguments[2]), ['retry', 'cancelled']);
    assert.deepEqual(channels, ['voice', 'voice', null]);
});
