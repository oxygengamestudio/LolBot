import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { after, mock, test, type TestContext } from 'node:test';
import type { ChatInputCommandInteraction, TextChannel, VoiceChannel } from 'discord.js';
import type { VoiceConnection } from '@discordjs/voice';
import type { GuildQueue, Track } from '../src/types/index.js';

// Keep real queue creation, stop and deletion, without binary probes or Discord.
mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true, killed: false,
    });
    queueMicrotask(() => child.emit('close', 0));
    return child;
});
syncBuiltinESMExports();

const { queueManager: queues } = await import('../src/services/QueueManager.js');
const { guildSettingsManager: settings } = await import('../src/services/GuildSettingsManager.js');
const { audioWrapper } = await import('../src/audio/AudioWrapper.js');
const { mediaCacheManager } = await import('../src/audio/MediaCacheManager.js');
const { execute: join } = await import('../src/commands/join.js');
const { execute: seek } = await import('../src/commands/seek.js');
mock.method(queues as any, 'clearGuildWarmup', () => {});
mock.method(audioWrapper, 'cleanupGuildTemp', async () => {});
mock.method(mediaCacheManager, 'clearUnused', async () => {});
mock.method(settings, 'isLocaleConfigured', async () => false);
mock.method(queues, 'getCurrentTime', () => 30);
after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
    mock.timers.reset();
});

function track(id = 'A'): Track {
    return { id, title: id, url: '', thumbnail: '', duration: 90, requestedBy: 'DJ', requestedById: 'dj' };
}

function gate() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    return {
        wait: () => { entered.resolve(); return release.promise; },
        async pause(command: Promise<void>) {
            await Promise.race([entered.promise, command.then(() => assert.fail('command exited before the expected wait'))]);
            return () => { release.resolve(); return command; };
        },
    };
}

let nextGuild = 0;
function fixture(t: TestContext) {
    const id = String(++nextGuild);
    const config = settings.getDefaults(id);
    t.mock.method(settings, 'getSettings', async () => config);
    const voice = { id: 'voice', name: 'Voice' } as VoiceChannel;
    const text = { id: 'text', name: 'Text' } as TextChannel;
    const member = {
        user: { id: 'dj', tag: 'DJ' }, guild: { id }, voice: { channel: voice, channelId: voice.id },
        permissions: { has: () => false }, roles: { cache: [] },
    };
    const reply = t.mock.fn(async (_payload: { content: string }) => {});
    const edit = t.mock.fn(async (_payload: { content: string }) => {});
    const interaction = {
        guildId: id, member, channel: text, locale: 'en', inGuild: () => true,
        options: { getInteger: () => 5 }, reply, editReply: edit, deferred: false,
        deferReply: async () => { interaction.deferred = true; },
    } as unknown as ChatInputCommandInteraction;
    const create = () => queues.createQueue(id, text, voice);
    const connect = (queue: GuildQueue) => {
        const connection = { state: { status: 'ready' }, destroy: t.mock.fn() };
        queue.connection = connection as unknown as VoiceConnection;
        return connection;
    };
    const attempt = t.mock.method(queues, 'joinChannel', async () => null);
    const move = t.mock.method(queues, 'seekBy', async () => 33);
    t.after(() => { if (queues.hasQueue(id)) queues.deleteQueue(id, true); });
    return { id, config, member, interaction, reply, edit, create, connect, attempt, move };
}

test('/join never reconnects over a connection established during acknowledgement', async t => {
    const { interaction, create, connect, attempt, edit } = fixture(t);
    const queue = create();
    const ack = gate();
    t.mock.method(interaction, 'deferReply', async () => { interaction.deferred = true; await ack.wait(); });
    const finish = await ack.pause(join(interaction));
    const connection = connect(queue);
    await finish();
    assert.equal(attempt.mock.callCount(), 0);
    assert.equal(connection.destroy.mock.callCount(), 0);
    assert.match(edit.mock.calls[0].arguments[0].content, /Already connected/);
});

test('/join does not revive a stopped queue after a slow acknowledgement', async t => {
    const { id, interaction, create, attempt } = fixture(t);
    create();
    t.mock.method(interaction, 'deferReply', async () => { interaction.deferred = true; queues.stop(id); });
    await join(interaction);
    assert.equal(attempt.mock.callCount(), 0);
});

test('/join never joins a different channel through a pre-existing queue', async t => {
    const { interaction, create, attempt, edit } = fixture(t);
    create().voiceChannel = { id: 'other' } as VoiceChannel;
    await join(interaction);
    assert.equal(attempt.mock.callCount(), 0);
    assert.match(edit.mock.calls[0].arguments[0].content, /Unable to join/);
});

