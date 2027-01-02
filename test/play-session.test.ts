import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { after, mock, test, type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import type { ButtonInteraction, ChatInputCommandInteraction, TextChannel, VoiceChannel } from 'discord.js';
import type { GuildQueue, Track } from '../src/types/index.js';

// Isolate import-time binary probes and background tasks before loading the singletons.
mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true, killed: false,
    });
    queueMicrotask(() => child.emit('close', 0));
    return child;
});
syncBuiltinESMExports();

const { DiscordAPIError, HTTPError, MessageFlags } = await import('discord.js');
const { execute: joinVoice } = await import('../src/commands/join.js');
const { execute: play, handlePlaylistChoice } = await import('../src/commands/play.js');
const { execute: stop } = await import('../src/commands/stop.js');
const { execute: leave } = await import('../src/commands/leave.js');
const { queueManager: queues } = await import('../src/services/QueueManager.js');
const { guildSettingsManager: settings } = await import('../src/services/GuildSettingsManager.js');
const { youtubeService: youtube } = await import('../src/services/YouTubeService.js');
const { config } = await import('../src/config.js');
const { runtimeTelemetry: telemetry } = await import('../src/services/RuntimeTelemetry.js');
const { incidentJournal } = await import('../src/services/IncidentJournal.js');
const { soundCloudService: soundCloud } = await import('../src/services/SoundCloudService.js');
const { audioWrapper: audio } = await import('../src/audio/AudioWrapper.js');
const { mediaCacheManager: cache } = await import('../src/audio/MediaCacheManager.js');
const { t: translate } = await import('../src/utils/i18n.js');

mock.method(settings, 'getSettings', async (id: string) => ({ ...settings.getDefaults(id), stayConnected: true }));
mock.method(settings, 'isLocaleConfigured', async () => true);
mock.method(queues, 'prewarmSource', () => {});
mock.method(queues as any, 'refreshWarmup', () => {});
mock.method(queues as any, 'clearGuildWarmup', () => {});
mock.method(audio, 'cleanupGuildTemp', async () => {});
mock.method(audio, 'clearFromCache', () => {});
mock.method(audio, 'teardownResource', () => {});
mock.method(cache, 'clearUnused', async () => {});

after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
    mock.timers.reset();
});

const user = { id: 'member', tag: 'DJ' };
const voice = { id: 'voice', isVoiceBased: () => true } as VoiceChannel;
const text = { id: 'text' } as TextChannel;
function track(id: string): Track {
    return { id, title: id, url: 'https://youtu.be/' + id, duration: 120, thumbnail: '',
        requestedBy: user.tag, requestedById: user.id };
}

function request(id: string, query = '') {
    const channels = new Map<string, TextChannel | VoiceChannel>([[voice.id, voice], [text.id, text]]);
    const guild = { id, channels: { cache: channels }, members: { fetch: async () => member } };
    const member = { id: user.id, user, displayName: user.tag, guild, roles: { cache: [] }, permissions: { has: () => false },
        voice: { channel: voice, channelId: voice.id } };
    const replies: string[] = [];
    const reply = async ({ content }: { content: string }) => {
        interaction.replied = true;
        replies.push(content);
    };
    const interaction = {
        guildId: id, guild, member, user, locale: 'fr', channel: text, inGuild: () => true,
        options: { getString: () => query }, reply, editReply: reply, followUp: reply, replied: false,
        deferReply: async () => { interaction.deferred = true; }, deferred: false, deleteReply: async () => {},
    };
    return { command: interaction as unknown as ChatInputCommandInteraction, replies, guild, member };
}

// Exercise real session changes, queue mutations, retries and promotion to currentTrack.
function playback(t: TestContext, unavailable: Track[] = []) {
    const starts: string[] = [];
    const join = t.mock.method(queues, 'joinChannel', async (queue: GuildQueue) => {
        queue.connection = { state: { status: 'ready' }, destroy() {} } as GuildQueue['connection'];
        const player = {
            state: { status: 'idle' },
            play(resource: { metadata: { trackId: string } }) {
                starts.push(resource.metadata.trackId);
                this.state.status = 'playing';
            },
            stop() { this.state.status = 'idle'; },
        };
        queue.player = player as unknown as GuildQueue['player'];
        return queue.connection;
    });
    const failed = new Set(unavailable.map(item => item.id));
    t.mock.method(audio, 'createResource', async (_id: string, item: Track) =>
        failed.has(item.id) ? null : { metadata: { trackId: item.id, createdAt: Date.now() } });
    t.after(() => {
        for (const id of ['A', 'B']) if (queues.hasQueue(id)) queues.deleteQueue(id, true);
    });
    return { starts, join };
}

async function playing(id: string) {
    const queue = queues.createQueue(id, text, voice);
    queues.addTrack(id, track('original001'));
    assert.equal((await queues.playNext(id)).status, 'started');
    return queue;
}

// Signal the actual lookup boundary, even if the command awaits several access checks first.
function delayed<T>(result: T) {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    return {
        lookup: async () => { entered.resolve(); await gate.promise; return result; },
        async start(command: ChatInputCommandInteraction, execute = play) {
            const done = execute(command);
            const started = await Promise.race([entered.promise.then(() => true), done.then(() => false)]);
            assert.ok(started, 'lookup never started');
            return async () => { gate.resolve(); await done; };
        },
    };
}

const first = track('unavailable');
const second = track('playable002');
const playlist = { id: 'PL123', title: 'Weekend Mix', itemCount: 2, tracks: [first, second] };
const playlistUrl = 'https://www.youtube.com/playlist?list=' + playlist.id;

