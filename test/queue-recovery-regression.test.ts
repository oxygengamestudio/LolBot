import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, mock, test, type TestContext } from 'node:test';
import type { ButtonInteraction, ChatInputCommandInteraction, Client, GuildMember, TextChannel, VoiceChannel } from 'discord.js';
import type { QueueSnapshot } from '../src/services/QueueRecoveryStore.js';
import type { GuildQueue, Track } from '../src/types/index.js';

// Keep the real queue events and atomic store, without audio, Discord or binary probes.
const directory = await fs.mkdtemp(join(tmpdir(), 'lolbot-recovery-'));
process.env.DATA_DIR = join(directory, 'data');
process.env.GUILDS_DIR = directory;
mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true, killed: false,
    });
    queueMicrotask(() => child.emit('close', 0));
    return child;
});
const unlink = mock.method(fs, 'unlink');
const lstat = mock.method(fs, 'lstat');
const rename = mock.method(fs, 'rename');
syncBuiltinESMExports();

const { queueManager: queues } = await import('../src/services/QueueManager.js');
const { queueRecoveryManager: recovery } = await import('../src/services/QueueRecoveryManager.js');
const { capturePlaybackControl } = await import('../src/services/PendingPlaybackCommands.js');
const { execute: joinVoice } = await import('../src/commands/join.js');
const { guildSettingsManager: settings } = await import('../src/services/GuildSettingsManager.js');
const { RECOVERY_TTL } = await import('../src/services/QueueRecoveryStore.js');
const { audioWrapper } = await import('../src/audio/AudioWrapper.js');
const store = recovery['store'];
mock.method(queues as any, 'refreshWarmup', () => {});
mock.method(queues as any, 'clearGuildWarmup', () => {});
mock.method(audioWrapper, 'cleanupGuildTemp', async () => {});
// The deferred audio cache sweep also iterates tracks, independently of recovery.
mock.method(queues as any, 'pruneCache', () => {});

after(async () => {
    await settings.flushAll();
    await new Promise(resolve => setImmediate(resolve));
    mock.restoreAll();
    syncBuiltinESMExports();
    mock.timers.reset();
    await fs.rm(directory, { recursive: true, force: true });
});

const textId = '200000000000000001';
const voiceId = '200000000000000002';
const user = { id: '200000000000000003' };
let nextGuild = 0;
function readyConnection(destroy: () => void = () => {}) {
    return { state: { status: 'ready' }, destroy } as unknown as NonNullable<GuildQueue['connection']>;
}

function track(id = 'abcdefghijk'): Track {
    return { id, title: id, url: '', thumbnail: '', requestedBy: 'DJ', requestedById: user.id, duration: 90 };
}

async function fixture(t: TestContext, enabled?: boolean, age = 60_000) {
    const id = String(100000000000000000n + BigInt(++nextGuild));
    const snapshot: QueueSnapshot = {
        version: 1, guildId: id, voiceChannelId: voiceId, textChannelId: textId,
        updatedAt: Date.now() - age, tracks: [track(), track('secondtrack')],
    };
    if (enabled !== undefined) {
        await settings.updateSettings(id, { queueRecoveryEnabled: enabled });
        await settings.flushAll();
        await store.save(id, snapshot);
    }
    const message = { id: 'offer', edit: t.mock.fn(async () => {}), delete: t.mock.fn(async () => {}) };
    const send = t.mock.fn(async (_payload: any) => message);
    const text = { id: textId, type: 0, send, permissionsFor: () => ({ has: () => true }) } as unknown as TextChannel;
    const voice = { id: voiceId, isVoiceBased: () => true } as VoiceChannel;
    const member = { user, guild: { id }, voice: { channelId: voiceId, channel: voice }, permissions: { has: () => false } };
    const guild = { id, members: { fetch: async () => member },
        channels: { fetch: async (key: string) => key === textId ? text : voice } };
    const client = { guilds: { cache: new Map([[id, guild]]) } } as unknown as Client;
    const create = () => queues.createQueue(id, text, voice);
    const flush = () => recovery['flush'](id);
    const editReply = t.mock.fn(async (_text: string) => {});
    const deferReply = t.mock.fn(async () => {});
    const click = (action: 'resume' | 'discard' = 'resume', locale = 'fr') => {
        const row = send.mock.calls[0].arguments[0].components[0].toJSON();
        const customId = row.components[action === 'resume' ? 0 : 1].custom_id;
        return recovery.handleButton({ guildId: id, guild, channel: text, channelId: textId, message, user,
            locale, customId, deferReply, editReply, reply: async () => {},
        } as unknown as ButtonInteraction);
    };
    t.after(async () => {
        if (queues.hasQueue(id)) queues.deleteQueue(id, true);
        await recovery['dismiss'](id);
        await flush();
    });
    return { id, client, create, flush, click, deferReply, editReply, member, message, send, guild, text, snapshot };
}

test('startup leaves a new guild untouched until concurrent first reads create one settings file', async t => {
    const { id, client } = await fixture(t);
    const dir = join(directory, id);
    const file = join(dir, 'settings.json');
    await recovery.start(client);
    assert.equal(settings.getCachedQueueRecoveryEnabled(id), undefined);
    assert.equal(unlink.mock.calls.some(call => call.arguments[0] === join(dir, 'queue-recovery.json')), false);
    await assert.rejects(fs.stat(dir), { code: 'ENOENT' });

    const reads = await Promise.all(Array.from({ length: 10 }, () => settings.getSettings(id)));
    assert.ok(reads.every(value => value === reads[0]));
    assert.deepEqual(reads[0], settings.getDefaults(id));
    assert.deepEqual(await fs.readdir(dir), ['settings.json']);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { ...reads[0], _meta: { localeConfigured: false } });
    assert.equal(rename.mock.calls.filter(call => call.arguments[1] === file).length, 1);
});

