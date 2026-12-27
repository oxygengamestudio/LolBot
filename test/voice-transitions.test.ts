import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, mock, test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
    AudioPlayerStatus, createAudioResource, StreamType, VoiceConnectionStatus,
    type AudioResource, type VoiceConnection,
} from '@discordjs/voice';
import type { TextChannel, VoiceChannel, VoiceState } from 'discord.js';
import type { Track } from '../src/types/index.js';

const root = await mkdtemp(join(tmpdir(), 'lolbot-voice-'));
Object.assign(process.env, {
    DATA_DIR: root, CACHE_DIR: join(root, 'cache'), GUILDS_DIR: join(root, 'guilds'),
    // Binary probes can only see nonexistent local paths.
    FFMPEG_PATH: join(root, 'ffmpeg'), YTDLP_PATH: join(root, 'yt-dlp'), YTDLP_AUTO_DOWNLOAD: 'false',
});
const { queueManager: manager } = await import('../src/services/QueueManager.js');
const { guildSettingsManager: settings } = await import('../src/services/GuildSettingsManager.js');
const { audioWrapper: audio } = await import('../src/audio/AudioWrapper.js');
const { mediaCacheManager } = await import('../src/audio/MediaCacheManager.js');
const { incidentJournal } = await import('../src/services/IncidentJournal.js');

mock.method(settings, 'getSettings', async (id: string) => ({ ...settings.getDefaults(id), stayConnected: true }));
mock.method(audio, 'warmTrack', async () => {});
mock.method(audio, 'preloadTracks', async () => {});
mock.method(audio, 'cleanupGuildTemp', async () => {});
mock.method(mediaCacheManager, 'clearUnused', () => {});
// A close without an error may have to wait for the startup watchdog.
const originalTimeout = manager['playbackStartTimeoutMs'];
Object.assign(manager, { playbackStartTimeoutMs: 150 });
after(async () => {
    Object.assign(manager, { playbackStartTimeoutMs: originalTimeout });
    await incidentJournal.flush();
    mock.restoreAll();
    await rm(root, { force: true, recursive: true });
});

function connection(): VoiceConnection {
    const events = new EventEmitter();
    return Object.assign(events, {
        state: { status: VoiceConnectionStatus.Ready },
        subscribe: () => ({}),
        destroy() {
            this.state.status = VoiceConnectionStatus.Destroyed;
            events.emit(VoiceConnectionStatus.Destroyed);
        },
    }) as unknown as VoiceConnection;
}

function track(id: string): Track {
    return { id, title: id, url: '', thumbnail: '', duration: 180, requestedBy: 'DJ', requestedById: '1' };
}

type Source = { trackId: string; startSeconds: number; volume: number; stream: PassThrough };
const silence = Buffer.from([0xf8, 0xff, 0xfe]);
function supply({ stream }: Source) {
    for (let i = 0; i < 16; i++) stream.write(silence);
}

