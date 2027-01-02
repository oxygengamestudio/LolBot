import assert from 'node:assert/strict';
import { after, before, beforeEach, mock, test, type TestContext } from 'node:test';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ChatInputCommandInteraction, InteractionResponseType, InteractionWebhook, MessageFlags } from 'discord.js';

// Singleton constructors probe local binaries and install background timers.
// Keep these tests entirely offline, including their import-time side effects.
mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(), stderr: new PassThrough(),
        kill: () => true, killed: false,
    });
    queueMicrotask(() => child.emit('close', 0));
    return child;
});
syncBuiltinESMExports();

let settingsManager: any;
let queues: any;
let views: any;
let permissions: any;
let seek: any;
let lyrics: any;
let nowPlaying: any;
let genius: any;
let play: any;
let youtube: any;
let config: any;
let settings: any;
let queue: any;
let member: any;

before(async () => {
    ({ guildSettingsManager: settingsManager } = await import('../src/services/GuildSettingsManager.js'));
    ({ queueManager: queues } = await import('../src/services/QueueManager.js'));
    ({ queueViewManager: views } = await import('../src/services/QueueViewManager.js'));
    permissions = await import('../src/utils/permissions.js');
    seek = await import('../src/commands/seek.js');
    lyrics = await import('../src/utils/lyrics.js');
    ({ nowPlayingManager: nowPlaying } = await import('../src/services/NowPlayingManager.js'));
    ({ geniusService: genius } = await import('../src/services/GeniusService.js'));
    play = await import('../src/commands/play.js');
    ({ youtubeService: youtube } = await import('../src/services/YouTubeService.js'));
    ({ config } = await import('../src/config.js'));
    mock.method(settingsManager, 'getSettings', async () => settings);
    mock.method(queues, 'getQueue', () => queue);
    mock.method(queues, 'getCurrentTime', () => 30);
});

beforeEach(() => {
    settings = { language: 'en', rolePermissionMode: 'allow_all', allowedRoles: [], blockedRoles: [],
        voiceChannelMode: 'allow_all', allowedVoiceChannels: [], blockedVoiceChannels: [] };
    const voice = { id: 'voice', isVoiceBased: () => true };
    const text = { id: 'text', send: async () => ({ id: 'lyrics' }),
        permissionsFor: () => ({ has: () => true }), isThread: () => false };
    const guild = { id: 'guild', channels: { cache: new Map<string, typeof voice | typeof text>([['voice', voice], ['text', text]]) },
        members: { fetch: mock.fn(async () => member) } };
    member = { id: 'member', user: { id: 'member', tag: 'member' }, displayName: 'Member', guild,
        voice: { channelId: 'voice', channel: voice },
        roles: { cache: new Map([['dj', { id: 'dj' }]]) }, permissions: { has: () => false } };
    // Discord.Collection has map(), unlike a native Map.
    member.roles.cache.map = (fn: any) => [...member.roles.cache.values()].map(fn);
    queue = { guildId: 'guild', voiceChannel: voice, textChannel: text,
        currentTrack: { id: 'current', title: 'Current', duration: 100, requestedById: 'member' },
        tracks: [{ id: 'next', title: 'Next', duration: 90, requestedBy: 'Member', requestedById: 'member' }],
        lyricsMessages: [{ id: 'lyrics' }], playback: 'playing', pauseReason: null };
    views.views.clear();
    views.activeByUser.clear();
});

after(() => { mock.restoreAll(); syncBuiltinESMExports(); mock.timers.reset(); });

function interaction(extra: Record<string, any> = {}): any {
    return {
        guildId: 'guild', guild: member.guild, member, user: member.user, locale: 'en',
        channel: queue.textChannel, message: { id: 'view' },
        inGuild: () => true, inCachedGuild: () => true, isButton: () => true, isStringSelectMenu: () => false,
        isModalSubmit: () => false, isFromMessage: () => true,
        replied: false, deferred: false,
        reply: mock.fn(async () => {}), followUp: mock.fn(async () => ({ id: 'view' })),
        editReply: mock.fn(async () => {}), deleteReply: mock.fn(async () => {}),
        fetchReply: async () => ({ id: 'view' }), showModal: mock.fn(async () => {}),
        update: mock.fn(async () => {}), deferReply: mock.fn(async () => {}),
        options: { getInteger: () => 5, getString: () => 'https://www.youtube.com/watch?v=abcdefghijk&list=PL123' },
        fields: { getTextInputValue: () => '1' },
        ...extra,
    };
}

function blockMember() { settings.rolePermissionMode = 'whitelist'; settings.allowedRoles = []; }
function leaveVoice() { member.voice = { channelId: null, channel: null }; }
// Use the controls Discord actually received, including their view revision.
async function queueControl(name: string, select = false): Promise<string> {
    const initial = interaction();
    await views.show(initial);
    const find = (payload: any, action: string) => {
        const control = payload.components.flatMap((row: any) => row.toJSON().components)
            .find((item: any) => item.custom_id.split(':')[0] === action);
        assert.ok(control && !control.disabled, action);
        return control.custom_id;
    };
    let payload = initial.reply.mock.calls[0].arguments[0];
    if (select) {
        const selection = interaction({ customId: find(payload, 'queue_select'), values: ['0'],
            isButton: () => false, isStringSelectMenu: () => true, isModalSubmit: () => false });
        await views.handleComponentInteraction(selection);
        payload = selection.update.mock.calls[0].arguments[0];
    }
    return find(payload, name);
}

test('intentional fixed owner and configured owner retain settings and bot access', async () => {
    blockMember(); leaveVoice();
    for (const id of ['189457295279783936', 'configured-owner']) {
        config.bot.ownerId = 'configured-owner';
        member.user.id = id;
        assert.equal(await permissions.canUseBot(member), true);
        assert.equal(await permissions.canManageSettings(member), true);
    }
    config.bot.ownerId = undefined;
    member.user.id = 'member';
    assert.equal(await permissions.canUseBot(member), false);
    assert.equal(await permissions.canManageSettings(member), false);
    member.permissions.has = () => true;
    assert.equal(await permissions.canManageSettings(member), true);
});

test('blocked member cannot create a queue view', async () => {
    blockMember();
    await views.show(interaction());
    assert.equal(views.views.size, 0);
});