for (const length of [2_000, 2_001]) {
    test(`/play acknowledges a search rendering to ${length} UTF-16 units before lookup`, async t => {
        const padding = 'x'.repeat(length - translate('fr', 'play.searching', { query: '@\u200b🎧' }).length);
        const query = `  @🎧${padding}  `;
        const content = translate('fr', 'play.searching', { query: `@\u200b🎧${padding}` });
        const { command, replies } = request('A', query);
        const reply = t.mock.method(command, 'reply');
        const defer = t.mock.method(command, 'deferReply');
        const edit = t.mock.method(command, 'editReply');
        const classify = t.mock.method(youtube, 'isYouTubeUrl');
        const lookup = delayed([]);
        const search = t.mock.method(youtube, 'searchWithRanking', lookup.lookup);
        const finish = await lookup.start(command);
        const direct = length === 2_000;
        const flags = MessageFlags.Ephemeral;
        const status = { content, allowedMentions: { parse: [] } };
        assert.equal(classify.mock.callCount(), 1);
        assert.deepEqual(reply.mock.calls.map(c => c.arguments[0]), direct ? [{ ...status, flags }] : []);
        assert.deepEqual(defer.mock.calls.map(c => c.arguments[0]), direct ? [] : [{ flags }]);
        assert.deepEqual(edit.mock.calls.map(c => c.arguments[0]), direct ? [] : [status]);
        assert.equal(search.mock.callCount(), 1);
        const context = search.mock.calls[0].arguments[2];
        assert.ok(context?.playbackSignal instanceof AbortSignal);
        assert.equal(context.playbackSignal.aborted, false);
        assert.equal('signal' in context, false);
        assert.deepEqual(search.mock.calls[0].arguments, [
            query, config.audio.searchResults, { scopeKey: 'A', playbackSignal: context.playbackSignal },
        ]);
        await finish();
        assert.equal(edit.mock.callCount(), direct ? 1 : 2);
        assert.deepEqual(replies, [content, translate('fr', 'play.noResults')]);
    });
}

test('/stop before acknowledgement skips the search message and reports cancellation', async t => {
    const { command, replies } = request('A', 'cancel before reply');
    const gate = delayed(true);
    t.mock.method(settings, 'isLocaleConfigured', async () => true).mock.mockImplementationOnce(gate.lookup);
    const search = t.mock.method(youtube, 'searchWithRanking', async () => []);
    const finish = await gate.start(command);
    await stop(request('A').command);
    await finish();
    assert.equal(command.deferred, true);
    assert.deepEqual(replies, [translate('fr', 'play.cancelled')]);
    assert.equal(search.mock.callCount(), 0);
});

test('/stop while the initial search reply is pending prevents provider work', async t => {
    const { command, replies } = request('A', 'cancel during reply');
    const gate = delayed(undefined);
    t.mock.method(command, 'reply', gate.lookup);
    const search = t.mock.method(youtube, 'searchWithRanking', async () => []);
    const finish = await gate.start(command);
    await stop(request('A').command);
    await finish();
    assert.deepEqual(replies, [translate('fr', 'play.cancelled')]);
    assert.equal(search.mock.callCount(), 0);
});

for (const code of [10062, 40060]) {
    test(`/play stops after Discord rejects the search reply with ${code}`, async t => {
        const { command, replies } = request('A', 'expired');
        const reply = t.mock.method(command, 'reply', async () => { throw Object.assign(new Error(), { code }); });
        const search = t.mock.method(youtube, 'searchWithRanking', async () => []);
        await play(command);
        assert.equal(reply.mock.callCount(), 1);
        assert.equal(command.deferred, false);
        assert.deepEqual(replies, []);
        assert.equal(search.mock.callCount(), 0);
    });
}

test('/play reports permission loss after text search without joining or queueing', async t => {
    const { command } = request('A', 'late denial');
    const followUp = t.mock.method(command, 'followUp');
    const lookup = delayed([{ ...second, duration: '2:00', channelTitle: 'DJ', score: 1 }]);
    t.mock.method(youtube, 'searchWithRanking', lookup.lookup);
    t.mock.method(youtube, 'createTrackFromSearch', async () => second);
    const finish = await lookup.start(command);
    t.mock.method(settings, 'getSettings', async (id: string) => ({
        ...settings.getDefaults(id), rolePermissionMode: 'whitelist',
    }));
    await finish();
    assert.deepEqual(followUp.mock.calls[0].arguments[0], {
        content: `❌ ${translate('fr', 'error.noPermission')}`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] },
    });
    assert.equal(queues.hasQueue('A'), false);
});

test('a concurrent channel move invalidates a /play still validating the old target', async t => {
    const { starts } = playback(t);
    const queue = await playing('A');
    const pending = request('A', second.url);
    queue.voiceChannel = { ...voice, id: 'initial' } as VoiceChannel;
    const replacement = { ...voice, id: 'new-target' } as VoiceChannel;
    t.mock.method(youtube, 'createTrackFromUrl', async () => second);
    t.mock.method(queues, 'moveToChannel', async () => {
        queue.voiceChannel = voice;
        t.mock.method(pending.guild.members, 'fetch', async () => {
            queue.voiceChannel = replacement;
            return pending.member;
        });
        return true;
    });
    await play(pending.command);
    assert.equal(queue.voiceChannel, replacement);
    assert.deepEqual(queue.tracks, []);
    assert.deepEqual(starts, ['original001']);
    assert.ok(pending.replies.at(-1)?.includes(translate('fr', 'play.cancelled')));
});

test('a late search cannot restart a retained queue after /stop', async t => {
    const { starts } = playback(t);
    const queue = await playing('A');
    const lookup = delayed([{ ...first, duration: '2:00', channelTitle: 'DJ', score: 1 }]);
    t.mock.method(youtube, 'searchWithRanking', lookup.lookup);
    const finish = await lookup.start(request('A', 'late search').command);
    await stop(request('A').command);
    assert.equal(queues.getQueue('A'), queue);
    assert.equal(queue.currentTrack, null);
    const added = t.mock.method(queues, 'addTrack');
    await finish();
    assert.equal(queues.getQueue('A'), queue);
    assert.deepEqual(starts, ['original001']);
    assert.equal(added.mock.callCount(), 0);
    assert.equal(queue.currentTrack, null);
    assert.deepEqual(queue.tracks, []);
});

test('/stop during the member refresh protects a new /play on the retained queue', async t => {
    const { starts } = playback(t);
    const queue = await playing('A');
    const stale = request('A', first.url);
    const refresh = delayed(stale.member);
    t.mock.method(stale.guild.members, 'fetch', refresh.lookup);
    t.mock.method(youtube, 'createTrackFromUrl', async (url: string) => url === first.url ? first : second);
    const finish = await refresh.start(stale.command);
    await stop(request('A').command);
    assert.equal(queue.currentTrack, null);
    await play(request('A', second.url).command);
    assert.equal(queue.currentTrack, second);
    await finish();
    assert.equal(queues.getQueue('A'), queue);
    assert.equal(queue.currentTrack, second);
    assert.deepEqual(queue.tracks, []);
    assert.deepEqual(starts, ['original001', second.id]);
});