test('startup discovers legacy policy after a miss even without a recovery file', async t => {
    const { id, client } = await fixture(t);
    await fs.mkdir(join(directory, id));
    await recovery.start(client);
    assert.equal(settings.getCachedQueueRecoveryEnabled(id), undefined);
    const legacy = join(directory, 'data', 'guilds');
    await fs.mkdir(legacy, { recursive: true });
    const policy = { locale: 'en', queueRecoveryEnabled: true, rolePermissionMode: 'whitelist', allowedRoles: [user.id] };
    await fs.writeFile(join(legacy, id + '.json'), JSON.stringify(policy));
    await recovery.start(client);
    assert.equal(settings.getCachedQueueRecoveryEnabled(id), true);
    const migrated = JSON.parse(await fs.readFile(join(directory, id, 'settings.json'), 'utf8'));
    assert.deepEqual(migrated, { ...settings.getDefaults(id), ...policy, _meta: { localeConfigured: true } });
});

test('cold startup checks a current settings file only once and shares the load with a command', async t => {
    const { id, client, send } = await fixture(t, true);
    settings.clearCache(id);
    const file = join(directory, id, 'settings.json');
    const probes = [t.mock.method(fsSync, 'statSync'), t.mock.method(fsSync, 'lstatSync'), t.mock.method(fsSync, 'existsSync')];
    syncBuiltinESMExports();
    try {
        const startup = recovery.start(client);
        const command = settings.getSettings(id);
        await startup;
        assert.equal((await command).queueRecoveryEnabled, true);
        assert.equal(send.mock.callCount(), 1);
        const checks = probes.map(probe => probe.mock.calls.filter(call => call.arguments[0] === file).length);
        assert.equal(checks.reduce((sum, n) => sum + n, 0), 1);
    } finally {
        for (const probe of probes) probe.mock.restore();
        syncBuiltinESMExports();
    }
});

test('a settings metadata error cannot fall back to defaults and delete a saved queue', async t => {
    const { id, client, snapshot } = await fixture(t);
    await store.save(id, snapshot);
    const probe = t.mock.method(fsSync, 'statSync');
    probe.mock.mockImplementationOnce(() => { throw Object.assign(new Error('metadata error'), { code: 'EIO' }); });
    syncBuiltinESMExports();
    try {
        await recovery.start(client);
        assert.equal(settings.getCachedQueueRecoveryEnabled(id), undefined);
        assert.ok(await store.load(id));
        await assert.rejects(fs.stat(join(directory, id, 'settings.json')), { code: 'ENOENT' });
    } finally {
        probe.mock.restore();
        syncBuiltinESMExports();
    }
});

test('startup cleans up an orphan snapshot but preserves one protected by unreadable settings', async t => {
    const orphan = await fixture(t);
    const broken = await fixture(t);
    await store.save(orphan.id, orphan.snapshot);
    await store.save(broken.id, broken.snapshot);
    const file = join(directory, broken.id, 'settings.json');
    await fs.writeFile(file, '{broken');
    orphan.client.guilds.cache.set(broken.id, broken.client.guilds.cache.get(broken.id)!);
    await recovery.start(orphan.client);
    assert.equal(settings.getCachedQueueRecoveryEnabled(orphan.id), false);
    await assert.rejects(fs.stat(join(directory, orphan.id, 'queue-recovery.json')), { code: 'ENOENT' });
    assert.equal(await fs.readFile(file, 'utf8'), '{broken');
    assert.equal(settings.getCachedQueueRecoveryEnabled(broken.id), undefined);
    assert.ok(await store.load(broken.id));
    assert.equal(broken.send.mock.callCount(), 0);
});

test('a failed snapshot probe leaves the file intact and a later startup can clean it up', async t => {
    const { id, client, snapshot } = await fixture(t);
    await store.save(id, snapshot);
    const fail = async () => { throw Object.assign(new Error('read error'), { code: 'EIO' }); };
    lstat.mock.mockImplementationOnce(fail);
    await assert.rejects(store.exists(id), { code: 'EIO' });
    lstat.mock.mockImplementationOnce(fail);
    await recovery.start(client);
    assert.equal(settings.getCachedQueueRecoveryEnabled(id), undefined);
    assert.ok(await store.load(id));
    await recovery.start(client);
    assert.equal(settings.getCachedQueueRecoveryEnabled(id), false);
    assert.equal(await store.load(id), null);
});

test('startup uses cached settings even before their first write', async t => {
    const { id, client } = await fixture(t);
    await settings.saveSettings(id, { ...settings.getDefaults(id), queueRecoveryEnabled: true });
    const load = t.mock.method(store, 'load');
    await recovery.start(client);
    assert.equal(load.mock.callCount(), 1);
    assert.equal(settings.getCachedQueueRecoveryEnabled(id), true);
    await settings.flushAll();
    assert.equal(JSON.parse(await fs.readFile(join(directory, id, 'settings.json'), 'utf8')).queueRecoveryEnabled, true);
});

test('a late missing snapshot probe cannot override a concurrent activation and queue change', async t => {
    const { id, client, create } = await fixture(t);
    const probe = Promise.withResolvers<boolean>();
    const checking = Promise.withResolvers<void>();
    t.mock.method(store, 'exists', () => {
        checking.resolve();
        return probe.promise;
    });
    const startup = recovery.start(client);
    await checking.promise;
    await Promise.all([settings.updateSettings(id, { queueRecoveryEnabled: true }), settings.updateSettings(id, { volume: 74 })]);
    create();
    queues.addTrack(id, track('replacement'));
    await recovery.settingsChanged(id);
    probe.resolve(false);
    await startup;
    await settings.flushAll();
    assert.equal(settings.getCachedQueueRecoveryEnabled(id), true);
    assert.equal((await settings.getSettings(id)).volume, 74);
    assert.equal((await store.load(id))?.tracks[0].id, 'replacement');
});