for (const [action, method] of [
    ['queue_delete_selected', 'removeTrackAt'], ['queue_delete_page', 'removeTracksRange'],
    ['queue_delete_all', 'clearUpcoming'],
]) {
    test(`${action} denies revoked roles and non-participants, accepts participants`, async t => {
        const mutation = t.mock.method(queues, method, () => true);
        const customId = await queueControl(action, action === 'queue_delete_selected');
        blockMember();
        await views.handleComponentInteraction(interaction({ customId }));
        assert.equal(mutation.mock.callCount(), 0);
        settings.rolePermissionMode = 'allow_all'; leaveVoice();
        await views.handleComponentInteraction(interaction({ customId }));
        assert.equal(mutation.mock.callCount(), 0);
        member.voice = { channelId: 'elsewhere', channel: { id: 'elsewhere' } };
        await views.handleComponentInteraction(interaction({ customId }));
        assert.equal(mutation.mock.callCount(), 0);
        member.voice = { channelId: 'voice', channel: queue.voiceChannel };
        await views.handleComponentInteraction(interaction({ customId }));
        assert.equal(mutation.mock.callCount(), 1);
    });
}

test('allowed member can browse a queue remotely without mutating it', async () => {
    queue.tracks = Array.from({ length: 11 }, () => ({ ...queue.tracks[0] }));
    const customId = await queueControl('queue_page_2');
    leaveVoice();
    const i = interaction({ customId });
    await views.handleComponentInteraction(i);
    assert.equal(i.update.mock.callCount(), 1);
});

test('expired and foreign queue views are not resurrected', async t => {
    const mutation = t.mock.method(queues, 'clearUpcoming', () => {});
    await views.handleComponentInteraction(interaction({ customId: 'queue_delete_all' }));
    assert.equal(mutation.mock.callCount(), 0);
    assert.equal(views.views.size, 0);
    const customId = await queueControl('queue_delete_all');
    await views.handleComponentInteraction(interaction({ customId, guildId: 'other' }));
    assert.equal(mutation.mock.callCount(), 0);
});

test('move modal rechecks actor, guild, role and current voice', async t => {
    const mutation = t.mock.method(queues, 'moveTrack', () => {});
    const button = interaction({ customId: await queueControl('queue_move', true), id: 'move-button' });
    await views.handleComponentInteraction(button);
    const customId = button.showModal.mock.calls[0].arguments[0].toJSON().custom_id;
    const modal = { customId, isModalSubmit: () => true, isButton: () => false };
    for (const extra of [{ user: { id: 'other' } }, { guildId: 'other' }]) {
        await views.handleModalSubmit(interaction({ ...modal, ...extra }));
        assert.equal(mutation.mock.callCount(), 0);
    }
    blockMember();
    await views.handleModalSubmit(interaction(modal));
    assert.equal(mutation.mock.callCount(), 0);
    settings.rolePermissionMode = 'allow_all'; leaveVoice();
    await views.handleModalSubmit(interaction(modal));
    assert.equal(mutation.mock.callCount(), 0);
    member.voice = { channelId: 'voice', channel: queue.voiceChannel };
    await views.handleModalSubmit(interaction(modal));
    assert.equal(mutation.mock.callCount(), 1);
});

test('fixed owner keeps remote queue and seek control', async t => {
    blockMember(); leaveVoice(); member.user.id = '189457295279783936';
    const customId = await queueControl('queue_delete_all');
    const clear = t.mock.method(queues, 'clearUpcoming', () => {});
    const move = t.mock.method(queues, 'seekBy', async () => 10);
    await views.handleComponentInteraction(interaction({ customId }));
    await seek.execute(interaction());
    assert.equal(clear.mock.callCount(), 1);
    assert.equal(move.mock.callCount(), 1);
});

test('seek denies outsiders and preserves same-voice playback control', async t => {
    const mutation = t.mock.method(queues, 'seekBy', async () => 10);
    leaveVoice();
    await seek.execute(interaction());
    assert.equal(mutation.mock.callCount(), 0);
    member.voice = { channelId: 'elsewhere', channel: { id: 'elsewhere' } };
    await seek.execute(interaction());
    assert.equal(mutation.mock.callCount(), 0);
    member.voice = { channelId: 'voice', channel: queue.voiceChannel };
    await seek.execute(interaction());
    assert.equal(mutation.mock.callCount(), 1);
});

test('shared lyrics path enforces roles before fetching or publishing', async t => {
    const fetch = t.mock.method(genius, 'getLyrics', async () => null);
    blockMember();
    await lyrics.sendLyrics(interaction(), 'song');
    assert.equal(fetch.mock.callCount(), 0);
    settings.rolePermissionMode = 'allow_all';
    await lyrics.sendLyrics(interaction(), 'song');
    assert.equal(fetch.mock.callCount(), 1);
});

for (const [outcome, finalContent] of [
    ['found', '✅ Lyrics posted.'],
    ['missing', 'Lyrics not found.'],
    ['error', 'Something went wrong.'],
] as const) {
    test(`lyrics acknowledge with one ephemeral request and edit the original on ${outcome}`, async t => {
        queue.currentTrack = null;
        t.mock.method(queues, 'clearLyrics', () => {});

        const trace: unknown[][] = [];
        const client = {
            options: {},
            rest: {
                post: async (route: string, { body }: { body: {
                    type: number; data: { content?: string; flags?: number };
                } }) => trace.push(['POST', route, body.type, body.data.content, body.data.flags]),
                patch: async (route: string, { body }: { body: { content: string } }) =>
                    trace.push(['PATCH', route, body.content]),
                delete: async (route: string) => trace.push(['DELETE', route]),
            },
        };
        const { deferReply, reply, editReply, deleteReply } = ChatInputCommandInteraction.prototype;
        const i = interaction({
            id: 'interaction', token: 'offline', client,
            webhook: new InteractionWebhook(client as never, 'application', 'offline'),
            deferReply, reply, editReply, deleteReply,
        });
        t.mock.method(genius, 'getLyrics', async (query: string) => {
            trace.push(['Genius', query]);
            if (outcome === 'error') throw new Error('offline lookup failure');
            if (outcome === 'missing') return null;
            return { title: 'Fixture', artist: 'Example', url: '', lyrics: 'Synthetic line' };
        });

        const timeout = t.mock.method(globalThis, 'setTimeout');
        await lyrics.sendLyrics(i, 'fixture');
        assert.equal(timeout.mock.callCount(), 1);
        const [{ arguments: [deleteReplyLater, delay], result: timer }] = timeout.mock.calls;
        clearTimeout(timer);
        assert.equal(delay, config.audio.ephemeralInfoDeleteDelay);

        const original = '/webhooks/application/offline/messages/%40original';
        assert.equal(trace.some(([method]) => method === 'DELETE'), false);
        await deleteReplyLater();
        assert.deepEqual(trace, [
            ['POST', '/interactions/interaction/offline/callback', InteractionResponseType.ChannelMessageWithSource,
                'Fetching lyrics...', MessageFlags.Ephemeral],
            ['Genius', 'fixture'],
            ['PATCH', original, finalContent],
            ['DELETE', original],
        ]);
    });
}