test('a late playlist cannot recreate the queue or rejoin voice after /leave', async t => {
    const { join, starts } = playback(t);
    await playing('A');
    const lookup = delayed(playlist);
    t.mock.method(youtube, 'getPlaylistTracks', lookup.lookup);
    const finish = await lookup.start(request('A', playlistUrl).command);
    await leave(request('A').command);
    assert.equal(queues.hasQueue('A'), false);
    await finish();
    assert.equal(queues.hasQueue('A'), false);
    assert.equal(join.mock.callCount(), 1);
    assert.deepEqual(starts, ['original001']);
});

test('a late URL after /leave cannot append to a new /play session in the same channel', async t => {
    const { starts } = playback(t);
    const old = await playing('A');
    const lookup = delayed(first);
    t.mock.method(youtube, 'createTrackFromUrl', async (url: string) => url === first.url ? lookup.lookup() : second);
    const finish = await lookup.start(request('A', first.url).command);
    await leave(request('A').command);
    await play(request('A', second.url).command);
    const current = queues.getQueue('A');
    assert.ok(current && current !== old);
    assert.equal(current.currentTrack, second);
    await finish();
    assert.equal(queues.getQueue('A'), current);
    assert.equal(current.currentTrack, second);
    assert.deepEqual(current.tracks, []);
    assert.deepEqual(starts, ['original001', second.id]);
});

test('/stop on A preserves an in-flight /play addition on B by the same member', async t => {
    const { starts } = playback(t);
    await playing('A');
    const other = await playing('B');
    const lookup = delayed(second);
    t.mock.method(youtube, 'createTrackFromUrl', lookup.lookup);
    const finish = await lookup.start(request('B', second.url).command);
    await stop(request('A').command);
    assert.equal(queues.getQueue('A')?.currentTrack, null);
    await finish();
    assert.equal(queues.getQueue('B'), other);
    assert.deepEqual(other.tracks, [second]);
    assert.deepEqual(starts, ['original001', 'original001']);
});

test('playNext reports both the unavailable track and the track that actually started', async t => {
    const { starts } = playback(t, [first]);
    const queue = queues.createQueue('A', text, voice);
    queues.addTracks('A', playlist.tracks);
    const result = await queues.playNext('A');
    assert.equal(queue.currentTrack, second);
    assert.deepEqual(starts, [second.id]);
    assert.deepEqual(result, {
        status: 'failed', code: 'resource_failed', retryable: true, track: first, continuedWith: second,
    });
});

for (const allFailed of [false, true]) {
    const name = allFailed ? '/play reports a fully unavailable playlist' : '/play confirms playback of the second track';
    test(name, async t => {
        const { starts } = playback(t, allFailed ? playlist.tracks : [first]);
        const failures: string[] = [];
        const record = (_queue: GuildQueue, item: Track) => { failures.push(item.id); };
        queues.on('trackFailed', record);
        t.after(() => { queues.off('trackFailed', record); });
        t.mock.method(youtube, 'getPlaylistTracks', async () => playlist);
        const { command, replies } = request('A', playlistUrl);
        await play(command);
        const queue = queues.getQueue('A');
        assert.ok(queue);
        assert.deepEqual(queue.tracks, []);
        assert.deepEqual(failures, allFailed ? [first.id, second.id] : [first.id]);
        assert.equal(replies.length, 2);
        assert.equal(replies[0], translate('fr', 'play.playlistLoading'));
        const message = replies[1];
        assert.ok(message);
        if (allFailed) {
            assert.equal(queue.currentTrack, null);
            assert.deepEqual(starts, []);
            assert.equal(message, translate('fr', 'play.mediaLoadFailed'));
        } else {
            assert.equal(queue.currentTrack, second);
            assert.deepEqual(starts, [second.id]);
            assert.notEqual(message, translate('fr', 'play.mediaLoadFailed'));
            assert.ok(message.includes(second.title), message);
        }
    });
}

for (const locale of ['fr', 'en'] as const) {
    test(`/play acknowledges a direct playlist once before lookup (${locale})`, async t => {
        t.mock.method(settings, 'getSettings', async (id: string) => ({ ...settings.getDefaults(id), locale }));
        const { command, replies } = request('A', playlistUrl);
        Object.assign(command, { locale: locale === 'fr' ? 'en-US' : 'fr' });
        const reply = t.mock.method(command, 'reply');
        const edit = t.mock.method(command, 'editReply');
        const parseList = t.mock.method(youtube, 'extractPlaylistId');
        const parseVideo = t.mock.method(youtube, 'extractVideoId');
        const gate = delayed(null);
        const lookup = t.mock.method(youtube, 'getPlaylistTracks', gate.lookup);
        const finish = await gate.start(command);
        assert.equal(command.deferred, false);
        assert.deepEqual(reply.mock.calls.map(call => call.arguments[0]), [{
            content: translate(locale, 'play.playlistLoading'), flags: MessageFlags.Ephemeral,
            components: [], allowedMentions: { parse: [] },
        }]);
        assert.equal(edit.mock.callCount(), 0);
        assert.equal(parseList.mock.callCount(), 1);
        assert.equal(parseVideo.mock.callCount(), 1);
        assert.deepEqual(lookup.mock.calls[0].arguments, [playlist.id, user.tag, user.id, { scopeKey: 'A' }]);
        await finish();
        assert.deepEqual(replies, [translate(locale, 'play.playlistLoading'), translate(locale, 'play.playlistEmpty')]);
    });
}

test('/stop before a direct playlist reply skips loading and lookup', async t => {
    const { command, replies } = request('A', playlistUrl);
    const gate = delayed(true);
    t.mock.method(settings, 'isLocaleConfigured', async () => true).mock.mockImplementationOnce(gate.lookup);
    const lookup = t.mock.method(youtube, 'getPlaylistTracks', async () => null);
    const finish = await gate.start(command);
    await stop(request('A').command);
    await finish();
    assert.equal(command.deferred, true);
    assert.deepEqual(replies, [translate('fr', 'play.cancelled')]);
    assert.equal(lookup.mock.callCount(), 0);
});

test('/leave during the direct playlist reply prevents lookup', async t => {
    const { command, replies } = request('A', playlistUrl);
    const respond = command.reply.bind(command);
    const edit = t.mock.method(command, 'editReply');
    t.mock.method(command, 'reply', async (payload: Parameters<typeof command.reply>[0]) => {
        await leave(request('A').command);
        return respond(payload);
    });
    const lookup = t.mock.method(youtube, 'getPlaylistTracks', async () => null);
    await play(command);
    assert.equal(lookup.mock.callCount(), 0);
    assert.deepEqual(edit.mock.calls.map(call => call.arguments[0]), [
        { content: translate('fr', 'play.cancelled'), components: [], allowedMentions: { parse: [] } },
    ]);
    assert.deepEqual(replies, [translate('fr', 'play.playlistLoading'), translate('fr', 'play.cancelled')]);
});