for (const failure of ['null', 'throw']) {
    test(`/join late ${failure} leaves a replacement session intact`, async t => {
        const { id, interaction, create, connect, attempt } = fixture(t);
        const voice = gate();
        attempt.mock.mockImplementation(async () => {
            await voice.wait();
            if (failure === 'throw') throw new Error('voice failed');
            return null;
        });
        const finish = await voice.pause(join(interaction));
        queues.deleteQueue(id, true);
        const replacement = create();
        const connection = connect(replacement);
        replacement.currentTrack = track();
        replacement.tracks.push(track('B'));
        await finish();
        assert.equal(queues.getQueue(id), replacement);
        assert.equal(connection.destroy.mock.callCount(), 0);
        assert.equal(replacement.currentTrack.id, 'A');
        assert.equal(replacement.tracks[0].id, 'B');
    });
}

for (const reuse of ['connected', 'queued', 'starting', 'reconnecting', 'playing', 'pre-existing']) {
    test(`/join failure preserves the same queue when ${reuse}`, async t => {
        const { id, interaction, create, connect, attempt } = fixture(t);
        if (reuse === 'pre-existing') create();
        const voice = gate();
        attempt.mock.mockImplementation(async () => { await voice.wait(); return null; });
        const finish = await voice.pause(join(interaction));
        const queue = queues.getQueue(id)!;
        if (reuse === 'connected') connect(queue);
        if (reuse === 'queued') queue.tracks.push(track());
        if (reuse === 'starting') queue.playback = 'starting';
        if (reuse === 'reconnecting') queue.isReconnecting = true;
        if (reuse === 'playing') { queue.playback = 'playing'; queue.currentTrack = track(); }
        await finish();
        assert.equal(queues.getQueue(id), queue);
    });
}

test('/join cleans up its own unused queue before a slow error reply, never afterwards', async t => {
    const { id, interaction, create, connect, edit } = fixture(t);
    const display = gate();
    edit.mock.mockImplementation(display.wait);
    const finish = await display.pause(join(interaction));
    assert.equal(queues.getQueue(id), undefined);
    const replacement = create();
    const connection = connect(replacement);
    await finish();
    assert.equal(queues.getQueue(id), replacement);
    assert.equal(connection.destroy.mock.callCount(), 0);
});

test('/join does not retry cleanup when a reused queue connects during a failed error reply', async t => {
    const { id, interaction, create, connect, edit } = fixture(t);
    const queue = create();
    const display = gate();
    edit.mock.mockImplementationOnce(async () => { await display.wait(); throw new Error('reply expired'); });
    const finish = await display.pause(join(interaction));
    const connection = connect(queue);
    queue.currentTrack = track();
    await finish();
    assert.equal(edit.mock.callCount(), 1);
    assert.equal(queues.getQueue(id), queue);
    assert.equal(connection.destroy.mock.callCount(), 0);
});

test('/join keeps a successful connection when displaying the result fails', async t => {
    const { id, interaction, connect, attempt, edit } = fixture(t);
    attempt.mock.mockImplementation(async (queue: GuildQueue) => {
        connect(queue);
        return queue.connection;
    });
    edit.mock.mockImplementationOnce(async () => { throw new Error('Discord unavailable'); });
    await join(interaction);
    assert.equal(edit.mock.callCount(), 1);
    assert.match(edit.mock.calls[0].arguments[0].content, /Connected to/);
    assert.equal(queues.getQueue(id)?.connection?.state.status, 'ready');
});

test('/seek captures the track before even resolving the locale', async t => {
    const { interaction, create, move, reply } = fixture(t);
    const queue = create();
    queue.currentTrack = track();
    const pending = seek(interaction);
    queue.currentTrack = track();
    await pending;
    assert.equal(move.mock.callCount(), 0);
    assert.match(reply.mock.calls[0].arguments[0].content, /Unable to move/);
});

test('/seek issued with no queue cannot target playback started during permission checks', async t => {
    const { interaction, create, move, reply } = fixture(t);
    const pending = seek(interaction);
    create().currentTrack = track();
    await pending;
    assert.equal(move.mock.callCount(), 0);
    assert.match(reply.mock.calls[0].arguments[0].content, /No track/);
});

for (const change of ['next track', 'same track ID', 'replacement queue', 'stop and replay', 'voice move', 'member move']) {
    test(`/seek ignores ${change} during Discord acknowledgement`, async t => {
        const { id, interaction, create, move, edit, member } = fixture(t);
        const queue = create();
        const original = track();
        queue.currentTrack = original;
        const ack = gate();
        t.mock.method(interaction, 'deferReply', ack.wait);
        const finish = await ack.pause(seek(interaction));
        if (change === 'next track') queue.currentTrack = track('B');
        if (change === 'same track ID') queue.currentTrack = track();
        if (change === 'replacement queue') { queues.deleteQueue(id, true); create().currentTrack = original; }
        if (change === 'stop and replay') { queues.stop(id); queue.currentTrack = original; }
        if (change === 'voice move') queue.voiceChannel = { id: 'other' } as VoiceChannel;
        if (change === 'member move') member.voice.channelId = 'other';
        await finish();
        assert.equal(move.mock.callCount(), 0);
        assert.match(edit.mock.calls[0].arguments[0].content, /Unable to move/);
    });
}