test('lyrics publish for authorized members, but not after a mid-lookup revocation', async t => {
    queue.currentTrack = null;
    let revoke = false;
    t.mock.method(genius, 'getLyrics', async () => {
        if (revoke) blockMember();
        return { title: 'Song', artist: 'Artist', url: 'https://genius.com/song', lyrics: 'First line\nSecond line' };
    });
    const send = t.mock.method(queue.textChannel, 'send', async () => ({ id: 'new-lyrics' }));
    const clear = t.mock.method(queues, 'clearLyrics', () => {});
    await lyrics.sendLyrics(interaction(), 'song');
    assert.equal(send.mock.callCount(), 1);
    assert.equal(clear.mock.callCount(), 1);
    assert.deepEqual(send.mock.calls[0].arguments[0].allowedMentions, { parse: [] });
    assert.equal(queue.lyricsMessages[0].id, 'new-lyrics');
    revoke = true;
    await lyrics.sendLyrics(interaction(), 'song');
    assert.equal(send.mock.callCount(), 1);
    assert.equal(clear.mock.callCount(), 1);
});

const fixtureUrl = 'https://example.invalid/s';
const fixturePrefix = `## 🎤 T - A\n\nSource: ${fixtureUrl}\n\n`;

function lyricsPublisher(t: TestContext) {
    queue.currentTrack = null;
    let result: { title: string; artist: string; url: string; lyrics: string };
    t.mock.method(genius, 'getLyrics', async () => result);
    t.mock.method(queues, 'clearLyrics', () => { queue.lyricsMessages = []; });

    return async (text: string, fields = {}) => {
        result = { title: 'T', artist: 'A', url: fixtureUrl, lyrics: text, ...fields };
        const sent: any[] = [];
        queue.textChannel.send = async (payload: any) => ({ id: String(sent.push(payload)) });
        await lyrics.sendLyrics(interaction(), 'fixture');
        assert.deepEqual(queue.lyricsMessages, sent.map((_, i) => ({ id: String(i + 1) })));
        return sent.map(({ content, allowedMentions, components }, i): string => {
            assert.ok(content.length > 0 && content.length <= 2000 && content.isWellFormed());
            assert.deepEqual(allowedMentions, { parse: [] });
            if (i === sent.length - 1) assert.equal(components[0].components[0].custom_id, 'lyrics_delete');
            else assert.equal(components, undefined);
            return content;
        });
    };
}

test('lyrics count the formatted prefix and neutralized mentions in the Discord limit', async t => {
    const publish = lyricsPublisher(t);
    for (const total of [1971, 1999, 2000, 2001]) {
        const text = 'x'.repeat(total - fixturePrefix.length - 2);
        const messages = await publish(text);
        assert.equal(messages.length, total <= 2000 ? 1 : 2);
        assert.equal(messages.join('\n\n'), fixturePrefix + '> ' + text);
    }
    const first = 'a'.repeat(1950);
    const second = 'b'.repeat(1868);
    assert.deepEqual(await publish(first + '\n' + second), [fixturePrefix + '> ' + first, '> ' + second]); // 3871
    assert.deepEqual(await publish(' [A]\r\n@here\r\n\r\n\r\n[B]\r\nZ ', { title: '@T', url: '' }),
        ['## 🎤 @\u200bT - A\n\n**[A]**\n> @\u200bhere\n\n**[B]**\n> Z']);
    const mentions = await publish('@'.repeat(973), { title: 'T@', artist: '@A' });
    assert.deepEqual(mentions.map(message => message.length), [2000]);
    const lines = Array.from({ length: 10 }, () => 'a'.repeat(197));
    const parts = await publish(lines.join('\n'));
    assert.equal(parts.length, 2);
    assert.equal(parts[0], fixturePrefix + lines.slice(0, 9).map(line => '> ' + line).join('\n'));
});

test('lyrics keep paragraphs and split oversized quotes at grapheme boundaries where possible', async t => {
    const publish = lyricsPublisher(t);
    const a = 'x'.repeat(1400);
    const b = 'z'.repeat(800);
    assert.deepEqual(await publish(`${a}\n\n[B]\n${b}`), [fixturePrefix + '> ' + a, '**[B]**\n> ' + b]);
    const line = 'p'.repeat(498);
    const paragraph = line + '\n' + line;
    const packed = await publish([paragraph, paragraph, paragraph].join('\n\n'));
    assert.deepEqual(packed, [fixturePrefix + `> ${line}\n> ${line}\n\n> ${line}`, `> ${line}\n\n> ${line}\n> ${line}`]);
    const before = 'x'.repeat(1949);
    const after = '🧑🏽‍🚀' + 'e\u0301'.repeat(200);
    assert.deepEqual(await publish(before + after), [fixturePrefix + '> ' + before, '> ' + after]);
    const giant = 'a' + '\u{E0100}'.repeat(2500);
    const chunks = await publish(giant);
    assert.equal(chunks.length, 3);
    chunks[0] = chunks[0].slice(fixturePrefix.length);
    assert.ok(chunks.every(chunk => chunk.startsWith('> ')));
    assert.equal(chunks.map(chunk => chunk.slice(2)).join(''), giant);
    const atLimit = 'z'.repeat(2000 - fixturePrefix.length - 3);
    assert.deepEqual(await publish(atLimit + '@' + b), [fixturePrefix + '> ' + atLimit, '> @\u200b' + b]);
    const huge = '\u0600'.repeat(1997) + '@' + 'x'.repeat(80);
    const continued = await publish(huge);
    assert.ok(continued.every(value => !value.endsWith('@')));
    assert.equal(continued.join('').slice(fixturePrefix.length).replaceAll('> ', ''), huge.replace('@', '@\u200b'));
});

test('lyrics keep a source at the exact limit whole', async t => {
    const publish = lyricsPublisher(t);
    const title = 't'.repeat(1992) + '🙂'.repeat(5);
    const url = fixtureUrl.padEnd(1992, 's');
    assert.deepEqual(await publish('x', { title, url }),
        ['## 🎤 ' + 't'.repeat(1992) + '…', 'Source: ' + url, '> x']);
});

const lyricsFixture = { title: 'T', artist: 'A', url: fixtureUrl, lyrics: 'x' };

function lyricsMessage(t: TestContext, id: string) {
    return { id, delete: t.mock.fn(async () => {}) };
}

async function settleLyricsPublication(publication: Promise<unknown>) {
    await publication;
    // Let cleanup run if it was queued separately from the interaction response.
    await new Promise(resolve => setImmediate(resolve));
}