for (const delay of ['fetch', 'send', 'rejected send']) {
    test(`only the latest disconnected queue is offered after a slow ${delay}`, async t => {
        const { id, client, create, flush, guild, text, send, message } = await fixture(t, true);
        const blocked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const wait = () => { blocked.resolve(); return release.promise; };
        if (delay === 'fetch') {
            t.mock.method(guild.channels, 'fetch').mock.mockImplementationOnce(async () => {
                await wait();
                return text;
            });
        } else {
            send.mock.mockImplementationOnce(async () => {
                await wait();
                if (delay === 'rejected send') throw new Error('send failed');
                return message;
            });
        }
        const startup = recovery.start(client);
        await blocked.promise;
        for (const name of ['first_track', 'replacement']) {
            create().currentTrack = track(name);
            queues.deleteQueue(id, false);
            await flush();
        }
        const initialSends = delay === 'fetch' ? 0 : 1;
        assert.equal(send.mock.callCount(), initialSends);
        release.resolve();
        await startup;
        assert.equal(message.delete.mock.callCount(), delay === 'send' ? 1 : 0);
        assert.equal(send.mock.callCount(), initialSends + 1);
        assert.equal(recovery['offers'].get(id)?.snapshot.tracks[0].id, 'replacement');
    });
}

for (const interruption of ['disable', 'expire', 'replace']) {
    test(`a queued offer cannot survive ${interruption} while a send is pending`, async t => {
        const { id, client, create, flush, send, message } = await fixture(t, true);
        send.mock.mockImplementationOnce(async () => {
            create().currentTrack = track('first_track');
            queues.deleteQueue(id, false);
            await flush();
            if (interruption === 'disable') {
                await settings.updateSettings(id, { queueRecoveryEnabled: false });
                await recovery.settingsChanged(id);
            } else if (interruption === 'expire') mock.timers.tick(RECOVERY_TTL);
            else {
                create();
                queues.addTrack(id, track('replacement'));
            }
            return message;
        });
        await recovery.start(client);
        assert.equal(message.delete.mock.callCount(), 1);
        assert.equal(send.mock.callCount(), 1);
        assert.equal(recovery.hasOffer(id), false);
    });
}

test('startup checks guilds concurrently within a limit before a slow send expires another offer', async t => {
    const slow = await fixture(t, true);
    const urgent = await fixture(t, true, RECOVERY_TTL - 100);
    const snapshots = new Map([[slow.id, await store.load(slow.id)], [urgent.id, await store.load(urgent.id)]]);
    const cache = slow.client.guilds.cache;
    cache.set(urgent.id, urgent.client.guilds.cache.get(urgent.id)!);
    for (let i = 0; i < 8; i++) {
        const other = await fixture(t, true);
        cache.set(other.id, other.client.guilds.cache.get(other.id)!);
        snapshots.set(other.id, await store.load(other.id));
    }
    let active = 0;
    let peak = 0;
    t.mock.method(store, 'load', async (id: string) => {
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        return snapshots.get(id);
    });
    slow.send.mock.mockImplementationOnce(async () => {
        await new Promise(resolve => setImmediate(resolve));
        mock.timers.tick(100);
        return slow.message;
    });
    await recovery.start(slow.client);
    assert.equal(urgent.send.mock.callCount(), 1);
    assert.ok(peak > 1 && peak < cache.size, `peak concurrent loads: ${peak}`);
});

test('a failed /join releases its empty queue without changing the saved queue or offer', async t => {
    const { id, client, member, text, deferReply, editReply, flush, message } = await fixture(t, true);
    await recovery.start(client);
    const original = await store.load(id);
    const join = t.mock.method(queues, 'joinChannel', async () => null);
    await joinVoice({ inGuild: () => true, guildId: id, channel: text, member, deferReply, editReply,
        deleteReply: async () => {} } as unknown as ChatInputCommandInteraction);
    await flush();
    assert.equal(join.mock.callCount(), 1);
    assert.equal(queues.hasQueue(id), false);
    assert.deepEqual(await store.load(id), original);
    assert.equal(recovery.hasOffer(id), true);
    assert.equal(message.edit.mock.callCount(), 0);
});

test('an idle /join reuses the voice connection, preserves the offer on failure and permits another click', async t => {
    const { id, client, member, text, click, deferReply, editReply, flush } = await fixture(t, true);
    await recovery.start(client);
    const original = await store.load(id);
    const destroy = t.mock.fn();
    const connection = readyConnection(destroy);
    const join = t.mock.method(queues, 'joinChannel', async (queue: GuildQueue) => {
        queue.connection = connection;
        return connection;
    });
    const otherText = { id: 'joined-elsewhere' } as TextChannel;
    await joinVoice({ inGuild: () => true, guildId: id, channel: otherText, member, deferReply, editReply,
        deleteReply: async () => {} } as unknown as ChatInputCommandInteraction);
    const queue = queues.getQueue(id)!;
    const play = t.mock.method(queues, 'playNext', async () => ({ status: 'started', track: queue.tracks[0] }));
    play.mock.mockImplementationOnce(async () => ({ status: 'failed', code: 'voice_join_failed', retryable: true } as const));
    await click();
    await flush();
    assert.equal(play.mock.callCount(), 1);
    assert.equal(queues.getQueue(id), queue);
    assert.equal(queue.tracks.length, 0);
    assert.equal(queue.textChannel, otherText);
    assert.equal(recovery.hasOffer(id), true);
    assert.deepEqual(await store.load(id), original);
    await click();
    assert.equal(play.mock.callCount(), 2);
    assert.equal(join.mock.callCount(), 1);
    assert.equal(destroy.mock.callCount(), 0);
    assert.equal(recovery.hasOffer(id), false);
    assert.deepEqual(queue.tracks, original?.tracks);
    assert.equal(queue.textChannel, text);
});