for (const code of [10062, 40060]) {
    test(`/play stops after Discord rejects the direct playlist reply with ${code}`, async t => {
        const { command, replies } = request('A', playlistUrl);
        const reply = t.mock.method(command, 'reply', async () => { throw Object.assign(new Error(), { code }); });
        const lookup = t.mock.method(youtube, 'getPlaylistTracks', async () => null);
        await play(command);
        assert.equal(reply.mock.callCount(), 1);
        assert.equal(command.deferred, false);
        assert.deepEqual(replies, []);
        assert.equal(lookup.mock.callCount(), 0);
    });
}

test('/play rechecks the member after a direct playlist lookup before appending', async t => {
    playback(t);
    const queue = await playing('A');
    const { command, guild, member, replies } = request('A', playlistUrl);
    const gate = delayed(playlist);
    t.mock.method(youtube, 'getPlaylistTracks', gate.lookup);
    const finish = await gate.start(command);
    t.mock.method(guild.members, 'fetch', async () => ({ ...member, voice: { channel: null, channelId: null } }));
    await finish();
    assert.ok(replies.at(-1)?.includes(translate('fr', 'error.mustBeInVoice')));
    assert.equal(queues.getQueue('A'), queue);
    assert.deepEqual(queue.tracks, []);
});

test('/play still defers a video, an empty list parameter and non-YouTube links', async t => {
    const video = t.mock.method(youtube, 'createTrackFromUrl', async () => null);
    const list = t.mock.method(youtube, 'getPlaylistTracks', async () => null);
    const sound = t.mock.method(soundCloud, 'createTrackFromUrl', async () => null);
    for (const url of [first.url, first.url + '?list=', 'https://www.youtube.com/playlist?list=',
        'https://soundcloud.com/dj/song', 'https://example.org/?list=PL123']) {
        const { command } = request('A', url);
        await play(command);
        assert.equal(command.deferred, true, url);
    }
    assert.deepEqual(video.mock.calls.map(call => call.arguments[0]), [first.url, first.url + '?list=']);
    assert.equal(sound.mock.callCount(), 1);
    assert.equal(list.mock.callCount(), 0);
});

test('natural end of the last track with default settings preserves a pending search', async t => {
    const { starts } = playback(t);
    t.mock.method(settings, 'getSettings', async (id: string) => settings.getDefaults(id));
    const queue = await playing('A');
    const lookup = delayed([{ ...second, duration: '2:00', channelTitle: 'DJ', score: 1 }]);
    t.mock.method(youtube, 'searchWithRanking', lookup.lookup);
    t.mock.method(youtube, 'createTrackFromSearch', async () => second);
    const finish = await lookup.start(request('A', 'new song').command);
    const next = t.mock.method(queues, 'playNext');
    (queues as any).handleTrackEnd(queue);
    await next.mock.calls[0].result;
    assert.equal(queues.hasQueue('A'), false);
    await finish();
    assert.equal(queues.getQueue('A')?.currentTrack, second);
    assert.deepEqual(starts, ['original001', second.id]);
});

async function playlistButton(t: TestContext, choice: 'video' | 'playlist' = 'playlist') {
    const { command } = request('A', 'https://www.youtube.com/watch?v=abcdefghijk&list=PL123');
    const edit = t.mock.method(command, 'editReply');
    await play(command);
    assert.equal(command.deferred, true);
    assert.equal(edit.mock.callCount(), 1);
    const prompt = edit.mock.calls[0].arguments[0] as any;
    const customId = prompt.components[0].toJSON().components[choice === 'video' ? 0 : 1].custom_id;
    return () => Object.assign(request('A').command, {
        customId, inCachedGuild: () => true, update: async () => {},
    }) as unknown as ButtonInteraction;
}

for (const control of [stop, leave]) {
    const name = control === stop ? '/stop' : '/leave';
    for (const kind of ['search', 'URL', 'playlist', 'join', 'confirmation']) {
        test(`${name} cancels the first ${kind} before a queue exists`, async t => {
            const { join, starts } = playback(t);
            let finish: () => Promise<void>;
            if (kind === 'join') {
                const ack = delayed(undefined);
                const { command } = request('A');
                t.mock.method(command, 'deferReply', ack.lookup);
                finish = await ack.start(command, joinVoice);
            } else if (kind === 'confirmation') {
                const button = await playlistButton(t);
                const fetch = t.mock.method(youtube, 'getPlaylistTracks', async () => playlist);
                finish = async () => {
                    await handlePlaylistChoice(button());
                    assert.equal(fetch.mock.callCount(), 0);
                };
            } else if (kind === 'playlist') {
                const list = delayed(playlist);
                t.mock.method(youtube, 'getPlaylistTracks', list.lookup);
                finish = await list.start(request('A', playlistUrl).command);
            } else if (kind === 'URL') {
                const url = delayed(first);
                t.mock.method(youtube, 'createTrackFromUrl', url.lookup);
                finish = await url.start(request('A', first.url).command);
            } else {
                const search = delayed([{ ...first, duration: '2:00', channelTitle: 'DJ', score: 1 }]);
                t.mock.method(youtube, 'searchWithRanking', search.lookup);
                t.mock.method(youtube, 'createTrackFromSearch', async () => first);
                finish = await search.start(request('A', 'first song').command);
            }
            assert.equal(queues.hasQueue('A'), false);
            const cancel = request('A');
            await control(cancel.command);
            await finish();
            assert.equal(queues.hasQueue('A'), false);
            assert.equal(join.mock.callCount(), 0);
            assert.deepEqual(starts, []);
            assert.ok(cancel.replies[0].includes(translate('fr', 'play.pendingCancelled')));
        });
    }

    for (const change of ['initially absent', 'replaced', 'stopped and reused', 'moved with member']) {
        test(`${name} cannot affect a session ${change} while resolving the locale`, async t => {
            playback(t);
            const { command, member } = request('A');
            if (change !== 'initially absent') await playing('A');
            const ack = delayed(true);
            t.mock.method(settings, 'isLocaleConfigured', ack.lookup);
            const finish = await ack.start(command, control);
            if (change === 'replaced') queues.deleteQueue('A', true);
            if (change === 'stopped and reused') queues.stop('A');
            if (change === 'moved with member') {
                const moved = { ...voice, id: 'moved' } as VoiceChannel;
                member.voice = { channel: moved, channelId: moved.id };
                queues.getQueue('A')!.voiceChannel = moved;
            }
            const current = change === 'moved with member' ? queues.getQueue('A')! : await playing('A');
            const active = current.currentTrack;
            assert.ok(active);
            await finish();
            assert.equal(queues.getQueue('A'), current);
            assert.equal(current.currentTrack, active);
        });
    }
}