function existingLyrics(t: TestContext) {
    const remove = t.mock.fn(async () => {});
    const previous = queue.lyricsMessages = [{ id: 'previous', delete: remove }];
    queue.lyricsTrackId = 'previous-track';
    const clear = t.mock.method(queues, 'clearLyrics');
    const detach = t.mock.method(nowPlaying, 'deleteNowPlaying', async () => {});
    const refresh = t.mock.method(nowPlaying, 'createOrUpdateNowPlaying', async () => {});
    return () => {
        assert.equal(queue.lyricsMessages, previous);
        assert.equal(queue.lyricsTrackId, 'previous-track');
        for (const fn of [remove, clear, detach, refresh]) assert.equal(fn.mock.callCount(), 0);
    };
}

test('invalid lyrics never replace a previous batch or touch its card', async t => {
    const unchanged = existingLyrics(t);
    const send = t.mock.method(queue.textChannel, 'send');
    const lookup = t.mock.method(genius, 'getLyrics');
    for (const invalid of [
        { lyrics: ' \r\n \n' }, { url: fixtureUrl.padEnd(1993, 's') },
        { title: 'x'.repeat(2200) + '\uD800' }, { url: fixtureUrl + '\uDC00' },
        { lyrics: 'x'.repeat(3100) + '\uD800' }, { lyrics: 'a' + '\u0301'.repeat(1997) + '\uDC00' },
    ]) {
        lookup.mock.mockImplementationOnce(async () => ({ ...lyricsFixture, ...invalid }));
        const request = interaction({ replied: true });
        await lyrics.sendLyrics(request, 'fixture');
        unchanged();
        assert.equal(send.mock.callCount(), 0);
        assert.equal(request.editReply.mock.calls[0].arguments[0].content,
            invalid.lyrics?.trim() === '' ? 'Lyrics not found.' : 'Something went wrong.');
    }
});

test('a final button serialization failure keeps the old batch and sends no fragments', async t => {
    const { ActionRowBuilder } = await import('discord.js');
    const unchanged = existingLyrics(t);
    t.mock.method(genius, 'getLyrics', async () => ({ ...lyricsFixture, lyrics: 'x'.repeat(4100) }));
    t.mock.method(ActionRowBuilder.prototype, 'toJSON', () => { throw new Error('Bad component'); });
    const send = t.mock.method(queue.textChannel, 'send');
    const request = interaction({ replied: true });
    await lyrics.sendLyrics(request, 'fixture');
    unchanged();
    assert.equal(send.mock.callCount(), 0);
    assert.equal(request.editReply.mock.calls[0].arguments[0].content, 'Something went wrong.');
});

test('a rejected Discord send keeps the old batch, releases the reservation and permits a retry', async t => {
    const unchanged = existingLyrics(t);
    const oldDelete = queue.lyricsMessages[0].delete;
    const abandoned = lyricsMessage(t, 'abandoned');
    const published = [lyricsMessage(t, '1'), lyricsMessage(t, '2')];
    t.mock.method(genius, 'getLyrics', async () => ({ ...lyricsFixture, lyrics: 'x'.repeat(2300) }));
    let rejectAt = 1;
    let sends = 0;
    queue.textChannel.send = async () => {
        if (++sends === rejectAt) throw new Error('Discord rejected message');
        unchanged();
        return rejectAt ? abandoned : published[sends - 1];
    };
    for (rejectAt of [1, 2]) {
        sends = 0;
        const request = interaction({ replied: true });
        await settleLyricsPublication(lyrics.sendLyrics(request, 'fixture'));
        unchanged();
        assert.equal(sends, rejectAt);
        assert.equal(request.editReply.mock.calls[0].arguments[0].content, 'Something went wrong.');
        assert.equal(abandoned.delete.mock.callCount(), rejectAt - 1);
    }
    sends = rejectAt = 0;
    await settleLyricsPublication(lyrics.sendLyrics(interaction(), 'fixture'));
    assert.deepEqual(queue.lyricsMessages, published);
    assert.equal(queue.lyricsTrackId, 'current');
    assert.equal(oldDelete.mock.callCount(), 1);
    for (const message of published) assert.equal(message.delete.mock.callCount(), 0);
    assert.equal(abandoned.delete.mock.callCount(), 1);
});

test('a deletion failure does not stop cleanup of the other confirmed lyrics fragments', async t => {
    const unchanged = existingLyrics(t);
    const fragments = [
        { id: 'sync-error', delete: t.mock.fn(() => { throw new Error('Deletion failed'); }) },
        { id: 'async-error', delete: t.mock.fn(async () => { throw new Error('Deletion rejected'); }) },
        lyricsMessage(t, 'remaining'),
    ];
    t.mock.method(genius, 'getLyrics', async () => ({ ...lyricsFixture, lyrics: 'x'.repeat(6100) }));
    let sends = 0;
    t.mock.method(queue.textChannel, 'send', async () => {
        const fragment = fragments[sends++];
        if (!fragment) throw new Error('Discord rejected message');
        return fragment;
    });
    const request = interaction({ replied: true });
    await settleLyricsPublication(lyrics.sendLyrics(request, 'fixture'));
    unchanged();
    assert.equal(sends, 4);
    assert.equal(request.editReply.mock.calls[0].arguments[0].content, 'Something went wrong.');
    assert.deepEqual(fragments.map(message => message.delete.mock.callCount()), [1, 1, 1]);
});

test('a slow fragment deletion does not hold the interaction or the next lyrics batch', async t => {
    const unchanged = existingLyrics(t);
    const gate = Promise.withResolvers<void>();
    const late = lyricsMessage(t, 'late');
    late.delete.mock.mockImplementation(() => gate.promise);
    const other = lyricsMessage(t, 'other');
    const retry = lyricsMessage(t, 'retry');
    t.mock.method(genius, 'getLyrics', async () => lyricsFixture)
        .mock.mockImplementationOnce(async () => ({ ...lyricsFixture, lyrics: 'x'.repeat(4100) }));
    const responses = [late, other, null, retry];
    t.mock.method(queue.textChannel, 'send', async () => {
        const next = responses.shift();
        if (!next) throw new Error('Rejected');
        return next;
    });
    const request = interaction({ replied: true });
    const failed = lyrics.sendLyrics(request, 'fixture');
    try {
        await new Promise(resolve => setImmediate(resolve));
        unchanged();
        assert.equal(late.delete.mock.callCount(), 1);
        assert.equal(other.delete.mock.callCount(), 1);
        assert.equal(request.editReply.mock.calls[0].arguments[0].content, 'Something went wrong.');
        await lyrics.sendLyrics(interaction(), 'retry');
        assert.deepEqual(queue.lyricsMessages, [retry]);
    } finally {
        gate.resolve();
        await failed;
    }
    assert.equal(retry.delete.mock.callCount(), 0);
});

