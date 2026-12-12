import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RemoteControlBridge, readRemoteControlConfig } from '../src/services/RemoteControlBridge.js';
import type { RemoteControlCommand } from '../src/services/RemoteControlService.js';

const guildId = '123456789012345678';
const actorId = '223456789012345678';
const voiceId = '323456789012345678';
const textId = '423456789012345678';
function command(action: RemoteControlCommand['action'], args: RemoteControlCommand['args'] = {}): RemoteControlCommand {
    return { id: 'request', instanceId: 'instance', guildId, actorDiscordId: actorId,
        createdAt: Date.now(), expiresAt: Date.now() + 30_000, action, args, expectedTrackId: 'abcdefghijk' };
}
function fixture(withQueue = true) {
    const flags = { allowed: true, owner: false, policy: true, visible: true, botPermissions: true, fetchFails: false };
    const calls: string[] = [];
    let version = 0;
    const permissions = (member: any) => ({ has: () => member.id === 'bot' ? flags.botPermissions : flags.visible });
    const guild: any = { id: guildId, name: 'Test guild' };
    const voice: any = { id: voiceId, name: 'Voice', type: 2, guild, permissionsFor: permissions };
    const channel: any = { id: textId, name: 'Text', type: 0, guild, permissionsFor: permissions };
    const member: any = { id: actorId, user: { id: actorId }, guild, displayName: 'Tester', voice: { channelId: voiceId } };
    guild.channels = { cache: new Map([[voiceId, voice], [textId, channel]]), fetch: async (id: string) => guild.channels.cache.get(id) };
    guild.members = { me: { id: 'bot' }, fetch: async (request: any) => {
        assert.deepEqual(request, { user: actorId, force: true });
        calls.push('fetch-member');
        if (flags.fetchFails) throw new Error('private fetch error');
        return member;
    } };
    const client: any = { user: { id: 'bot', username: 'LolBot Preview' }, isReady: () => true, ws: { ping: 42 }, guilds: { cache: new Map([[guildId, guild]]) } };
    const track: any = { id: 'abcdefghijk', title: 'Test track', url: 'https://signed.example/secret?token=PRIVATE',
        canonicalUrl: 'https://signed.example/secret?token=PRIVATE', duration: 180, requestedBy: 'Tester', requestedById: actorId,
        thumbnail: 'https://signed.example/private', privateValue: 'PRIVATE', provider: 'youtube' };
    let queue: any = withQueue ? { guildId, voiceChannel: voice, textChannel: channel, currentTrack: track,
        tracks: [], volume: 100, playback: 'playing', pauseReason: null, isManualDisconnect: false } : undefined;
    const settings = { locale: 'fr', volume: 100, stayConnected: true, stayConnectedAlways: false,
        sponsorBlockEnabled: false, queueRecoveryEnabled: false, preferredVoiceChannel: null, token: 'PRIVATE' };
    const queues: any = {
        getQueue: () => queue, getQueueSessionVersion: () => version, getCurrentTime: () => 12,
        pause: () => { calls.push('pause'); return true; }, resume: () => true,
        skip: () => { calls.push('skip'); return true; }, seekTo: async (_id: string, _seconds: number, expected: string) => { calls.push(`seek:${expected}`); return true; },
        setVolume: () => true, clearUpcoming: () => { calls.push('clear'); return 0; }, stop: () => { calls.push('stop'); return true; },
        deleteQueue: () => { calls.push('leave'); queue = undefined; },
        createQueue: () => { calls.push('create'); queue = { guildId, voiceChannel: voice, textChannel: channel, tracks: [], currentTrack: null, playback: 'idle', pauseReason: null }; return queue; },
        joinChannel: async () => { calls.push('join'); return {}; },
        addTrack: (_guild: string, value: unknown) => { calls.push('add'); queue.tracks.push(value); return 1; },
        playNext: async () => { calls.push('play'); return { status: 'started', track }; },
    };
    const youtube: any = { createTrackFromUrl: async () => { calls.push('lookup'); return track; },
        searchWithRanking: async () => [track], createTrackFromSearch: async () => track };
    const services: any = { queues, youtube, soundcloud: { createTrackFromUrl: async () => track },
        settings: { getSettings: async () => settings }, canUseBot: async () => flags.allowed,
        canJoinVoiceChannel: async () => flags.policy, isBotOwner: () => flags.owner,
        deleteNowPlaying: async () => { calls.push('cleanup'); } };
    return { bridge: new RemoteControlBridge(client, services), services, flags, calls, member, client, settings, youtube, queues, track,
        bumpVersion: () => { version += 1; }, get queue() { return queue; } };
}