for (const scenario of ['manual', 'nonempty', 'legacy']) {
    test(`disconnect still invalidates the previous offer (${scenario})`, async t => {
        const { id, client, create, flush, message } = await fixture(t, true);
        await recovery.start(client);
        const queue = create();
        if (scenario === 'nonempty') queue.currentTrack = track('replacement');
        if (scenario === 'legacy') queues.emit('queueDisconnecting', queue, false);
        else queues.emit('queueDisconnecting', queue, scenario === 'manual', true);
        await flush();
        const saved = await store.load(id);
        if (scenario === 'nonempty') assert.equal(saved?.tracks[0].id, 'replacement');
        else assert.equal(saved, null);
        assert.equal(recovery.hasOffer(id), false);
        assert.equal(message.edit.mock.callCount(), 1);
    });
}

test('stop during resume deferReply cancels before creating a session and leaves the offer available', async t => {
    const { id, client, click, deferReply, member } = await fixture(t, true);
    await recovery.start(client);
    const create = t.mock.method(queues, 'createQueue');
    const join = t.mock.method(queues, 'joinChannel', async () => null);
    const release = Promise.withResolvers<void>();
    deferReply.mock.mockImplementationOnce(() => release.promise);
    const resuming = click();
    const stop = capturePlaybackControl(id, member as unknown as GuildMember);
    const result = stop(true, null);
    release.resolve();
    await resuming;
    assert.equal(result.cancelled, true);
    assert.equal(create.mock.callCount(), 0);
    assert.equal(join.mock.callCount(), 0);
    assert.equal(recovery.hasOffer(id), true);
    await click();
    assert.equal(join.mock.callCount(), 1);
    assert.equal(capturePlaybackControl(id, member as unknown as GuildMember)(true, null).cancelled, false);
});

test('stop captured before session creation recognizes the queue created by resume during its wait', async t => {
    const { id, client, click, member } = await fixture(t, true);
    await recovery.start(client);
    const joining = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.mock.method(queues, 'joinChannel', async () => {
        joining.resolve();
        await release.promise;
        return {};
    });
    const play = t.mock.method(queues, 'playNext', async () => ({ status: 'started' }));
    const resuming = click();
    const stop = capturePlaybackControl(id, member as unknown as GuildMember);
    await joining.promise;
    const created = queues.getQueue(id);
    const result = stop(false, null);
    release.resolve();
    await resuming;
    assert.ok(created);
    assert.equal(result.queue, created);
    assert.equal(queues.hasQueue(id), false);
    assert.equal(play.mock.callCount(), 0);
});

test('a rejected deferReply releases the pending command and allows a new click', async t => {
    const { id, client, click, deferReply, member } = await fixture(t, true);
    await recovery.start(client);
    deferReply.mock.mockImplementationOnce(async () => { throw new Error('expired interaction'); });
    await assert.rejects(click(), /expired interaction/);
    assert.equal(capturePlaybackControl(id, member as unknown as GuildMember)(true, null).cancelled, false);
    const join = t.mock.method(queues, 'joinChannel', async () => null);
    await click();
    assert.equal(join.mock.callCount(), 1);
});

for (const count of [1, 10, 100]) {
    test(`disabled recovery does no work after cleanup for ${count} individual additions`, async t => {
        const { id, create, client, flush } = await fixture(t, false);
        const file = join(directory, id, 'queue-recovery.json');
        const deletions = () => unlink.mock.calls.filter(call => call.arguments[0] === file).length;
        await recovery.start(client);
        assert.equal(deletions(), 1);
        assert.equal(await store.load(id), null);

        const queue = create();
        const copies = t.mock.fn(queue.tracks[Symbol.iterator].bind(queue.tracks));
        queue.tracks[Symbol.iterator] = copies;
        const timers = t.mock.method(globalThis, 'setTimeout');
        const saves = t.mock.method(store, 'save');
        let visits = 0;
        for (let i = 0; i < count; i++) {
            // Validation reads the provider exactly once per visited source track.
            const item = { ...track(), get provider() { visits++; return 'youtube' as const; } };
            assert.equal(queues.addTrack(id, item), 1);
        }
        mock.timers.tick(500);
        await flush();
        const counters = { copies: copies.mock.callCount(), visits,
            debounce: timers.mock.calls.filter(call => call.arguments[1] === 500).length,
            saves: saves.mock.callCount(), unlinks: deletions() - 1 };
        t.diagnostic(JSON.stringify(counters));
        assert.deepEqual(counters, { copies: 0, visits: 0, debounce: 0, saves: 0, unlinks: 0 });
        queues.deleteQueue(id, false);
        await flush();
        assert.equal(saves.mock.callCount(), 0);
    });
}

test('a cached opt-out skips copies even before startup reaches this guild', async t => {
    const { id, client, create } = await fixture(t, false);
    const save = t.mock.method(store, 'save');
    const queue = create();
    const copies = t.mock.fn(queue.tracks[Symbol.iterator].bind(queue.tracks));
    queue.tracks[Symbol.iterator] = copies;
    queues.addTrack(id, track());
    queues.addTrack(id, track());
    await recovery.start(client);
    assert.equal(copies.mock.callCount(), 0);
    assert.equal(recovery['timers'].has(id), false);
    assert.equal(save.mock.callCount(), 1);
    assert.equal(await store.load(id), null);
});