const lyricsAccessDenied = /^You are not allowed to use this bot\.$/;
function revokeLyricsChannelAccess() {
    queue.textChannel.permissionsFor = () => ({ has: () => false });
}

for (const [reason, invalidate, expected] of [
    ['channel permissions', revokeLyricsChannelAccess, lyricsAccessDenied],
    ['role', blockMember, lyricsAccessDenied],
    ['last message', revokeLyricsChannelAccess, lyricsAccessDenied],
    ['destination replaced', () => { queue.textChannel = { ...queue.textChannel }; }, /try again/i],
    ['queue replaced', () => { queue = { ...queue }; }, /try again/i],
] as const) {
    test(`an invalidation during a send removes only the confirmed fragment (${reason})`, async t => {
        const unchanged = existingLyrics(t);
        const fragment = lyricsMessage(t, 'fragment');
        const text = reason === 'last message' ? 'x' : 'x'.repeat(2300);
        t.mock.method(genius, 'getLyrics', async () => ({ ...lyricsFixture, lyrics: text }));
        const send = t.mock.method(queue.textChannel, 'send', async () => {
            invalidate();
            return fragment;
        });
        const request = interaction({ replied: true });
        await settleLyricsPublication(lyrics.sendLyrics(request, 'fixture'));
        unchanged();
        assert.equal(send.mock.callCount(), 1);
        assert.equal(member.guild.members.fetch.mock.callCount(), 1);
        assert.match(request.editReply.mock.calls[0].arguments[0].content, expected);
        assert.equal(fragment.delete.mock.callCount(), 1);
    });
}

test('a lyrics click waiting on the locale cannot resurrect a batch removed in the meantime', async t => {
    const gate = Promise.withResolvers<void>();
    t.mock.method(settingsManager, 'getSettings', async () => settings).mock.mockImplementationOnce(async () => {
        await gate.promise;
        return settings;
    });
    const remove = t.mock.fn(async () => {});
    queue.lyricsMessages = [{ id: 'old', delete: remove }];
    queue.nowPlayingMessage = { id: 'card', delete: async () => {} };
    const controls = { token: 'fixture', track: queue.currentTrack, epoch: queues.getCommandEpoch('guild') };
    nowPlaying.controls.set(queue, controls);
    const send = t.mock.method(queue.textChannel, 'send');
    const lookup = t.mock.method(genius, 'getLyrics', async () => lyricsFixture);
    const refresh = t.mock.method(nowPlaying, 'createOrUpdateNowPlaying', async () => {});
    const click = interaction({ message: queue.nowPlayingMessage, customId: 'np_lyrics:fixture' });
    const pending = nowPlaying.handleButtonInteraction(click);
    await lyrics.handleLyricsDelete(interaction({ message: { id: 'old' } }));
    gate.resolve();
    await pending;
    assert.equal(remove.mock.callCount(), 1);
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(send.mock.callCount() + refresh.mock.callCount(), 0);
    assert.deepEqual(queue.lyricsMessages, []);
});

test('a late lookup cannot remove a newer batch, even when the new track has the same id', async t => {
    const late = Promise.withResolvers<typeof lyricsFixture>();
    const started = Promise.withResolvers<void>();
    t.mock.method(genius, 'getLyrics', async () => lyricsFixture).mock.mockImplementationOnce(() => {
        started.resolve();
        return late.promise;
    });
    const refresh = t.mock.method(nowPlaying, 'createOrUpdateNowPlaying', async () => {});
    queue.lyricsMessages = [];
    const send = t.mock.method(queue.textChannel, 'send', async () => ({ id: 'B', delete: async () => {} }));
    const earlier = lyrics.sendLyrics(interaction(), 'first');
    await started.promise;
    queue.currentTrack = { ...queue.currentTrack };
    await lyrics.sendLyrics(interaction(), 'second');
    const winner = queue.lyricsMessages;
    late.resolve(lyricsFixture);
    await earlier;
    assert.equal(send.mock.callCount(), 1);
    assert.equal(queue.lyricsMessages, winner);
    assert.equal(refresh.mock.callCount(), 1);
});

test('only one simultaneous lyrics request can publish against the same batch', async t => {
    queue.currentTrack = null;
    queue.lyricsMessages = [];
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const winner = lyricsMessage(t, 'winner');
    t.mock.method(genius, 'getLyrics', async () => lyricsFixture);
    const send = t.mock.method(queue.textChannel, 'send', async () => {
        started.resolve();
        await finish.promise;
        return winner;
    });
    const first = lyrics.sendLyrics(interaction(), 'fixture');
    await started.promise;
    const competing = [interaction(), interaction()];
    const others = competing.map(request => lyrics.sendLyrics(request, 'fixture'));
    await new Promise(resolve => setImmediate(resolve));
    finish.resolve();
    await settleLyricsPublication(Promise.all([first, ...others]));
    assert.equal(send.mock.callCount(), 1);
    assert.equal(queue.lyricsMessages[0], winner);
    assert.equal(winner.delete.mock.callCount(), 0);
    for (const request of competing) assert.match(request.editReply.mock.calls[0].arguments[0].content, /try again/i);
});

test('a late Discord acknowledgement cannot overwrite the next track or its card', async t => {
    const unchanged = existingLyrics(t);
    const previous = queue.lyricsMessages[0];
    const stale = lyricsMessage(t, 'stale');
    const winner = lyricsMessage(t, 'winner');
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<typeof stale>();
    t.mock.method(genius, 'getLyrics', async () => lyricsFixture);
    t.mock.method(queue.textChannel, 'send', async () => winner).mock.mockImplementationOnce(() => {
        started.resolve();
        return finish.promise;
    });
    const request = interaction();
    const earlier = lyrics.sendLyrics(request, 'fixture');
    await started.promise;
    unchanged();
    queues.clearLyrics(queue);
    queue.currentTrack = { ...queue.currentTrack, id: 'later' };
    await lyrics.sendLyrics(interaction(), 'fixture');
    const next = queue.lyricsMessages;
    finish.resolve(stale);
    await settleLyricsPublication(earlier);
    assert.deepEqual(next, [winner]);
    assert.equal(queue.lyricsMessages, next);
    assert.equal(queue.lyricsTrackId, 'later');
    assert.equal(previous.delete.mock.callCount(), 1);
    assert.equal(winner.delete.mock.callCount(), 0);
    assert.equal(nowPlaying.deleteNowPlaying.mock.callCount(), 1);
    assert.equal(nowPlaying.createOrUpdateNowPlaying.mock.callCount(), 1);
    assert.match(request.editReply.mock.calls[0].arguments[0].content, /try again/i);
    assert.equal(stale.delete.mock.callCount(), 1);
});