const streamBudget = 8;
let guild = 0;
function fixture(t: TestContext, options: {
    prepare?: (source: Source) => Promise<void>;
    buffer?: (source: Source) => void;
} = {}) {
    const id = 'voice-' + ++guild;
    const queue = manager.createQueue(id, {} as TextChannel, {} as VoiceChannel);
    const original = connection();
    queue.connection = original;
    manager['attachConnectionListeners'](queue, original);
    manager['ensurePlayer'](queue);
    const player = queue.player!;
    const a = track('A');
    const b = track('B');
    queue.tracks.push(a, b);

    const sources: Source[] = [];
    const joinVoice = t.mock.method(manager, 'joinChannel', async () => queue.connection);
    t.mock.method(audio, 'createResource', async (
        _id: string, item: Track, startSeconds = 0, _sponsor = false, volume = 100
    ) => {
        if (sources.length >= streamBudget) throw new Error('Unbounded audio restarts');
        const stream = new PassThrough({ objectMode: true });
        const source = { trackId: item.id, startSeconds, volume, stream };
        sources.push(source);
        await options.prepare?.(source);
        const resource = createAudioResource(stream, {
            inputType: StreamType.Opus, silencePaddingFrames: 0,
            metadata: { ...source, teardown: () => stream.destroy() },
        });
        // At unity gain the source bypasses PCM. Model the gain control only for a rebuilt source.
        if (volume !== 100) Object.assign(resource, {
            volume: { volume: volume / 100, setVolume(value: number) { this.volume = value; } },
        });
        return resource;
    });

    player.on(AudioPlayerStatus.Buffering, (_, state) => {
        const source = state.resource.metadata as Source;
        queueMicrotask(() => (options.buffer ?? supply)(source));
    });

    async function settle() {
        // Let stream events and any successor transitions finish before inspecting the queue.
        const runtime = manager['runtime'](id);
        do {
            await runtime.transitionLock;
            await setImmediate();
        } while (runtime.transitionLock);
    }

    t.after(async () => {
        if (manager.hasQueue(id)) manager.deleteQueue(id, true);
        player.stop(true);
        for (const { stream } of sources) stream.destroy();
        await setImmediate();
    });

    function active(status: AudioPlayerStatus.Playing | AudioPlayerStatus.Paused, item = a): AudioResource {
        assert.ok(manager.getQueue(id) === queue, 'queue was deleted');
        assert.equal(queue.currentTrack, item);
        assert.equal(queue.playback, status);
        const state = player.state;
        assert.equal(state.status, status);
        assert.equal((state.resource.metadata as Source).trackId, item.id);
        return state.resource;
    }

    async function start(seconds = 0) {
        assert.equal((await manager.playNext(id)).status, 'started');
        const resource = active(AudioPlayerStatus.Playing);
        queue.startedAt = Date.now() - seconds * 1000;
        resource.playbackDuration = seconds * 1000;
        return resource;
    }

    return { id, queue, player, original, joinVoice, b, sources, start, active, settle };
}

const limits = { timeout: 2500 };

for (const trigger of ['destroyed', 'voice state'] as const) {
    test(`late voice recovery for A cannot delete B playing on the restored connection (${trigger})`, limits, async t => {
        const { id, queue, original, joinVoice, b, start, active, settle } = fixture(t);
        const first = await start(180);
        const joined = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const restored = connection();
        joinVoice.mock.mockImplementation(async () => {
            queue.connection = restored;
            joined.resolve();
            await finish.promise;
            return restored;
        });
        if (trigger === 'destroyed') original.destroy();
        else {
            queue.voiceChannel = { id: 'target' } as VoiceChannel;
            const bot = { id: 'self', guild: { id }, client: { user: { id: 'self' } } };
            manager.handleVoiceStateChange({ ...bot, channelId: 'target' } as VoiceState, { ...bot, channelId: null } as VoiceState);
        }
        try {
            await joined.promise;
            const next = once(manager, 'trackStart', { signal: t.signal });
            first.playStream.destroy();
            await next;
            active(AudioPlayerStatus.Playing, b);
        } finally {
            finish.resolve();
        }
        await manager['runtime'](id).reconnectAttempt?.promise;
        await settle();
        active(AudioPlayerStatus.Playing, b);
        assert.ok(queue.connection === restored);
        assert.equal(restored.state.status, VoiceConnectionStatus.Ready);
    });
}

for (const failure of ['error', 'close']) {
    test('paused seek restores A once at 12s and keeps B after buffering ' + failure, limits, async t => {
        const { id, queue, b, sources, start, active, settle } = fixture(t, {
            buffer(source) {
                if (source.startSeconds !== 35) return supply(source);
                source.stream.destroy(failure === 'error' ? new Error('broken seek') : undefined);
            },
        });
        await start(12);
        assert.ok(manager.pause(id));
        assert.equal(await manager.seekTo(id, 35), false);
        await settle();
        assert.deepEqual(sources.slice(1).map(s => [s.trackId, s.startSeconds]), [['A', 35], ['A', 12]]);
        active(AudioPlayerStatus.Paused);
        assert.equal(manager.getCurrentTime(id), 12);
        assert.equal(queue.pauseReason, 'user');
        assert.deepEqual(queue.tracks, [b]);
    });
}

test('mute requested during a seek cannot rewind the confirmed 35s to 12s', limits, async t => {
    const preparing = Promise.withResolvers<void>();
    const releaseSeek = Promise.withResolvers<void>();
    const releaseOldMute = Promise.withResolvers<void>();
    const { id, start, active, settle } = fixture(t, {
        async prepare(source) {
            if (source.startSeconds === 35 && source.volume === 100) {
                preparing.resolve();
                await releaseSeek.promise;
            }
            if (source.startSeconds === 12 && source.volume === 0) await releaseOldMute.promise;
        },
    });
    const first = await start(12);
    assert.equal(first.volume, undefined);
    const seek = manager.seekTo(id, 35);
    try {
        await preparing.promise;
        manager.setVolume(id, 0);
        releaseSeek.resolve();
        assert.equal(await seek, true);
        assert.equal(manager.getCurrentTime(id), 35);
    } finally {
        releaseSeek.resolve();
        releaseOldMute.resolve();
    }
    await settle();
    const muted = active(AudioPlayerStatus.Playing);
    assert.equal((muted.metadata as Source).startSeconds, 35);
    assert.equal(muted.volume?.volume, 0);
});