test('a live disconnect saves the current track and upcoming tracks for confirmation', async t => {
    const { id, client, create, click, flush } = await fixture(t, true);
    await store.save(id, null);
    await recovery.start(client);
    create().currentTrack = track('first_track');
    queues.addTrack(id, track('secondtrack'));
    queues.deleteQueue(id, false);
    await flush();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(recovery.hasOffer(id), true);
    const original = await store.load(id);
    assert.deepEqual(original?.tracks.map(item => item.id), ['first_track', 'secondtrack']);
    t.mock.method(queues, 'joinChannel', async () => null);
    await click();
    await flush();
    assert.equal(recovery.hasOffer(id), true);
    assert.deepEqual(await store.load(id), original);
});

for (const failure of ['null', 'throw']) {
    test(`failed voice join (${failure}) keeps the original offer and allows one retry`, async t => {
        const { id, client, click, flush, message, send } = await fixture(t, true);
        const original = await store.load(id);
        await recovery.start(client);
        const disconnected = t.mock.fn();
        queues.once('queueDisconnecting', disconnected);
        const join = t.mock.method(queues, 'joinChannel', async () => ({}));
        join.mock.mockImplementationOnce(async () => {
            if (failure === 'throw') throw new Error('voice unavailable');
            return null;
        });
        const play = t.mock.method(queues, 'playNext', async () => ({ status: 'started' }));
        await click();
        await flush();
        assert.equal(disconnected.mock.callCount(), 1);
        assert.equal(queues.hasQueue(id), false);
        assert.equal(play.mock.callCount(), 0);
        assert.deepEqual(await store.load(id), original);
        assert.equal(recovery.hasOffer(id), true);
        assert.equal(send.mock.callCount(), 1);
        assert.equal(message.edit.mock.callCount(), 0);

        await Promise.all([click(), click()]);
        await click();
        assert.equal(join.mock.callCount(), 2);
        assert.equal(play.mock.callCount(), 1);
        assert.deepEqual(queues.getQueue(id)?.tracks, original?.tracks);
        assert.equal(recovery.hasOffer(id), false);
        assert.equal(message.edit.mock.callCount(), 1);
    });
}

for (const [locale, continued, expected] of [
    ['fr', true, /première piste a échoué.*lecture a repris/],
    ['en', true, /first track failed.*Playback resumed/],
    ['fr', false, /Impossible de lancer la lecture/],
] as const) {
    test(`recovery reports an actual fallback after first track failure (${locale}, continued=${continued})`, async t => {
        const { client, click, editReply } = await fixture(t, true);
        await recovery.start(client);
        t.mock.method(queues, 'joinChannel', async () => ({}));
        t.mock.method(queues, 'playNext', async () => ({
            status: 'failed', track: track(), code: 'resource_failed', retryable: true,
            continuedWith: continued ? track('secondtrack') : undefined,
        }));
        await click('resume', locale);
        assert.match(editReply.mock.calls[0].arguments[0], expected);
    });
}

test('involuntary disconnect during a join preserves the offer until an explicit discard', async t => {
    const { id, client, click, flush } = await fixture(t, true);
    await recovery.start(client);
    const original = await store.load(id);
    const join = t.mock.method(queues, 'joinChannel', async () => {
        queues.deleteQueue(id, false);
        return null;
    });
    await click();
    await flush();
    assert.deepEqual(await store.load(id), original);
    assert.equal(recovery.hasOffer(id), true);
    await click('discard');
    assert.equal(join.mock.callCount(), 1);
    assert.equal(await store.load(id), null);
    assert.equal(recovery.hasOffer(id), false);
});

test('retry keeps the original deadline and cannot finish joining after it', async t => {
    const { id, client, click, message } = await fixture(t, true, RECOVERY_TTL - 100);
    await recovery.start(client);
    const join = t.mock.method(queues, 'joinChannel', async () => {
        mock.timers.tick(1);
        return {};
    });
    join.mock.mockImplementationOnce(async () => null);
    const play = t.mock.method(queues, 'playNext', async () => ({ status: 'started' }));
    await click();
    mock.timers.tick(99);
    assert.equal(recovery.hasOffer(id), true);
    assert.ok(await store.load(id));
    await click();
    await click();
    assert.equal(message.edit.mock.callCount(), 1);
    assert.equal(join.mock.callCount(), 2);
    assert.equal(play.mock.callCount(), 0);
    assert.equal(recovery.hasOffer(id), false);
    assert.equal(queues.hasQueue(id), false);
    assert.equal(await store.load(id), null);
});

test('a failed attempt does not authorize later clicks or bypass a voice membership change', async t => {
    const { id, client, click, member } = await fixture(t, true);
    await recovery.start(client);
    const original = await store.load(id);
    const join = t.mock.method(queues, 'joinChannel', async () => {
        member.voice.channelId = 'elsewhere';
        return {};
    });
    join.mock.mockImplementationOnce(async () => null);
    const play = t.mock.method(queues, 'playNext', async () => ({ status: 'started' }));
    await click();
    await click();
    await click('discard');
    await click();
    assert.equal(join.mock.callCount(), 2);
    assert.equal(play.mock.callCount(), 0);
    assert.equal(queues.hasQueue(id), false);
    assert.deepEqual(await store.load(id), original);
    assert.equal(recovery.hasOffer(id), true);
});