test('deleting the new lyrics during card refresh still restores the active card', async t => {
    queue.lyricsMessages = [];
    t.mock.method(genius, 'getLyrics', async () => lyricsFixture);
    queue.textChannel.send = async () => ({ id: 'new', delete: async () => {} });
    t.mock.method(nowPlaying, 'deleteNowPlaying', async () => queues.clearLyrics(queue));
    const refresh = t.mock.method(nowPlaying, 'createOrUpdateNowPlaying', async () => {});
    await lyrics.sendLyrics(interaction(), 'fixture');
    assert.equal(refresh.mock.callCount(), 1);
    assert.deepEqual(queue.lyricsMessages, []);
});

test('a track boundary during a multi-message send invalidates even an empty batch', async t => {
    queue.lyricsMessages = [];
    const refresh = t.mock.method(nowPlaying, 'createOrUpdateNowPlaying', async () => {});
    t.mock.method(genius, 'getLyrics', async () => ({ ...lyricsFixture, lyrics: 'x'.repeat(4100) }));
    const stale = lyricsMessage(t, 'stale');
    const send = t.mock.method(queue.textChannel, 'send', async () => {
        // Simulate A -> B -> A reusing the very same track object.
        queues.clearLyrics(queue, queue.currentTrack.id);
        return stale;
    });
    await settleLyricsPublication(lyrics.sendLyrics(interaction(), 'fixture'));
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual(queue.lyricsMessages, []);
    assert.equal(queue.lyricsTrackId, null);
    assert.equal(refresh.mock.callCount(), 0);
    assert.equal(stale.delete.mock.callCount(), 1);
});

for (const rejectSecond of [true, false]) {
    test(`manual lyrics without a queue ${rejectSecond ? 'clean up after the second send fails' : 'keep the published fragments'}`, async t => {
        const command = await import('../src/commands/lyrics.js');
        const unchanged = existingLyrics(t);
        const initial = queue;
        const first = lyricsMessage(t, 'first');
        const second = lyricsMessage(t, 'second');
        const request = interaction({ replied: true, options: { getString: () => 'fixture' } });
        const send = t.mock.method(request.channel, 'send', async () => {
            if (rejectSecond) throw new Error('Discord rejected message');
            return second;
        });
        send.mock.mockImplementationOnce(async () => first);
        t.mock.method(genius, 'getLyrics', async () => ({ ...lyricsFixture, lyrics: 'x'.repeat(2300) }));
        queue = undefined;
        await settleLyricsPublication(command.execute(request));
        queue = initial;
        unchanged();
        assert.equal(send.mock.callCount(), 2);
        assert.equal(request.editReply.mock.calls[0].arguments[0].content,
            rejectSecond ? 'Something went wrong.' : '✅ Lyrics posted.');
        assert.equal(first.delete.mock.callCount(), rejectSecond ? 1 : 0);
        assert.equal(second.delete.mock.callCount(), 0);
    });
}

test('a manual lyrics request without a queue cannot replace a queue created during permission checks', async t => {
    const command = await import('../src/commands/lyrics.js');
    const unchanged = existingLyrics(t);
    const initial = queue;
    const request = interaction({ options: { getString: () => 'fixture' } });
    const send = t.mock.method(request.channel, 'send');
    t.mock.method(genius, 'getLyrics', async () => lyricsFixture);
    queue = undefined;
    const pending = command.execute(request);
    queue = initial;
    await pending;
    unchanged();
    assert.equal(send.mock.callCount(), 1);
});

test('lyrics deletion authorizes the caller and binds the current batch', async t => {
    const clear = t.mock.method(queues, 'clearLyrics', () => {});
    blockMember();
    await lyrics.handleLyricsDelete(interaction({ message: { id: 'lyrics' } }));
    assert.equal(clear.mock.callCount(), 0);
    settings.rolePermissionMode = 'allow_all';
    await lyrics.handleLyricsDelete(interaction({ message: { id: 'old-lyrics' } }));
    assert.equal(clear.mock.callCount(), 0);
    await lyrics.handleLyricsDelete(interaction({ message: { id: 'lyrics' } }));
    assert.equal(clear.mock.callCount(), 1);
});

test('playlist confirmation rechecks role and voice after the initial command', async t => {
    const fetch = t.mock.method(youtube, 'getPlaylistTracks', async () => null);
    const initial = interaction();
    await play.execute(initial);
    const prompt = initial.editReply.mock.calls.find((c: any) => c.arguments[0].components?.length);
    assert.ok(prompt, 'playlist choice was displayed');
    const customId = prompt.arguments[0].components[0].toJSON().components[1].custom_id;
    blockMember();
    await play.handlePlaylistChoice(interaction({ customId }));
    assert.equal(fetch.mock.callCount(), 0);
    settings.rolePermissionMode = 'allow_all'; leaveVoice();
    await play.handlePlaylistChoice(interaction({ customId }));
    assert.equal(fetch.mock.callCount(), 0);
    member.voice = { channelId: 'voice', channel: queue.voiceChannel };
    const retry = interaction();
    await play.execute(retry);
    const retryPrompt = retry.editReply.mock.calls.find((c: any) => c.arguments[0].components?.length);
    await play.handlePlaylistChoice(interaction({ customId: retryPrompt.arguments[0].components[0].toJSON().components[1].custom_id }));
    assert.equal(fetch.mock.callCount(), 1);
});

test('play rechecks permissions after asynchronous metadata lookup', async t => {
    const add = t.mock.method(queues, 'addTrack', () => true);
    t.mock.method(youtube, 'createTrackFromUrl', async () => { blockMember(); return queue.currentTrack; });
    await play.execute(interaction({ options: { getString: () => 'https://www.youtube.com/watch?v=abcdefghijk' } }));
    assert.equal(add.mock.callCount(), 0);
});

test('play retains preferred-channel routing for an authorized participant', async t => {
    const preferred = { id: 'preferred', isVoiceBased: () => true };
    member.guild.channels.cache.set(preferred.id, preferred);
    settings.preferredVoiceChannel = preferred.id;
    const add = t.mock.method(queues, 'addTrack', () => true);
    const move = t.mock.method(queues, 'moveToChannel', async () => {
        queue.voiceChannel = preferred;
        return true;
    });
    t.mock.method(youtube, 'createTrackFromUrl', async () => queue.currentTrack);
    await play.execute(interaction({ options: { getString: () => 'https://youtu.be/abcdefghijk' } }));
    assert.equal(move.mock.callCount(), 1);
    assert.equal(move.mock.calls[0].arguments[1].id, preferred.id);
    assert.equal(add.mock.callCount(), 1);
});