test('remote playback force-refreshes membership and rejects role, voice, guild and lookup failures', async () => {
    const f = fixture();
    assert.equal(await f.bridge.authorize(command('pause')), true);
    f.flags.allowed = false;
    assert.equal(await f.bridge.authorize(command('pause')), false);
    f.flags.allowed = true;
    f.member.voice.channelId = 'another-channel';
    assert.equal(await f.bridge.authorize(command('pause')), false);
    f.member.voice.channelId = voiceId;
    f.flags.fetchFails = true;
    assert.equal(await f.bridge.authorize(command('pause')), false);
    f.flags.fetchFails = false;
    assert.equal(await f.bridge.authorize({ ...command('pause'), guildId: '923456789012345678' }), false);
    assert.equal(f.calls.includes('pause'), false);
});

test('trusted owner retains remote playback control outside voice without bypassing channel policy', async () => {
    const f = fixture(); f.flags.owner = true; f.member.voice.channelId = null;
    assert.equal(await f.bridge.authorize(command('pause')), true);
    f.flags.policy = false;
    assert.equal(await f.bridge.authorize(command('pause')), false);
});

test('skip and seek require the current track identity immediately before execution', async () => {
    const f = fixture(); const signal = new AbortController().signal;
    for (const action of ['skip', 'seek'] as const) {
        const input = { ...command(action, action === 'seek' ? { seconds: 20 } : {}), expectedTrackId: 'old-track' };
        assert.equal((await f.bridge.execute(input, signal)).code, 'stale_track');
        input.expectedTrackId = f.track.id;
        assert.equal((await f.bridge.execute(input, signal)).ok, true);
    }
    assert.deepEqual(f.calls.filter(call => call === 'skip' || call.startsWith('seek:')), ['skip', 'seek:abcdefghijk']);
});

test('play rejects unsupported URLs before any provider lookup', async () => {
    const f = fixture();
    const output = await f.bridge.execute(command('play', { query: 'https://example.com/private' }), new AbortController().signal);
    assert.equal(output.code, 'invalid_argument');
    assert.equal(f.calls.includes('lookup'), false);
    assert.equal(f.calls.includes('add'), false);
});

for (const revoked of ['role', 'voice', 'policy', 'stop', 'abort'] as const) {
    test(`play revalidates after metadata resolution when ${revoked} changes`, async () => {
        const f = fixture();
        const controller = new AbortController();
        f.youtube.createTrackFromUrl = async () => {
            if (revoked === 'role') f.flags.allowed = false;
            if (revoked === 'voice') f.member.voice.channelId = null;
            if (revoked === 'policy') f.flags.policy = false;
            if (revoked === 'stop') { f.queue.isManualDisconnect = true; f.queue.playback = 'stopping'; }
            if (revoked === 'abort') controller.abort();
            return f.track;
        };
        assert.equal((await f.bridge.execute(command('play', { query: 'https://youtube.com/watch?v=abcdefghijk' }), controller.signal)).ok, false);
        assert.equal(f.calls.includes('add'), false);
    });
}

test('new playback requires visible guild text and bot permissions, then revalidates after join', async () => {
    const f = fixture(false);
    const input = command('play', { query: 'https://youtube.com/watch?v=abcdefghijk', voiceChannelId: voiceId, textChannelId: textId });
    f.flags.visible = false;
    assert.equal(await f.bridge.authorize(input), false);
    f.flags.visible = true; f.flags.botPermissions = false;
    assert.equal(await f.bridge.authorize(input), false);
    f.flags.botPermissions = true;
    f.queues.joinChannel = async () => { f.flags.allowed = false; return {}; };
    assert.equal((await f.bridge.execute(input, new AbortController().signal)).ok, false);
    assert.equal(f.calls.includes('add'), false);
    assert.equal(f.queue, undefined, 'the empty queue created by the denied request is cleaned up');
});

test('a stop during the last post-join policy check cannot enqueue into a superseded session', async () => {
    const f = fixture(false);
    let policyChecks = 0;
    const bridge = new RemoteControlBridge(f.client, { ...f.services, canJoinVoiceChannel: async () => {
        if (++policyChecks === 3) f.bumpVersion();
        return true;
    } });
    const input = command('play', { query: 'https://youtube.com/watch?v=abcdefghijk', voiceChannelId: voiceId, textChannelId: textId });
    assert.equal((await bridge.execute(input, new AbortController().signal)).ok, false);
    assert.equal(f.calls.includes('add'), false);
    assert.equal(f.calls.includes('leave'), false, 'the old request cannot delete a superseding session');
});