for (const interruption of ['leave', 'stop', 'replace', 'add', 'disable']) {
    test(`recovery never overwrites a concurrent ${interruption}`, async t => {
        const { id, create, client, click, flush } = await fixture(t, true);
        await recovery.start(client);
        const join = t.mock.method(queues, 'joinChannel', async () => {
            if (interruption === 'leave' || interruption === 'replace') queues.deleteQueue(id, true);
            if (interruption === 'replace') create();
            if (interruption === 'replace' || interruption === 'add') queues.addTrack(id, track('replacement'));
            if (interruption === 'stop') {
                queues.stop(id);
                mock.timers.tick(1_000); // The kept connection is idle again when the join completes.
            }
            if (interruption === 'disable') {
                await settings.updateSettings(id, { queueRecoveryEnabled: false });
                await recovery.settingsChanged(id);
            }
            return {};
        });
        const play = t.mock.method(queues, 'playNext', async () => ({ status: 'started' }));
        await click();
        await click();
        await flush();
        assert.equal(join.mock.callCount(), 1);
        assert.equal(play.mock.callCount(), 0);
        assert.equal(recovery.hasOffer(id), false);
        if (interruption === 'replace' || interruption === 'add') {
            assert.deepEqual(queues.getQueue(id)?.tracks.map(item => item.id), ['replacement']);
            assert.deepEqual((await store.load(id))?.tracks.map(item => item.id), ['replacement']);
        } else {
            assert.equal(queues.hasQueue(id), interruption === 'stop');
            assert.equal(await store.load(id), null);
        }
    });
}

test('disabled cleanup retries after an I/O failure, then skips further events', async t => {
    const { id, client, create } = await fixture(t, false);
    const save = t.mock.method(store, 'save');
    save.mock.mockImplementationOnce(async () => { throw new Error('unlink failed'); });
    await recovery.start(client);
    assert.ok(await store.load(id));
    create();
    queues.addTrack(id, track());
    await recovery['writes'].get(id);
    assert.equal(await store.load(id), null);
    queues.addTrack(id, track());
    assert.equal(save.mock.callCount(), 2);
    assert.equal(recovery['timers'].has(id), false);
});

test('changes during settings load survive startup and are saved together after 500 ms', async t => {
    const { id, client, create } = await fixture(t, false);
    await recovery.start(client);
    await settings.updateSettings(id, { queueRecoveryEnabled: true });
    await settings.flushAll();
    settings.clearCache(id);
    const save = t.mock.method(store, 'save');
    const startup = recovery.start(client);
    create();
    queues.addTrack(id, track('first_track'));
    queues.addTrack(id, track('secondtrack'));
    await startup;
    assert.equal(recovery.hasOffer(id), false);
    mock.timers.tick(499);
    assert.equal(save.mock.callCount(), 0);
    mock.timers.tick(1);
    await recovery['writes'].get(id);
    assert.equal(save.mock.callCount(), 1);
    assert.deepEqual((await store.load(id))?.tracks.map(item => item.id), ['first_track', 'secondtrack']);
});

test('a late empty startup read cannot erase a newer save', async t => {
    const { id, client, create, flush } = await fixture(t, true);
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const load = t.mock.method(store, 'load');
    load.mock.mockImplementationOnce(async () => {
        reading.resolve();
        await release.promise;
        return null;
    });
    const startup = recovery.start(client);
    await reading.promise;
    create();
    queues.addTrack(id, track('replacement'));
    await flush();
    release.resolve();
    await startup;
    assert.deepEqual((await store.load(id))?.tracks.map(item => item.id), ['replacement']);
});

test('disabling waits for an older write before deleting the file and allows re-enabling', async t => {
    const { id, client, create, flush } = await fixture(t, true);
    await recovery.start(client);
    create();
    queues.addTrack(id, track());
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = store.save.bind(store);
    const save = t.mock.method(store, 'save');
    save.mock.mockImplementationOnce(async (guildId: string, snapshot: QueueSnapshot | null) => {
        writing.resolve();
        await release.promise;
        await original(guildId, snapshot);
    });
    const first = flush();
    await writing.promise;
    await settings.updateSettings(id, { queueRecoveryEnabled: false });
    const disabled = recovery.settingsChanged(id);
    queues.addTrack(id, track('secondtrack'));
    assert.equal(save.mock.callCount(), 1);
    release.resolve();
    await Promise.all([first, disabled]);
    assert.deepEqual(save.mock.calls.map(call => call.arguments[1] === null), [false, true]);
    assert.equal(await store.load(id), null);
    mock.timers.tick(500);
    await recovery['writes'].get(id);
    assert.equal(save.mock.callCount(), 2);

    await settings.updateSettings(id, { queueRecoveryEnabled: true });
    await recovery.settingsChanged(id);
    assert.deepEqual((await store.load(id))?.tracks.map(item => item.id), ['abcdefghijk', 'secondtrack']);
});

test('disconnect during real playNext keeps the original deadline and the same retry button', async t => {
    const { id, client, click, flush, message, send, editReply } = await fixture(t, true, RECOVERY_TTL - 5_000);
    const original = await store.load(id);
    await recovery.start(client);
    const join = t.mock.method(queues, 'joinChannel', async (queue: GuildQueue) => {
        queue.connection = readyConnection();
        return queue.connection;
    });
    const began = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    t.mock.method(audioWrapper, 'createResource', async () => {
        began.resolve();
        await finish.promise;
        return null;
    });
    const resuming = click();
    await began.promise;
    assert.equal(queues.getQueue(id)?.playback, 'starting');
    mock.timers.tick(1_000);
    await flush();
    const during = await store.load(id);
    await click('discard');
    queues.deleteQueue(id, false);
    await flush();
    finish.resolve();
    await resuming;
    assert.deepEqual(during, original);
    assert.deepEqual(await store.load(id), original);
    assert.equal(recovery.hasOffer(id), true);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(message.edit.mock.callCount(), 0);
    assert.match(editReply.mock.calls[0].arguments[0], /réessayer/);
    join.mock.mockImplementationOnce(async () => null);
    await click();
    assert.equal(join.mock.callCount(), 2);
    mock.timers.tick(4_000);
    assert.equal(recovery.hasOffer(id), false);
    assert.equal(await store.load(id), null);
});