test('play rejects destination policy revoked during metadata lookup', async t => {
    const add = t.mock.method(queues, 'addTrack', () => true);
    t.mock.method(youtube, 'createTrackFromUrl', async () => {
        settings.voiceChannelMode = 'blacklist'; settings.blockedVoiceChannels = ['voice'];
        return queue.currentTrack;
    });
    await play.execute(interaction({ options: { getString: () => 'https://youtu.be/abcdefghijk' } }));
    assert.equal(add.mock.callCount(), 0);
});

test('confirmation rejects a stale voice target but preserves an explicit preferred target', async t => {
    const fetch = t.mock.method(youtube, 'getPlaylistTracks', async () => null);
    const initial = interaction();
    await play.execute(initial);
    const prompt = initial.editReply.mock.calls.find((c: any) => c.arguments[0].components?.length);
    const customId = prompt.arguments[0].components[0].toJSON().components[1].custom_id;
    member.voice = { channelId: 'new-voice', channel: { id: 'new-voice' } };
    await play.handlePlaylistChoice(interaction({ customId }));
    assert.equal(fetch.mock.callCount(), 0);
    settings.preferredVoiceChannel = 'voice';
    await play.handlePlaylistChoice(interaction({ customId }));
    assert.equal(fetch.mock.callCount(), 1);
});

test('post-lookup checks force-refresh roles instead of trusting the interaction snapshot', async t => {
    settings.rolePermissionMode = 'whitelist'; settings.allowedRoles = ['dj'];
    const fresh = { ...member, roles: { cache: { map: () => [] } } };
    const fetch = t.mock.method(member.guild.members, 'fetch', async (options: any) => {
        assert.deepEqual(options, { user: 'member', force: true });
        return fresh;
    });
    t.mock.method(youtube, 'createTrackFromUrl', async () => queue.currentTrack);
    const add = t.mock.method(queues, 'addTrack', () => true);
    await play.execute(interaction({ options: { getString: () => 'https://youtu.be/abcdefghijk' } }));
    assert.equal(add.mock.callCount(), 0);
    t.mock.method(genius, 'getLyrics', async () => ({ title: 'Song', lyrics: 'Line' }));
    const send = t.mock.method(queue.textChannel, 'send', async () => ({ id: 'new' }));
    await lyrics.sendLyrics(interaction(), 'song');
    assert.equal(send.mock.callCount(), 0);
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal(await permissions.canUseBot(member), true, 'old snapshot is still authorized');
});

test('a failed member refresh denies the pending playback action', async t => {
    t.mock.method(member.guild.members, 'fetch', async () => { throw new Error('unavailable'); });
    t.mock.method(youtube, 'createTrackFromUrl', async () => queue.currentTrack);
    const add = t.mock.method(queues, 'addTrack', () => true);
    await play.execute(interaction({ options: { getString: () => 'https://youtu.be/abcdefghijk' } }));
    assert.equal(add.mock.callCount(), 0);
});

test('permission revocation during voice connection prevents subsequent enqueue', async t => {
    const preferred = { id: 'preferred', isVoiceBased: () => true };
    member.guild.channels.cache.set(preferred.id, preferred);
    settings.preferredVoiceChannel = preferred.id;
    t.mock.method(queues, 'moveToChannel', async () => { blockMember(); return true; });
    t.mock.method(youtube, 'createTrackFromUrl', async () => queue.currentTrack);
    const add = t.mock.method(queues, 'addTrack', () => true);
    await play.execute(interaction({ options: { getString: () => 'https://youtu.be/abcdefghijk' } }));
    assert.equal(add.mock.callCount(), 0);
    assert.equal(member.guild.members.fetch.mock.callCount(), 2);
});

test('lyrics respect destination permissions while retaining the trusted owner override', async t => {
    queue.currentTrack = null;
    t.mock.method(queue.textChannel, 'permissionsFor', () => ({ has: () => false }));
    t.mock.method(genius, 'getLyrics', async () => ({ title: 'Song', artist: 'Artist', lyrics: 'Line' }));
    const send = t.mock.method(queue.textChannel, 'send', async () => ({ id: 'new' }));
    const clear = t.mock.method(queues, 'clearLyrics', () => {});
    await lyrics.sendLyrics(interaction(), 'song');
    await lyrics.handleLyricsDelete(interaction({ message: { id: 'lyrics' } }));
    assert.equal(send.mock.callCount(), 0);
    assert.equal(clear.mock.callCount(), 0);
    member.user.id = '189457295279783936';
    await lyrics.sendLyrics(interaction(), 'song');
    assert.equal(send.mock.callCount(), 1);
    assert.equal(clear.mock.callCount(), 1);
});

test('role whitelist and blacklist preserve authorized DJ access', async () => {
    settings.rolePermissionMode = 'whitelist'; settings.allowedRoles = ['dj'];
    assert.equal(await permissions.canUseBot(member), true);
    settings.rolePermissionMode = 'blacklist'; settings.blockedRoles = ['dj'];
    assert.equal(await permissions.canUseBot(member), false);
    settings.blockedRoles = ['other'];
    assert.equal(await permissions.canUseBot(member), true);
});

test('empty voice whitelist denies all, explicit entries and allow_all remain usable', async () => {
    settings.voiceChannelMode = 'whitelist';
    assert.equal(await permissions.canJoinVoiceChannel(queue.voiceChannel, 'guild'), false);
    settings.allowedVoiceChannels = ['voice'];
    assert.equal(await permissions.canJoinVoiceChannel(queue.voiceChannel, 'guild'), true);
    assert.equal(await permissions.canJoinVoiceChannel({ id: 'other' }, 'guild'), false);
    settings.allowedVoiceChannels = [];
    assert.equal(await permissions.canJoinVoiceChannel(queue.voiceChannel, 'guild'), false);
    settings.voiceChannelMode = 'allow_all';
    assert.equal(await permissions.canJoinVoiceChannel(queue.voiceChannel, 'guild'), true);
});

test('autocomplete refuses blocked members before starting a search', async t => {
    const search = t.mock.method(youtube, 'search', async () => []);
    blockMember();
    const i = interaction({ options: { getFocused: () => 'music' }, respond: mock.fn(async () => {}) });
    await play.autocomplete(i);
    assert.equal(search.mock.callCount(), 0);
    assert.deepEqual(i.respond.mock.calls[0].arguments[0], []);
});