test('authorized play starts a fresh queue and stop uses the guild stay-connected setting', async () => {
    const f = fixture(false); const signal = new AbortController().signal;
    const input = command('play', { query: 'https://youtube.com/watch?v=abcdefghijk', voiceChannelId: voiceId, textChannelId: textId });
    assert.equal((await f.bridge.execute(input, signal)).ok, true);
    assert.ok(f.calls.includes('add')); assert.ok(f.calls.includes('play'));
    assert.equal((await f.bridge.execute(command('stop'), signal)).ok, true);
    assert.ok(f.calls.includes('stop')); assert.ok(f.calls.includes('cleanup'));
    f.settings.stayConnected = false;
    assert.equal((await f.bridge.execute(command('stop'), signal)).ok, true);
    assert.ok(f.calls.includes('leave'));
});

test('snapshot exposes catalogue URLs and allowed settings only', async () => {
    const f = fixture();
    const snapshot = await f.bridge.getSnapshot();
    assert.equal(snapshot.name, 'LolBot Preview');
    assert.equal(snapshot.gatewayPingMs, 42);
    assert.equal(snapshot.guilds[0]?.isPlaying, true);
    assert.equal(snapshot.guilds[0]?.isPaused, false);
    f.queue.playback = 'paused';
    const paused = (await f.bridge.getSnapshot()).guilds[0];
    assert.equal(paused?.isPlaying, true);
    assert.equal(paused?.isPaused, true);
    assert.deepEqual(snapshot.guilds[0]?.voiceChannels, [{ id: voiceId, name: 'Voice' }]);
    assert.equal(snapshot.guilds[0]?.currentTrack?.url, 'https://www.youtube.com/watch?v=abcdefghijk');
    assert.equal(JSON.stringify(snapshot).includes('PRIVATE'), false);
    assert.equal(JSON.stringify(snapshot).includes('signed.example'), false);
});

test('a second stop during lookup invalidates play even when the queue was already stopped', async () => {
    const f = fixture();
    f.queue.isManualDisconnect = true;
    f.youtube.createTrackFromUrl = async () => { f.bumpVersion(); return f.track; };
    const output = await f.bridge.execute(command('play', { query: 'https://youtube.com/watch?v=abcdefghijk' }), new AbortController().signal);
    assert.equal(output.ok, false);
    assert.equal(f.calls.includes('add'), false);
    assert.equal(f.queue.isManualDisconnect, true);
});

test('une commande distante ne concurrence pas un démarrage en cours', async () => {
    const f = fixture();
    f.queue.currentTrack = null;
    f.queue.playback = 'starting';
    const input = command('play', { query: 'https://youtube.com/watch?v=abcdefghijk' });
    assert.equal((await f.bridge.execute(input, new AbortController().signal)).ok, true);
    assert.equal(f.calls.includes('add'), true);
    assert.equal(f.calls.includes('play'), false);
});

test('a natural track transition during lookup still allows an authorized queue append', async () => {
    const f = fixture();
    f.youtube.createTrackFromUrl = async () => {
        f.queue.currentTrack = { ...f.track, id: 'nextsong123' };
        return f.track;
    };
    const output = await f.bridge.execute(command('play', { query: 'https://youtube.com/watch?v=abcdefghijk' }), new AbortController().signal);
    assert.equal(output.ok, true);
    assert.equal(f.calls.includes('add'), true);
});

test('runtime bridge config is bounded and environment fields take precedence', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'lolbot-bridge-config-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    assert.deepEqual(await readRemoteControlConfig(directory, {}), { url: undefined, token: undefined, siteToken: undefined });
    await writeFile(join(directory, 'remote-control.json'), JSON.stringify({ url: 'https://panel.example', token: 'stored-test', siteToken: 'site-test' }));
    assert.deepEqual(await readRemoteControlConfig(directory, { REMOTE_CONTROL_TOKEN: 'env-test' }), {
        url: 'https://panel.example', token: 'env-test', siteToken: 'site-test',
    });
    await writeFile(join(directory, 'remote-control.json'), ' '.repeat(8_193));
    assert.deepEqual(await readRemoteControlConfig(directory, {}), { url: undefined, token: undefined, siteToken: undefined });
});