function holdSearches(t: TestContext) {
    const gate = Promise.withResolvers<void>();
    const web = t.mock.method(youtube as any, 'searchWithYouTubeWeb', async (query: string) => {
        await gate.promise;
        return [{ id: second.id, title: query, duration: '2:00', thumbnail: '' }];
    });
    t.mock.method(youtube as any, 'searchWithYtdlp', async () => []);
    t.after(() => (youtube as any).searchCache.clear());
    return { gate, web };
}

test('/leave drops queued text searches and a new /play can still join the active search', async t => {
    const { starts } = playback(t);
    const { gate, web } = holdSearches(t);
    const incidents = t.mock.method(incidentJournal, 'record', () => {});
    const old = ['current', 'other', 'OTHER!', 'another'].map(query => request('A', query));
    const pending = old.map(input => play(input.command));
    await turn();
    assert.equal(web.mock.callCount(), 1);
    await leave(request('A').command);
    await turn();
    const repliesWhileBlocked = old.map(input => input.replies.at(-1));
    const restart = play(request('A', 'CURRENT!').command);
    await turn();
    const waiting = (youtube as any).scopedProviderSemaphores.get('A').waiters.length;
    gate.resolve();
    await Promise.all([...pending, restart]);
    for (const reply of repliesWhileBlocked) assert.equal(reply, translate('fr', 'play.cancelled'));
    assert.equal(waiting, 0);
    assert.equal(web.mock.callCount(), 1);
    assert.equal(web.mock.calls[0].arguments[2], undefined);
    assert.deepEqual(starts, [second.id]);
    assert.equal(incidents.mock.callCount(), 0);
});

test('one /leave limits text cancellation edits across pending replies, deferrals and searches', async t => {
    const { gate } = holdSearches(t);
    const search = t.mock.method(youtube, 'searchWithRanking');
    const ack = Promise.withResolvers<void>();
    t.mock.method(performance, 'now', () => 0);
    const jobs = Array.from({ length: 8 }, (_, i) => {
        const { command } = request('A', i < 2 ? 'x'.repeat(2_001) : `mixed ${i}`);
        if (i < 4) t.mock.method(command, i < 2 ? 'deferReply' : 'reply', () => ack.promise);
        const edit = t.mock.method(command, 'editReply');
        return { edit, done: play(command) };
    });
    await turn();
    assert.equal(search.mock.callCount(), 4);
    await leave(request('A').command);
    await turn();
    const counts = () => jobs.map(job => job.edit.mock.callCount());
    assert.deepEqual(counts(), [0, 0, 0, 0, 1, 1, 1, 1]);
    ack.resolve();
    await turn();
    assert.deepEqual(counts(), [0, 0, 0, 0, 1, 1, 1, 1]);
    mock.timers.tick(100);
    gate.resolve();
    await Promise.all(jobs.map(job => job.done));
    assert.equal(search.mock.callCount(), 4);
    for (const { edit } of jobs) {
        assert.deepEqual(edit.mock.calls.map(call => call.arguments[0]), [
            { content: translate('fr', 'play.cancelled'), components: [], allowedMentions: { parse: [] } },
        ]);
    }
});

for (const stage of ['reply', 'search', 'member refresh']) {
    test(`cancelled text edits do not retry exhausted Discord transport errors during ${stage}`, async t => {
        const gate = Promise.withResolvers<void>();
        const search = t.mock.method(youtube, 'searchWithRanking', async () => {
            if (stage === 'search') await gate.promise;
            return [{ ...second, duration: '2:00', channelTitle: 'DJ', score: 1 }];
        });
        t.mock.method(youtube, 'createTrackFromSearch', async () => second);
        const errors = [
            Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
            new Error('read ECONNRESET'),
            Object.assign(new Error('timeout'), { name: 'AbortError' }),
            new HTTPError(503, 'Unavailable', 'PATCH', '', {}),
        ];
        const jobs = errors.map((error, i) => {
            const { command, guild, member } = request('A', `fault ${i}`);
            if (stage === 'reply') t.mock.method(command, 'reply', () => gate.promise);
            if (stage === 'member refresh') t.mock.method(guild.members, 'fetch', async () => {
                await gate.promise;
                return member;
            });
            const edit = t.mock.method(command, 'editReply', async () => { throw error; });
            const remove = t.mock.method(command, 'deleteReply');
            return { edit, remove, done: play(command) };
        });
        await turn();
        await stop(request('A').command);
        gate.resolve();
        await Promise.all(jobs.map(job => job.done));
        assert.equal(search.mock.callCount(), stage === 'reply' ? 0 : 4);
        assert.deepEqual(jobs.map(job => job.edit.mock.callCount()), [1, 1, 1, 1]);
        mock.timers.tick(config.audio.ephemeralInfoDeleteDelay + 1);
        assert.deepEqual(jobs.map(job => job.remove.mock.callCount()), [1, 1, 1, 1]);
        assert.equal(queues.hasQueue('A'), false);
    });
}

test('cancelled searches do not repeat missing replies or exhausted Discord requests', async t => {
    const { gate } = holdSearches(t);
    const errors = [
        Object.assign(new Error(), { code: 10062 }),
        new DiscordAPIError({ code: 10008, message: 'Unknown Message' }, 10008, 404, 'PATCH', '', {}),
        new HTTPError(503, 'Unavailable', 'PATCH', '', {}),
        new Error('Other failure'),
    ];
    const calls = errors.map((error, index) => {
        const { command } = request('A', `cancel ${index}`);
        const edit = t.mock.method(command, 'editReply');
        edit.mock.mockImplementationOnce(async () => { throw error; });
        const remove = t.mock.method(command, 'deleteReply');
        return { edit, remove, done: play(command) };
    });
    await turn();
    await leave(request('A').command);
    gate.resolve();
    await Promise.all(calls.map(call => call.done));
    assert.deepEqual(calls.map(call => call.edit.mock.callCount()), [1, 1, 1, 2]);
    mock.timers.tick(config.audio.ephemeralInfoDeleteDelay + 1);
    assert.deepEqual(calls.map(call => call.remove.mock.callCount()), [0, 0, 1, 1]);
});