test('a disconnect after Playing can offer the new queue while the button is still busy', async t => {
    const { id, client, click, flush, send } = await fixture(t, true);
    await recovery.start(client);
    t.mock.method(queues, 'joinChannel', async () => ({}));
    t.mock.method(queues, 'playNext', async () => {
        const queue = queues.getQueue(id)!;
        queue.currentTrack = queue.tracks.shift()!;
        queue.playback = 'playing';
        queues.emit('trackStart', queue);
        queues.deleteQueue(id, false);
        await flush();
        await new Promise(resolve => setImmediate(resolve));
        return { status: 'started', track: queue.currentTrack };
    });
    await click();
    assert.equal(send.mock.callCount(), 2);
    assert.equal(recovery.hasOffer(id), true);
    assert.equal((await store.load(id))?.updatedAt, Date.now());
});

test('leave retries a failed deletion without another event or a resurrected offer on restart', async t => {
    const { id, client, click } = await fixture(t, true);
    await recovery.start(client);
    const save = t.mock.method(store, 'save');
    save.mock.mockImplementationOnce(async () => { throw new Error('one-off unlink failure'); });
    t.mock.method(queues, 'joinChannel', async () => {
        queues.deleteQueue(id, true);
        await recovery['writes'].get(id)?.catch(() => {});
        return null;
    });
    await click();
    mock.timers.tick(10_000);
    await recovery['writes'].get(id);
    const { QueueRecoveryManager } = await import('../src/services/QueueRecoveryManager.js');
    const restarted = new QueueRecoveryManager(false);
    await restarted.start(client);
    assert.equal(restarted.hasOffer(id), false);
    assert.equal(save.mock.callCount(), 2);
    assert.equal(recovery['pending'].has(id), false);
    assert.equal(recovery['timers'].has(id), false);
});

test('a delayed enable notification preserves a newer disconnect and its offer', async t => {
    const { id, client, create, flush } = await fixture(t, false);
    await recovery.start(client);
    create().currentTrack = track();
    await settings.updateSettings(id, { queueRecoveryEnabled: true });
    queues.deleteQueue(id, false);
    await flush();
    await new Promise(resolve => setImmediate(resolve));
    const saved = await store.load(id);
    assert.ok(saved);
    assert.equal(recovery.hasOffer(id), true);
    await recovery.settingsChanged(id);
    assert.deepEqual(await store.load(id), saved);
    assert.equal(recovery.hasOffer(id), true);
});

for (const adoption of ['unused', 'added', 'replaced', 'stopped']) {
    test(`disable and re-enable during join cleans up only an unused session (${adoption})`, async t => {
        const { id, client, create, click, flush } = await fixture(t, true);
        await recovery.start(client);
        const destroy = t.mock.fn();
        t.mock.method(queues, 'joinChannel', async (queue: GuildQueue) => {
            await settings.updateSettings(id, { queueRecoveryEnabled: false });
            await recovery.settingsChanged(id);
            if (adoption === 'added') queues.addTrack(id, track('replacement'));
            if (adoption === 'replaced') {
                queues.deleteQueue(id, true);
                create();
            }
            if (adoption === 'stopped') queues.stop(id);
            await settings.updateSettings(id, { queueRecoveryEnabled: true });
            await recovery.settingsChanged(id);
            queue.connection = readyConnection(destroy);
            return queue.connection;
        });
        const play = t.mock.method(queues, 'playNext', async () => ({ status: 'started' }));
        await click();
        await flush();
        assert.equal(play.mock.callCount(), 0);
        assert.equal(recovery.hasOffer(id), false);
        assert.equal(queues.hasQueue(id), adoption !== 'unused');
        assert.equal(destroy.mock.callCount(), adoption === 'unused' ? 1 : 0);
        assert.deepEqual((await store.load(id))?.tracks.map(item => item.id),
            adoption === 'added' ? ['replacement'] : undefined);
    });
}

for (const interruption of ['stop', 'leave', 'add', 'replace', 'disable', 'expire', 'exhaust', 'throw', 'skip']) {
    test(`unconfirmed playback respects a concurrent ${interruption}`, async t => {
        const { id, client, create, click, flush } = await fixture(t, true, RECOVERY_TTL - 5_000);
        await recovery.start(client);
        const original = await store.load(id);
        t.mock.method(queues, 'joinChannel', async (queue: GuildQueue) => {
            queue.connection = readyConnection();
            queue.player = { stop: () => true } as GuildQueue['player'];
            return queue.connection;
        });
        t.mock.method(audioWrapper, 'clearFromCache', () => {});
        const prepare = t.mock.method(audioWrapper, 'createResource', async () => null);
        prepare.mock.mockImplementationOnce(async () => {
            if (interruption === 'stop') queues.stop(id);
            if (interruption === 'leave' || interruption === 'replace') queues.deleteQueue(id, true);
            if (interruption === 'replace') create();
            if (interruption === 'add' || interruption === 'replace') {
                queues.addTrack(id, track('replacement'));
                throw new Error('interrupted preparation');
            }
            if (interruption === 'disable') {
                await settings.updateSettings(id, { queueRecoveryEnabled: false });
                await recovery.settingsChanged(id);
            }
            if (interruption === 'expire') mock.timers.tick(5_000);
            if (interruption === 'throw') throw new Error('audio offline');
            if (interruption === 'skip') {
                // Keep the new playNext pending so the stale one has to yield ownership.
                t.mock.method(queues, 'playNext', async () => ({ status: 'queue_empty' }));
                assert.equal(queues.skip(id), true);
            }
            return null;
        });
        await click();
        await flush();
        const retryable = interruption === 'exhaust' || interruption === 'throw';
        assert.equal(recovery.hasOffer(id), retryable);
        assert.equal(queues.hasQueue(id), ['stop', 'add', 'replace', 'skip'].includes(interruption));
        const saved = await store.load(id);
        if (retryable) assert.deepEqual(saved, original);
        else if (interruption === 'skip') assert.deepEqual(saved?.tracks.map(item => item.id), ['secondtrack']);
        else if (interruption === 'replace' || interruption === 'add') {
            assert.equal(queues.getQueue(id)?.tracks.at(-1)?.id, 'replacement');
            assert.equal(saved?.tracks.at(-1)?.id, 'replacement');
        } else assert.equal(saved, null);
    });
}