test('/seek passes the original occurrence and relative offset and reports the confirmed position', async t => {
    const { id, interaction, create, move, edit } = fixture(t);
    const original = { ...track(), duration: 34 };
    create().currentTrack = original;
    await seek(interaction);
    assert.equal(move.mock.callCount(), 1);
    const [guild, offset, expected] = move.mock.calls[0].arguments;
    assert.equal(guild, id);
    assert.equal(offset, 5);
    assert.equal(expected, original);
    assert.match(edit.mock.calls[0].arguments[0].content, /33s/);
});

test('/join and /seek still enforce roles, voice channel rules and membership', async t => {
    const { interaction, member, config, create, attempt, move, reply } = fixture(t);
    create().currentTrack = track();
    config.rolePermissionMode = 'whitelist';
    await join(interaction);
    await seek(interaction);
    config.rolePermissionMode = 'allow_all';
    config.voiceChannelMode = 'whitelist';
    await join(interaction);
    member.voice.channelId = 'other';
    await seek(interaction);
    assert.equal(reply.mock.callCount(), 4);
    assert.equal(attempt.mock.callCount(), 0);
    assert.equal(move.mock.callCount(), 0);
});

for (const name of ['pause', 'resume', 'skip'] as const) {
    test('/' + name + ' cannot control a different occurrence while command checks are running', async t => {
        const { interaction, create } = fixture(t);
        const queue = create();
        queue.currentTrack = track('repeated');
        queue.playback = name === 'resume' ? 'paused' : 'playing';
        const { execute } = await import('../src/commands/' + name + '.js');
        const mutate = t.mock.method(queues, name, () => true);
        const command = execute(interaction);
        queue.currentTrack = track('repeated');
        await command;
        assert.equal(mutate.mock.callCount(), 0);
    });
}

test('/skip reports the loading occurrence and the actual next item', async t => {
    const { id, interaction, create, reply } = fixture(t);
    const queue = create();
    const [loading, next] = [track('loading-title'), track('next-title')];
    queue.tracks = [loading, next];
    (queues as any).markStarting(queue, loading);
    const skip = t.mock.method(queues, 'skip', () => true);
    const { execute } = await import('../src/commands/skip.js');
    await execute(interaction);
    assert.equal(skip.mock.calls[0].arguments[0], id);
    const content = reply.mock.calls[0].arguments[0].content;
    assert.ok(content.includes(loading.title));
    assert.ok(content.includes(next.title));
});

test('/resume cannot wake a replacement track during a delayed acknowledgement', async t => {
    const { interaction, create } = fixture(t);
    const queue = create();
    queue.currentTrack = track('old');
    queue.playback = 'paused';
    const ack = gate();
    t.mock.method(interaction, 'deferReply', async () => { interaction.deferred = true; await ack.wait(); });
    const resume = t.mock.method(queues, 'resume', async () => true);
    const { execute } = await import('../src/commands/resume.js');
    const finish = await ack.pause(execute(interaction));
    queue.currentTrack = track('new');
    await finish();
    assert.equal(resume.mock.callCount(), 0);
});

test('/clear pages through history without caching or deleting the active player or other users', async t => {
    const { Collection } = await import('discord.js');
    const { execute: clear } = await import('../src/commands/clear.js');
    const { interaction, member, create, edit } = fixture(t);
    member.permissions.has = () => true;
    const queue = create();
    queue.playback = 'playing';
    queue.nowPlayingMessage = { id: 'player', channel: interaction.channel } as GuildQueue['nowPlayingMessage'];
    const deleted: string[] = [];
    const message = (id: string, author = 'other') => ({
        id, author: { id: author }, delete: async () => { deleted.push(id); },
    });
    const first = new Collection(Array.from({ length: 99 }, (_, i) => [String(i), message(String(i))] as const));
    first.set('player', message('player', 'bot'));
    const second = new Collection([['mine', message('mine', 'bot')], ['theirs', message('theirs')]]);
    const pages = [first, second];
    const fetch = t.mock.fn(async (_options: unknown) => pages.shift()!);
    Object.assign(interaction.channel!, { messages: { fetch } });
    Object.assign(interaction, { client: { user: { id: 'bot' } }, options: { getString: () => 'all' } });

    const cleaning = clear(interaction);
    await new Promise<void>(resolve => setImmediate(resolve));
    mock.timers.tick(100);
    await cleaning;
    assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [
        { limit: 100, before: undefined, cache: false },
        { limit: 100, before: 'player', cache: false },
    ]);
    assert.deepEqual(deleted, ['mine']);
    assert.match(edit.mock.calls[0].arguments[0].content, /1/);
});