for (const outcome of ['success', '503', 'stalled', 'expired wait']) {
    test(`grouped cancellation replies let playback resume during ${outcome}`, async t => {
        const { starts } = playback(t);
        const { gate } = holdSearches(t);
        const blocked = Promise.withResolvers<void>();
        const expiry = new AbortController();
        const timeout = t.mock.method(AbortSignal, 'timeout', () => expiry.signal);
        t.mock.method(performance, 'now', () => 0);
        const edits: number[] = [];
        const pending = Array.from({ length: 8 }, (_, index) => {
            const { command } = request('A', `batch ${index}`);
            t.mock.method(command, 'editReply', async ({ content }: { content: string }) => {
                assert.equal(content, translate('fr', 'play.cancelled'));
                edits.push(index);
                if (edits.length > 4) return;
                if (outcome === '503') throw new HTTPError(503, 'Unavailable', 'PATCH', '', {});
                if (outcome !== 'success') await blocked.promise;
            });
            return play(command);
        });
        await turn();
        await leave(request('A').command);
        await turn();
        assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [15_000]);
        assert.equal(edits.length, 4);
        const restart = play(request('A', 'BATCH 0!').command);
        gate.resolve();
        await restart;
        assert.deepEqual(starts, [second.id]);
        if (outcome === 'expired wait') {
            expiry.abort();
        } else {
            mock.timers.tick(outcome === 'success' ? 99 : 499);
            await turn();
            assert.equal(edits.length, 4);
            mock.timers.tick(1);
        }
        await turn();
        assert.deepEqual(edits.sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
        assert.equal(getEventListeners(expiry.signal, 'abort').length, 0);
        blocked.resolve();
        await Promise.all(pending);
        assert.equal(edits.length, 8);
    });
}

test('a later /leave and another guild each have independent cancellation replies', async t => {
    const { gate } = holdSearches(t);
    t.mock.method(performance, 'now', () => 0);
    const pending = [];
    const cancelled = translate('fr', 'play.cancelled');
    for (const guild of ['A', 'B', 'A']) {
        const batch = Array.from({ length: 5 }, () => request(guild, 'same song'));
        for (const input of batch) pending.push({ input, done: play(input.command) });
        await turn();
        await leave(request(guild).command);
        await turn();
        assert.equal(batch.filter(input => input.replies.at(-1) === cancelled).length, 4);
    }
    mock.timers.tick(100);
    gate.resolve();
    await Promise.all(pending.map(item => item.done));
    for (const { input } of pending) assert.equal(input.replies.at(-1), cancelled);
});

for (const otherVoice of [false, true]) {
    test(`a delayed /stop preserves a shared pending text search in ${otherVoice ? 'another voice' : 'a later command'}`, async t => {
        const { starts } = playback(t);
        const { gate, web } = holdSearches(t);
        const blocker = youtube.search('busy', 1, { scopeKey: 'A' });
        const earlier = request('A', 'Café');
        const later = request('A', 'CAFE!');
        const pending = play(earlier.command);
        const ack = delayed(undefined);
        const cancel = request('A');
        t.mock.method(cancel.command, 'deferReply', ack.lookup);
        if (otherVoice) {
            const moved = { ...voice, id: 'moved' } as VoiceChannel;
            later.member.voice = { channel: moved, channelId: moved.id };
        }
        const beforeStop = otherVoice ? play(later.command) : undefined;
        const finishStop = await ack.start(cancel.command, stop);
        const survivor = beforeStop ?? play(later.command);
        await turn();
        assert.equal(web.mock.callCount(), 1);
        await finishStop();
        await turn();
        const replyWhileBlocked = earlier.replies.at(-1);
        gate.resolve();
        await Promise.all([blocker, pending, survivor]);
        assert.equal(replyWhileBlocked, translate('fr', 'play.cancelled'));
        assert.equal(web.mock.callCount(), 2);
        assert.deepEqual(starts, [second.id]);
        assert.equal(queues.getQueue('A')?.voiceChannel.id, later.member.voice.channelId);
        assert.equal(queues.getQueue('A')?.currentTrack?.title, 'cafe');
        assert.deepEqual(queues.getQueue('A')?.tracks, []);
    });
}

test('a late /stop cancels only the earlier pending request in its voice channel', async t => {
    const { starts } = playback(t);
    const earlier = delayed(first);
    const later = delayed(second);
    t.mock.method(youtube, 'createTrackFromUrl', async (url: string) => url === first.url ? earlier.lookup() : later.lookup());
    const finishEarlier = await earlier.start(request('A', first.url).command);
    const ack = delayed(undefined);
    const cancel = request('A');
    t.mock.method(cancel.command, 'deferReply', ack.lookup);
    const finishStop = await ack.start(cancel.command, stop);
    const finishLater = await later.start(request('A', second.url).command);
    await finishStop();
    await finishEarlier();
    await finishLater();
    assert.deepEqual(starts, [second.id]);
    assert.deepEqual(queues.getQueue('A')?.tracks, []);
});

for (const existing of [true, false]) {
    for (const complete of ['neither', 'earlier', 'later', 'both', 'reversed']) {
        test(`a delayed stop respects the order of searches (existing=${existing}, resolved=${complete})`, async t => {
            playback(t);
            if (existing) await playing('A');
            const earlier = delayed(first);
            const later = delayed(second);
            t.mock.method(youtube, 'createTrackFromUrl', async (url: string) => url === first.url ? earlier.lookup() : later.lookup());
            const finishEarlier = await earlier.start(request('A', first.url).command);
            const ack = delayed(undefined);
            const control = request('A');
            t.mock.method(control.command, 'deferReply', ack.lookup);
            const finishStop = await ack.start(control.command, stop);
            const finishLater = await later.start(request('A', second.url).command);
            if (complete === 'reversed') await finishLater();
            if (['both', 'earlier', 'reversed'].includes(complete)) await finishEarlier();
            if (['both', 'later'].includes(complete)) await finishLater();
            await finishStop();
            if (['neither', 'later'].includes(complete)) await finishEarlier();
            if (['neither', 'earlier'].includes(complete)) await finishLater();
            const queue = queues.getQueue('A')!;
            if (queue.playback === 'starting') await (queues as any).runtime('A').transitionLock;
            assert.equal(queue.currentTrack, second);
            assert.deepEqual(queue.tracks, []);
        });
    }
}