for (const outcome of ['confirmed', 'user pause', 'failed preparation'] as const) {
    test(`Opus gain changes freeze position until the replacement is ready (${outcome})`, limits, async t => {
        const preparing = Promise.withResolvers<void>();
        const ready = Promise.withResolvers<void>();
        const { id, queue, player, start, active, settle } = fixture(t, {
            async prepare(source) {
                if (source.volume !== 50) return;
                preparing.resolve();
                await ready.promise;
                if (outcome === 'failed preparation') throw new Error('test source unavailable');
            },
        });
        const original = await start(30);
        const at = Date.now();
        const now = t.mock.method(Date, 'now', () => at);
        const changing = manager.setVolume(id, 50);
        try {
            await preparing.promise;
            now.mock.mockImplementation(() => at + 3_000);
            assert.equal(player.state.status, AudioPlayerStatus.Paused);
            assert.equal(manager.getCurrentTime(id), 30);
            if (outcome === 'user pause') assert.equal(manager.pause(id), true);
        } finally {
            ready.resolve();
        }
        assert.equal(await changing, outcome !== 'failed preparation');
        await settle();
        const resource = active(outcome === 'confirmed' ? AudioPlayerStatus.Playing : AudioPlayerStatus.Paused);
        assert.equal(manager.getCurrentTime(id), 30);
        if (outcome === 'failed preparation') {
            assert.equal(resource, original);
            assert.equal(queue.pauseReason, 'user');
        } else {
            assert.equal(resource.volume?.volume, 0.5);
            assert.equal((resource.metadata as Source).startSeconds, 30);
        }
    });
}

test('failed Opus volume restarts are bounded and cannot leave playing on an idle player', limits, async t => {
    const { id, queue, player, sources, start, settle } = fixture(t, {
        buffer(source) {
            // A stalled replacement only closes when the manager tears it down.
            if (source.volume !== 0) supply(source);
        },
    });
    queue.tracks.pop(); // No successor can mask an inconsistent end state.
    await start(12);
    const idle = once(player, AudioPlayerStatus.Idle, { signal: t.signal });
    manager.setVolume(id, 0);
    await idle;
    await settle();
    assert.ok(sources.length < streamBudget, 'volume change exhausted the stream budget');
    assert.equal(player.state.status, AudioPlayerStatus.Idle);
    assert.equal(queue.playback, 'idle');
    assert.equal(queue.currentTrack, null);
});

test('mute during initial Opus buffering takes effect on the playing resource', limits, async t => {
    const buffering = Promise.withResolvers<Source>();
    const { id, active, settle } = fixture(t, {
        buffer(source) {
            if (source.volume === 100) buffering.resolve(source);
            else supply(source);
        },
    });
    const started = manager.playNext(id);
    const first = await buffering.promise;
    manager.setVolume(id, 0);
    supply(first);
    assert.equal((await started).status, 'started');
    await settle();
    assert.equal(active(AudioPlayerStatus.Playing).volume?.volume, 0);
});

test('an interrupted old stream cannot recover at 0s over a confirmed seek to 35s', limits, async t => {
    const preparing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { id, player, start, active, settle } = fixture(t, {
        async prepare(source) {
            if (source.startSeconds === 35) {
                preparing.resolve();
                await release.promise;
            }
        },
    });
    const first = await start();
    const seek = manager.seekTo(id, 35);
    try {
        await preparing.promise;
        const idle = once(player, AudioPlayerStatus.Idle, { signal: t.signal });
        first.playStream.destroy();
        await idle;
    } finally {
        release.resolve();
    }
    assert.equal(await seek, true);
    await settle();
    const resource = active(AudioPlayerStatus.Playing);
    assert.equal((resource.metadata as Source).startSeconds, 35);
    assert.equal(manager.getCurrentTime(id), 35);
});