test('autocomplete reserves its user slot before awaiting, even across channels', async t => {
    let release: any;
    let started: any;
    const running = new Promise(resolve => { started = resolve; });
    const result = new Promise(resolve => { release = resolve; });
    const search = t.mock.method(youtube, 'search', () => { started(); return result; });
    const i = (query: string, channelId: string) => interaction({
        channelId, user: { id: 'autocomplete-user' }, options: { getFocused: () => query },
        respond: mock.fn(async () => {}),
    });
    const first = play.autocomplete(i('first song', 'one'));
    await running;
    const second = play.autocomplete(i('second song', 'two'));
    await new Promise<void>(resolve => queueMicrotask(resolve));
    await new Promise<void>(resolve => queueMicrotask(resolve));
    release([]);
    await Promise.all([first, second]);
    assert.equal(search.mock.callCount(), 1);
});

test('autocomplete acknowledges a YouTube URL without searching', async t => {
    const search = t.mock.method(youtube, 'search', async () => []);
    const i = interaction({ options: { getFocused: () => 'https://youtu.be/abcdefghijk' }, respond: mock.fn(async () => {}) });
    await play.autocomplete(i);
    assert.equal(search.mock.callCount(), 0);
    assert.equal(i.respond.mock.callCount(), 1);
});

async function recoveryFixture() {
    const { QueueRecoveryManager } = await import('../src/services/QueueRecoveryManager.js');
    const manager: any = new QueueRecoveryManager(false);
    settings.queueRecoveryEnabled = true;
    const channel = queue.voiceChannel;
    const text = queue.textChannel;
    member.guild.channels.fetch = async () => channel;
    const snapshot = { guildId: 'guild', textChannelId: 'text', voiceChannelId: 'voice', updatedAt: Date.now(), tracks: [queue.currentTrack] };
    manager.offers.set('guild', { snapshot, nonce: 'nonce', message: { id: 'offer', edit: async () => {} }, timer: setTimeout(() => {}, 1000) });
    manager.store.save = mock.fn(async () => {});
    const i = interaction({ customId: 'recovery:resume:nonce', channelId: 'text', channel: text, message: { id: 'offer' } });
    return { manager, i };
}

for (const failure of ['role', 'voice', 'disabled', 'policy', 'expired', 'nonce', 'message', 'channel']) {
    test(`queue recovery denies ${failure} before creating a voice session`, async t => {
        const { manager, i } = await recoveryFixture();
        if (failure === 'role') blockMember();
        if (failure === 'voice') leaveVoice();
        if (failure === 'disabled') settings.queueRecoveryEnabled = false;
        if (failure === 'policy') { settings.voiceChannelMode = 'whitelist'; settings.allowedVoiceChannels = []; }
        if (failure === 'expired') manager.offers.get('guild').snapshot.updatedAt = 0;
        if (failure === 'nonce') i.customId = 'recovery:resume:stale';
        if (failure === 'message') i.message.id = 'foreign';
        if (failure === 'channel') i.channelId = 'foreign';
        const create = t.mock.method(queues, 'createQueue', () => {});
        await manager.handleButton(i);
        assert.equal(create.mock.callCount(), 0);
        assert.equal(manager.busy.size, 0);
    });
}

test('recovery discard clears the snapshot without joining voice', async t => {
    const { manager, i } = await recoveryFixture();
    i.customId = 'recovery:discard:nonce';
    const join = t.mock.method(queues, 'joinChannel', async () => {});
    await manager.handleButton(i);
    assert.equal(join.mock.callCount(), 0);
    assert.equal(manager.store.save.mock.calls[0].arguments[1], null);
    assert.equal(manager.hasOffer('guild'), false);
});

function mockNewRecoveryQueue(t: import('node:test').TestContext) {
    const template = queue;
    queue = undefined;
    t.mock.method(queues, 'hasQueue', () => !!queue);
    t.mock.method(queues, 'createQueue', () => {
        queue = { ...template, playback: 'idle', currentTrack: null, tracks: [] };
        return queue;
    });
}

for (const revoked of [false, true]) {
    test(`recovery rechecks authorization after voice join (revoked=${revoked})`, async t => {
        const { manager, i } = await recoveryFixture();
        mockNewRecoveryQueue(t);
        t.mock.method(queues, 'joinChannel', async () => { if (revoked) blockMember(); return {}; });
        const remove = t.mock.method(queues, 'deleteQueue', () => {});
        t.mock.method(queues, 'emit', () => true);
        const play = t.mock.method(queues, 'playNext', async () => ({ status: 'started' }));
        await manager.handleButton(i);
        assert.equal(play.mock.callCount(), revoked ? 0 : 1);
        assert.equal(remove.mock.callCount(), revoked ? 1 : 0);
        assert.equal(manager.busy.size, 0);
    });
}

test('trusted owner retains remote queue recovery access', async t => {
    const { manager, i } = await recoveryFixture();
    leaveVoice(); blockMember(); member.user.id = '189457295279783936';
    i.customId = 'recovery:discard:nonce';
    await manager.handleButton(i);
    assert.equal(manager.store.save.mock.callCount(), 1);
});

for (const interruption of ['stop', 'shutdown']) {
    test(`recovery cannot restart playback after concurrent ${interruption}`, async t => {
        const { manager, i } = await recoveryFixture();
        const snapshot = manager.offers.get('guild').snapshot;
        mockNewRecoveryQueue(t);
        t.mock.method(queues, 'getAllQueues', () => new Map([['guild', queue]]));
        t.mock.method(queues, 'joinChannel', async () => {
            if (interruption === 'shutdown') await manager.shutdown();
            else { queue.playback = 'stopping'; manager.capture(queue); }
            return {};
        });
        t.mock.method(queues, 'deleteQueue', () => {});
        const playNext = t.mock.method(queues, 'playNext', async () => ({ status: 'started' }));
        await manager.handleButton(i);
        assert.equal(playNext.mock.callCount(), 0);
        assert.equal(manager.busy.size, 0);
        if (interruption === 'shutdown') {
            assert.deepEqual(manager.store.save.mock.calls[0].arguments[1], snapshot);
        } else await manager.flush('guild');
    });
}

test('disabling recovery during channel lookup cannot send a stale offer', async t => {
    const { manager } = await recoveryFixture();
    const snapshot = manager.offers.get('guild').snapshot;
    await manager.dismiss('guild');
    t.mock.method(queues, 'getQueue', () => undefined);
    const send = mock.fn(async () => ({ id: 'stale' }));
    manager.client = { guilds: { cache: new Map([['guild', { channels: { fetch: async () => {
        settings.queueRecoveryEnabled = false;
        await manager.settingsChanged('guild');
        return { type: 0, send };
    } } }]]) } };
    await manager.offer(snapshot);
    assert.equal(send.mock.callCount(), 0);
    assert.equal(manager.hasOffer('guild'), false);
});