for (const superseded of [false, true]) {
    test(`cleanup retries are bounded and apply only to the same revision (superseded=${superseded})`, async t => {
        const { id, client, create, flush } = await fixture(t, true);
        await recovery.start(client);
        create();
        const original = store.save.bind(store);
        const save = t.mock.method(store, 'save', async (guildId: string, snapshot: QueueSnapshot | null) => {
            if (!snapshot) throw new Error('persistent unlink failure');
            await original(guildId, snapshot);
        });
        queues.deleteQueue(id, true);
        await recovery['writes'].get(id)?.catch(() => {});
        if (superseded) {
            create();
            queues.addTrack(id, track('replacement'));
            await flush();
        }
        for (let i = 0; i < 6; i++) {
            mock.timers.tick(10_000);
            await recovery['writes'].get(id)?.catch(() => {});
        }
        assert.equal(save.mock.callCount(), superseded ? 2 : 3);
        assert.equal(recovery['timers'].has(id), false);
        if (superseded) assert.equal((await store.load(id))?.tracks[0].id, 'replacement');
        save.mock.restore();
    });
}

test('a disconnect offers its saved queue once the automatic write retry succeeds', async t => {
    const { id, client, create, send } = await fixture(t, true);
    await store.save(id, null);
    await recovery.start(client);
    create().currentTrack = track();
    const disconnectedAt = Date.now();
    const save = t.mock.method(store, 'save');
    save.mock.mockImplementationOnce(async () => { throw new Error('one-off save failure'); });
    queues.deleteQueue(id, false);
    await recovery['writes'].get(id)?.catch(() => {});
    mock.timers.tick(10_000);
    await recovery['writes'].get(id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await store.load(id))?.updatedAt, disconnectedAt);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(recovery.hasOffer(id), true);
});

test('a session replaced during tracksAdded cannot be started by the old button', async t => {
    const { id, client, create, click, flush } = await fixture(t, true);
    await recovery.start(client);
    t.mock.method(queues, 'joinChannel', async () => ({}));
    const play = t.mock.method(queues, 'playNext', async () => ({ status: 'started' }));
    queues.once('tracksAdded', () => {
        queues.deleteQueue(id, true);
        create();
        queues.addTrack(id, track('replacement'));
    });
    await click();
    await flush();
    assert.equal(play.mock.callCount(), 0);
    assert.deepEqual((await store.load(id))?.tracks.map(item => item.id), ['replacement']);
});

// Last: shutdown closes the subscribed singleton.
test('shutdown flushes active changes before debounce, preserves a pending resume and skips disabled queues', async t => {
    const active = await fixture(t, true);
    const disabled = await fixture(t, false);
    const restoring = await fixture(t, true);
    const sending = await fixture(t, true);
    const idle = await fixture(t, true);
    for (const guild of [active, disabled, restoring, idle]) await recovery.start(guild.client);
    const idleSnapshot = await store.load(idle.id);
    idle.create().connection = readyConnection();
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    sending.send.mock.mockImplementationOnce(async () => {
        blocked.resolve();
        await release.promise;
        return sending.message;
    });
    const startup = recovery.start(sending.client);
    await blocked.promise;
    sending.create().currentTrack = track('replacement');
    queues.deleteQueue(sending.id, false);
    await sending.flush();
    const original = await store.load(restoring.id);
    const save = t.mock.method(store, 'save');
    active.create();
    queues.addTrack(active.id, track());
    const queue = disabled.create();
    queues.addTrack(disabled.id, track());
    const copies = t.mock.fn(queue.tracks[Symbol.iterator].bind(queue.tracks));
    queue.tracks[Symbol.iterator] = copies;
    t.mock.method(queues, 'joinChannel', async () => {
        await recovery.shutdown();
        return {};
    });
    const play = t.mock.method(queues, 'playNext', async () => ({ status: 'started' }));
    await restoring.click();
    release.resolve();
    await startup;
    assert.equal(sending.message.delete.mock.callCount(), 1);
    assert.equal(sending.send.mock.callCount(), 1);
    assert.equal(recovery.hasOffer(sending.id), false);
    assert.equal((await store.load(sending.id))?.tracks[0].id, 'replacement');
    assert.equal(play.mock.callCount(), 0);
    assert.equal(copies.mock.callCount(), 0);
    assert.equal(save.mock.calls.some(call => call.arguments[0] === disabled.id), false);
    assert.deepEqual((await store.load(active.id))?.tracks.map(item => item.id), ['abcdefghijk']);
    assert.deepEqual(await store.load(restoring.id), original);
    assert.deepEqual(await store.load(idle.id), idleSnapshot);
    assert.equal(recovery['timers'].size, 0);
});