test('a command that starts an older pending track does not count towards immediate playback latency', async t => {
    const { join, starts } = playback(t);
    join.mock.mockImplementationOnce(async () => null);
    const timer = t.mock.method(telemetry, 'recordCommandStart');
    t.mock.method(youtube, 'createTrackFromUrl', async (url: string) => url === first.url ? first : second);
    await play(request('A', first.url).command);
    await play(request('A', second.url).command);
    assert.deepEqual(starts, [first.id]);
    assert.deepEqual(queues.getQueue('A')?.tracks, [second]);
    assert.equal(timer.mock.callCount(), 0);
});

for (const count of [5, 20]) {
    test(`one stop and restart among ${count} concurrent /play requests for the same title remain local`, async t => {
        const { starts } = playback(t);
        const baseline = telemetry.getSnapshot().activePlaybacks!;
        const guilds = Array.from({ length: count }, (_, index) => {
            const id = `burst-${count}-${index}`;
            const item = { ...first, requestedBy: id };
            return { id, item, gate: delayed(item) };
        });
        t.after(() => {
            for (const { id } of guilds) if (queues.hasQueue(id)) queues.deleteQueue(id, true);
        });
        const byId = new Map(guilds.map(server => [server.id, server]));
        t.mock.method(youtube, 'createTrackFromUrl', async (
            url: string, _name: string, _userId: string, context: { scopeKey: string }
        ) => url === second.url ? second : byId.get(context.scopeKey)!.gate.lookup());
        const finish = await Promise.all(guilds.map(({ id, gate }) => gate.start(request(id, first.url).command)));
        const interrupted = guilds[0].id;
        await stop(request(interrupted).command);
        await play(request(interrupted, second.url).command);
        await Promise.all(finish.reverse().map(done => done()));
        assert.equal(starts.length, count);
        assert.equal(telemetry.getSnapshot().activePlaybacks, baseline + count);
        for (const { id, item } of guilds) {
            const queue = queues.getQueue(id)!;
            assert.equal(queue.currentTrack, id === interrupted ? second : item);
            assert.deepEqual(queue.tracks, []);
        }
        await Promise.all(guilds.map(({ id }) => leave(request(id).command)));
        assert.equal(telemetry.getSnapshot().activePlaybacks, baseline);
        assert.ok(guilds.every(({ id }) => !queues.hasQueue(id)));
    });
}

test('same member in different guilds and concurrent requests in other voice channels remain independent', async t => {
    const { starts } = playback(t);
    const local = delayed(first);
    const other = delayed(second);
    const remote = delayed(second);
    const moved = { ...voice, id: 'moved' } as VoiceChannel;
    const outsider = request('A', second.url);
    outsider.member.voice = { channel: moved, channelId: moved.id };
    t.mock.method(youtube, 'createTrackFromUrl', async (url: string, _name: string, _id: string, context?: { scopeKey?: string }) =>
        context?.scopeKey === 'B' ? remote.lookup() : url === first.url ? local.lookup() : other.lookup());
    const finishLocal = await local.start(request('A', first.url).command);
    const finishOther = await other.start(outsider.command);
    const finishRemote = await remote.start(request('B', second.url).command);
    await leave(request('A').command);
    await finishLocal();
    assert.equal(queues.hasQueue('A'), false);
    await finishOther();
    await finishRemote();
    assert.equal(queues.getQueue('A')?.voiceChannel, moved);
    assert.equal(queues.getQueue('B')?.voiceChannel, voice);
    assert.deepEqual(starts, [second.id, second.id]);
});

test('a forbidden /stop cannot cancel a first /play', async t => {
    const { starts } = playback(t);
    const late = delayed(first);
    t.mock.method(youtube, 'createTrackFromUrl', late.lookup);
    const finish = await late.start(request('A', first.url).command);
    const denied = t.mock.method(settings, 'getSettings', async (id: string) => ({
        ...settings.getDefaults(id), rolePermissionMode: 'whitelist',
    }));
    const cancel = request('A');
    await stop(cancel.command);
    assert.ok(cancel.replies[0].includes(translate('fr', 'error.noPermission')));
    denied.mock.restore();
    await finish();
    assert.deepEqual(starts, [first.id]);
});

for (const inPreferred of [false, true]) {
    test(`early /leave during /play locale resolution is scoped to the preferred channel (inside=${inPreferred})`, async t => {
        const { starts } = playback(t);
        const preferred = { ...voice, id: 'preferred' } as VoiceChannel;
        const initial = request('A', first.url);
        const cancel = request('A');
        for (const { guild } of [initial, cancel]) guild.channels.cache.set(preferred.id, preferred);
        if (inPreferred) cancel.member.voice = { channel: preferred, channelId: preferred.id };
        t.mock.method(settings, 'getSettings', async (id: string) => ({
            ...settings.getDefaults(id), preferredVoiceChannel: preferred.id,
        }));
        const slow = delayed(true);
        t.mock.method(settings, 'isLocaleConfigured', async () => true).mock.mockImplementationOnce(slow.lookup);
        t.mock.method(youtube, 'createTrackFromUrl', async () => first);
        const finish = await slow.start(initial.command);
        await leave(cancel.command);
        await finish();
        assert.deepEqual(starts, inPreferred ? [] : [first.id]);
        if (!inPreferred) assert.equal(queues.getQueue('A')?.voiceChannel, preferred);
    });
}

test('simultaneous clicks load one playlist and exclude time waiting for the click', async t => {
    playback(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const timing = t.mock.method(telemetry, 'recordCommandStart');
    const lookup = t.mock.method(youtube, 'getPlaylistTracks', async () => playlist);
    const button = await playlistButton(t);
    now += 20_000;
    const clicks = [button(), button()];
    const updates = clicks.map(click => t.mock.method(click, 'update'));
    await Promise.all(clicks.map(handlePlaylistChoice));
    assert.equal(updates.reduce((sum, update) => sum + update.mock.callCount(), 0), 1);
    assert.equal(lookup.mock.callCount(), 1);
    assert.deepEqual(timing.mock.calls.map(call => call.arguments[0]), [0]);
    assert.deepEqual(queues.getQueue('A')?.tracks, [second]);
});

for (const locale of ['fr', 'en'] as const) {
    test(`playlist confirmation shows one loading status in the server locale (${locale})`, async t => {
        t.mock.method(settings, 'getSettings', async (id: string) => ({ ...settings.getDefaults(id), locale }));
        const click = (await playlistButton(t))();
        Object.assign(click, { locale: locale === 'fr' ? 'en-US' : 'fr' });
        const update = t.mock.method(click, 'update');
        const edit = t.mock.method(click, 'editReply');
        const lookup = t.mock.method(youtube, 'getPlaylistTracks', async () => {
            assert.equal(update.mock.callCount(), 1);
            assert.equal(edit.mock.callCount(), 0);
            return null;
        });
        await handlePlaylistChoice(click);
        assert.equal(lookup.mock.callCount(), 1);
        assert.deepEqual(update.mock.calls.map(call => call.arguments[0]), [
            { content: translate(locale, 'play.playlistLoading'), components: [], allowedMentions: { parse: [] } },
        ]);
        assert.deepEqual(edit.mock.calls.map(call => call.arguments[0]), [
            { content: translate(locale, 'play.playlistEmpty'), components: [], allowedMentions: { parse: [] } },
        ]);
    });
}

test('a rejected playlist button update consumes the choice and releases the pending command', async t => {
    const button = await playlistButton(t);
    const click = button();
    const rejection = new Error('update rejected');
    t.mock.method(click, 'update', async () => { throw rejection; });
    const edit = t.mock.method(click, 'editReply');
    const lookup = t.mock.method(youtube, 'getPlaylistTracks', async () => playlist);
    await assert.rejects(handlePlaylistChoice(click), { message: rejection.message });
    const retry = button();
    const retryUpdate = t.mock.method(retry, 'update');
    await handlePlaylistChoice(retry);
    assert.equal(retryUpdate.mock.callCount(), 0);
    assert.equal(edit.mock.callCount(), 0);
    assert.equal(lookup.mock.callCount(), 0);
    const cancel = request('A');
    await leave(cancel.command);
    assert.ok(cancel.replies[0].includes(translate('fr', 'leave.notConnected')));
});

test('the video confirmation still resolves only the selected video', async t => {
    playback(t);
    const click = (await playlistButton(t, 'video'))();
    const update = t.mock.method(click, 'update');
    const lookupPlaylist = t.mock.method(youtube, 'getPlaylistTracks', async () => playlist);
    const lookupVideo = t.mock.method(youtube, 'createTrackFromUrl', async () => first);
    await handlePlaylistChoice(click);
    assert.equal(update.mock.callCount(), 1);
    assert.equal(lookupVideo.mock.calls[0]?.arguments[0], 'https://www.youtube.com/watch?v=abcdefghijk');
    assert.equal(lookupPlaylist.mock.callCount(), 0);
    assert.equal(queues.getQueue('A')?.currentTrack, first);
});

test('/leave invalidates the first confirmation even during the button update', async t => {
    playback(t);
    const button = await playlistButton(t);
    const click = button();
    t.mock.method(click, 'update', async () => leave(request('A').command));
    const edit = t.mock.method(click, 'editReply');
    const lookup = t.mock.method(youtube, 'getPlaylistTracks', async () => playlist);
    await handlePlaylistChoice(click);
    assert.deepEqual(edit.mock.calls.map(call => call.arguments[0]), [
        { content: translate('fr', 'play.cancelled'), components: [], allowedMentions: { parse: [] } },
    ]);
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(queues.hasQueue('A'), false);
});

test('expired choices leave no pending command to cancel', async t => {
    playback(t);
    const button = await playlistButton(t);
    const lookup = t.mock.method(youtube, 'getPlaylistTracks', async () => playlist);
    mock.timers.tick(config.audio.ephemeralInteractiveDeleteDelay + 1);
    const cancel = request('A');
    await stop(cancel.command);
    await handlePlaylistChoice(button());
    assert.ok(cancel.replies[0].includes(translate('fr', 'error.noQueue')));
    assert.equal(lookup.mock.callCount(), 0);
});

for (const exists of [false, true]) {
    test(`/stop aborts the independent SoundCloud lookup (existing queue=${exists})`, async t => {
        playback(t);
        if (exists) await playing('A');
        const lookup = delayed(first);
        const fetch = t.mock.method(soundCloud, 'createTrackFromUrl', lookup.lookup);
        const finish = await lookup.start(request('A', 'https://soundcloud.com/dj/song').command);
        await stop(request('A').command);
        await finish();
        assert.ok(fetch.mock.calls[0].arguments[3]?.signal?.aborted);
        assert.equal(queues.getQueue('A')?.currentTrack ?? null, null);
    });
}

test('cleanup after a failed first /join leaves a legitimate /play lookup active', async t => {
    const { join, starts } = playback(t);
    const lookup = delayed(second);
    t.mock.method(youtube, 'createTrackFromUrl', lookup.lookup);
    const finish = await lookup.start(request('A', second.url).command);
    join.mock.mockImplementationOnce(async () => null);
    await joinVoice(request('A').command);
    assert.equal(queues.hasQueue('A'), false);
    await finish();
    assert.deepEqual(starts, [second.id]);
});

test('a session created during the /stop acknowledgement stays intact', async t => {
    playback(t);
    const { command } = request('A');
    const ack = delayed(undefined);
    t.mock.method(command, 'deferReply', ack.lookup);
    const finish = await ack.start(command, stop);
    const queue = await playing('A');
    const active = queue.currentTrack;
    await finish();
    assert.equal(queues.getQueue('A'), queue);
    assert.equal(queue.currentTrack, active);
});

for (const control of [stop, leave]) {
    const name = control === stop ? '/stop' : '/leave';
    test(`${name} rechecks the member's voice channel immediately before mutation`, async t => {
        playback(t);
        const queue = await playing('A');
        const active = queue.currentTrack;
        const { command, member } = request('A');
        // Admin skips the role settings read. After the locale only the final settings read remains.
        member.permissions.has = () => true;
        const finalSettings = delayed(settings.getDefaults('A'));
        t.mock.method(settings, 'getSettings', finalSettings.lookup)
            .mock.mockImplementationOnce(async () => settings.getDefaults('A'));
        const finish = await finalSettings.start(command, control);
        member.voice.channelId = 'elsewhere';
        await finish();
        assert.equal(queues.getQueue('A'), queue);
        assert.equal(queue.currentTrack, active);
    });
}
