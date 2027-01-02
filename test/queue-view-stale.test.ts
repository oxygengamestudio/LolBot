import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { after, before, beforeEach, mock, test } from 'node:test';
import type { GuildQueue, Track } from '../src/types/index.js';

// Keep singleton timers, binary probes, audio warmup and cache cleanup offline.
mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
    });
    queueMicrotask(() => child.emit('close', 0));
    return child;
});
syncBuiltinESMExports();

let views: typeof import('../src/services/QueueViewManager.js').queueViewManager;
let queues: any;
let queue: GuildQueue;
let serial = 0;

before(async () => {
    const { guildSettingsManager } = await import('../src/services/GuildSettingsManager.js');
    ({ queueManager: queues } = await import('../src/services/QueueManager.js'));
    ({ queueViewManager: views } = await import('../src/services/QueueViewManager.js'));
    mock.method(guildSettingsManager, 'getSettings', async () => ({ rolePermissionMode: 'allow_all' }));
    mock.method(guildSettingsManager, 'isLocaleConfigured', async () => false);
    mock.method(queues, 'refreshWarmup', () => {});
    mock.method(queues, 'pruneCache', async () => {});
});

function track(id: string): Track {
    return { id, title: id, url: id, duration: 123, thumbnail: '', requestedBy: 'Tester', requestedById: 'member' };
}

beforeEach(() => {
    queues.getAllQueues().delete('guild');
    queue = queues.createQueue('guild', { id: 'text' }, { id: 'voice' });
    queue.tracks = Array.from({ length: 11 }, (_, i) => track(String(i + 1)));
    queue.currentTrack = track('current');
});

after(() => { mock.restoreAll(); syncBuiltinESMExports(); mock.timers.reset(); });

function view(userId = 'member') {
    const message = { id: String(++serial) };
    const member = { guild: { id: 'guild' }, user: { id: userId }, voice: { channelId: 'voice' },
        permissions: { has: () => false } };
    let payload: any;
    let modalId: string;
    function interaction(extra = {}): any {
        return {
            id: String(++serial), message, member, user: member.user, guildId: 'guild', locale: 'en',
            inCachedGuild: () => true, isFromMessage: () => true, isModalSubmit: () => false,
            isButton: () => true, isStringSelectMenu: () => false,
            reply: async (body: any) => {
                if (body.components) payload = body;
                if (body.withResponse) return { interaction: { responseMessageId: message.id } };
            },
            update: async (body: any) => { payload = body; },
            fetchReply: async () => message, deleteReply: async () => {},
            showModal: async (modal: any) => { modalId = modal.toJSON().custom_id; },
            ...extra,
        };
    }
    function component(name: string) {
        const match = payload.components.flatMap((row: any) => row.toJSON().components)
            .find((item: any) => item.custom_id.split(':')[0] === name);
        assert.ok(match, name);
        return match;
    }
    function click(name: string, extra = {}) {
        return views.handleComponentInteraction(interaction({ customId: component(name).custom_id, ...extra }));
    }
    return {
        component, click, interaction,
        open: (extra = {}) => views.show(interaction(extra)),
        select: (position: number, extra = {}) => click('queue_select', {
            isButton: () => false, isStringSelectMenu: () => true, values: [String(position)], ...extra,
        }),
        submit: (position: string, extra = {}) => views.handleModalSubmit(interaction({
            customId: modalId, isButton: () => false, isModalSubmit: () => true, fields: { getTextInputValue: () => position }, ...extra,
        })),
        get payload() { return payload; },
        get modalId() { return modalId; },
    };
}

test('page two cannot turn into a deletion of all ten remaining tracks', async () => {
    const menu = view();
    await menu.open();
    await menu.click('queue_page_2');
    queue.currentTrack = queue.tracks.shift()!;
    const remaining = queue.tracks.slice();
    await menu.click('queue_delete_page');
    assert.equal(queue.tracks.length, 10);
    assert.deepEqual(queue.tracks, remaining);
    assert.equal(menu.component('queue_select').options.length, 10);
    assert.match(menu.payload.content, /try again/i);
    await menu.click('queue_delete_page');
    assert.equal(queue.tracks.length, 0);
});

test('two additions of the same song remain distinct even when reordered', async () => {
    const first = track('same');
    const second = track('same');
    queue.tracks = [first, second];
    const menu = view();
    await menu.open();
    await menu.select(0);
    queue.tracks.reverse();
    await menu.click('queue_delete_selected');
    assert.equal(queue.tracks.length, 2);
    assert.equal(menu.component('queue_delete_selected').disabled, true);
    await menu.select(0);
    await menu.click('queue_delete_selected');
    assert.equal(queue.tracks.length, 1);
    assert.equal(queue.tracks[0], first);
});

test('selection must refer to a visible track on the same revision', async () => {
    const menu = view();
    await menu.open();
    queue.tracks[0] = track('replacement');
    await menu.select(0);
    assert.equal(menu.component('queue_delete_selected').disabled, true);
    const old = menu.component('queue_select').custom_id;
    await menu.select(10);
    assert.equal(menu.component('queue_move').disabled, true);
    await menu.select(1);
    await menu.click('queue_page_2');
    assert.equal(menu.component('queue_move').disabled, true);
    await menu.select(10, { customId: old });
    assert.equal(menu.component('queue_move').disabled, true);
    queue.tracks.shift();
    await menu.select(10);
    assert.equal(menu.component('queue_delete_selected').disabled, true);
    assert.equal(menu.component('queue_select').options.length, 10);
});

test('an addition on another page prevents clearing unseen tracks', async () => {
    const menu = view();
    await menu.open();
    queue.tracks.push(track('new'));
    await menu.click('queue_delete_all', { locale: 'fr' });
    assert.equal(queue.tracks.length, 12);
    assert.match(menu.payload.content, /réessaie/i);
    await menu.click('queue_delete_all');
    assert.equal(queue.tracks.length, 0);
    assert.equal(menu.payload.content, null);
});

test('another member moving a song invalidates the first member’s delete button', async () => {
    const first = view();
    const second = view('other');
    await first.open();
    await second.open();
    await first.select(0);
    await second.select(1);
    await second.click('queue_move');
    const moved = queue.tracks[1];
    await second.submit('debut');
    assert.equal(queue.tracks[0], moved);
    await first.click('queue_delete_selected');
    assert.equal(queue.tracks.length, 11);
    assert.equal(queue.tracks[0], moved);
});

test('a late delete cannot apply to the next selection or page', async () => {
    const menu = view();
    await menu.open();
    await menu.select(0);
    const oldDelete = menu.component('queue_delete_selected').custom_id;
    await menu.select(1);
    await menu.click('queue_delete_selected', { customId: oldDelete });
    assert.equal(queue.tracks.length, 11);
    const oldPage = menu.component('queue_delete_page').custom_id;
    await menu.click('queue_page_2');
    await menu.click('queue_delete_page', { customId: oldPage });
    assert.equal(queue.tracks.length, 11);
    await menu.click('queue_delete_page');
    assert.equal(queue.tracks.length, 10);
});

test('move submission is bound to the displayed selection, tracks and modal', async () => {
    const menu = view();
    await menu.open();
    await menu.select(1);
    queue.tracks.reverse();
    await menu.click('queue_move');
    assert.equal(menu.modalId, undefined);
    const original = queue.tracks.slice();
    await menu.select(1);
    await menu.click('queue_move');
    await menu.select(2);
    await menu.submit('fin');
    assert.deepEqual(queue.tracks, original);
    await menu.select(1);
    await menu.click('queue_move');
    const older = menu.modalId;
    await menu.click('queue_move');
    await menu.submit('fin', { customId: older });
    assert.deepEqual(queue.tracks, original);
    await menu.select(1);
    await menu.click('queue_move');
    queue.tracks.push(track('added'));
    await menu.submit('fin');
    assert.equal(queue.tracks[1], original[1]);
    assert.equal(menu.component('queue_move').disabled, true);
});

test('session replacement during the voice check invalidates even identical tracks', async () => {
    const menu = view();
    await menu.open();
    const replacement = { ...queue };
    const member = menu.interaction().member;
    Object.defineProperty(member.voice, 'channelId', { get() {
        queues.getAllQueues().set('guild', replacement);
        return 'voice';
    } });
    await menu.click('queue_delete_all', { member });
    assert.equal(queues.getQueue('guild'), replacement);
    assert.equal(replacement.tracks.length, 11);
    assert.ok(menu.payload.content);
});

test('concurrent clicks and a rejected edit cannot replay a page deletion', async () => {
    const menu = view();
    await menu.open();
    const started = Promise.withResolvers<void>();
    const edit = Promise.withResolvers<void>();
    const pending = menu.click('queue_delete_page', { update: () => { started.resolve(); return edit.promise; } });
    await started.promise;
    await menu.click('queue_delete_page');
    assert.equal(queue.tracks.length, 1);
    edit.reject(new Error('edit failed'));
    await assert.rejects(pending, /edit failed/);
    await menu.click('queue_delete_page');
    assert.equal(queue.tracks.length, 1);
    assert.equal(menu.component('queue_select').options.length, 1);
});

for (const stage of ['open', 'update']) {
    test(`late ${stage} reply cannot replace the newer view`, async () => {
        const old = view();
        const latest = view();
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const delay = async () => { started.resolve(); await release.promise; };
        if (stage === 'update') await old.open();
        const pending = stage === 'open'
            ? old.open({ reply: async (body: any) => { await delay(); return old.interaction().reply(body); } })
            : old.select(0, { update: async (body: any) => {
                await delay();
                await old.interaction().update(body);
            } });
        await started.promise;
        await latest.open();
        release.resolve();
        await pending;
        await old.click('queue_delete_all');
        assert.equal(queue.tracks.length, 11);
        await latest.click('queue_delete_all');
        assert.equal(queue.tracks.length, 0);
    });
}

test('an edit completing after expiry cannot revive a view', async () => {
    const { config } = await import('../src/config.js');
    const menu = view();
    await menu.open();
    const started = Promise.withResolvers<void>();
    const edit = Promise.withResolvers<void>();
    let rendered: any;
    const pending = menu.select(0, { update: (body: any) => {
        rendered = body;
        started.resolve();
        return edit.promise;
    } });
    await started.promise;
    mock.timers.tick(config.audio.ephemeralInteractiveDeleteDelay + 1);
    edit.resolve();
    await pending;
    const button = rendered.components.at(-1).toJSON().components[0];
    assert.match(button.custom_id, /^queue_delete_selected:/);
    await menu.click('queue_delete_selected', { customId: button.custom_id });
    assert.equal(queue.tracks.length, 11);
});

for (const mode of ['callback', 'resource', 'deferred', 'followup', 'fallback']) {
    test(`queue uses the ${mode} message ID and expires the correct reply`, async () => {
        const { config } = await import('../src/config.js');
        const menu = view('open-' + mode);
        const { message } = menu.interaction();
        const calls: string[] = [];
        const deletes: string[] = [];
        const save = async (payload: any) => {
            assert.deepEqual(payload.allowedMentions, { parse: [] });
            await menu.interaction().reply(payload);
        };
        await menu.open({
            deferred: mode === 'deferred',
            replied: mode === 'followup',
            reply: async (body: any) => {
                calls.push('POST');
                assert.equal(body.withResponse, true);
                assert.equal(body.flags, 64);
                await save(body);
                if (mode === 'resource') return { interaction: {}, resource: { message } };
                return { interaction: { responseMessageId: mode === 'fallback' ? null : message.id } };
            },
            editReply: async (body: any) => { calls.push('PATCH'); await save(body); return message; },
            followUp: async (body: any) => { calls.push('POST'); await save(body); return message; },
            fetchReply: async () => { calls.push('GET'); return message; },
            deleteReply: async () => { deletes.push('original'); },
            webhook: { deleteMessage: async (id: string) => { deletes.push(id); } },
        });
        assert.deepEqual(calls, mode === 'deferred' ? ['PATCH'] : mode === 'fallback' ? ['POST', 'GET'] : ['POST']);
        assert.equal(views['views'].get(message.id)?.userId, menu.interaction().user.id);
        assert.deepEqual(deletes, []);
        mock.timers.tick(config.audio.ephemeralInteractiveDeleteDelay + 1);
        assert.deepEqual(deletes, [mode === 'followup' ? message.id : 'original']);
        assert.equal(views['views'].has(message.id), false);
    });
}

test('informational queue replies skip retrieval and still expire', async () => {
    const { config } = await import('../src/config.js');
    const menu = view();
    queues.getAllQueues().delete('guild');
    const calls: string[] = [];
    await menu.open({
        reply: async (body: any) => { calls.push('reply'); assert.ok(!body.withResponse); },
        fetchReply: async () => { calls.push('fetch'); },
        deleteReply: async () => { calls.push('delete'); },
    });
    mock.timers.tick(config.audio.ephemeralInfoDeleteDelay + 1);
    assert.deepEqual(calls, ['reply', 'delete']);
});

test('missing callback ID and failed fallback remove the untracked reply', async () => {
    const menu = view();
    const calls: string[] = [];
    await menu.open({
        reply: async () => ({ interaction: {} }),
        fetchReply: async () => { calls.push('fetch'); throw new Error('gone'); },
        deleteReply: async () => { calls.push('delete'); },
    });
    assert.deepEqual(calls, ['fetch', 'delete']);
});

test('reading an ephemeral callback drops only its message from the local cache', async () => {
    const { replyEphemeralWithId } = await import('../src/utils/commandHelpers.js');
    const cache = new Map([['player', {}], ['prompt', {}]]);
    const message = { id: 'prompt', channel: { messages: { cache } } };
    const interaction = view().interaction({
        reply: async () => ({ resource: { message }, interaction: { responseMessageId: 'prompt' } }),
        fetchReply: async () => assert.fail('an ID was already returned'),
    });
    assert.equal(await replyEphemeralWithId(interaction, { content: 'Options' }), 'prompt');
    assert.deepEqual([...cache.keys()], ['player']);
});

test('a late or unidentified settings reply can only delete itself', async () => {
    const { SettingsPromptSender } = await import('../src/utils/commandHelpers.js');
    const registered: string[] = [];
    const deleted: string[] = [];
    const prompts = new SettingsPromptSender((_interaction, id) => registered.push(id));
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<{ id: string }>();
    const slow = prompts.send(view().interaction({
        reply: async () => ({}),
        fetchReply: async () => { started.resolve(); return pending.promise; },
        deleteReply: async () => { deleted.push('slow'); },
    }), {});
    await started.promise;
    await prompts.send(view().interaction({
        reply: async () => ({ interaction: { responseMessageId: 'new' } }),
        deleteReply: async () => { deleted.push('new'); },
    }), {});
    pending.resolve({ id: 'slow' });
    await slow;
    await prompts.send(view().interaction({
        reply: async () => ({}),
        fetchReply: async () => { throw new Error('unavailable'); },
        deleteReply: async () => { deleted.push('missing'); },
    }), {});
    assert.deepEqual(registered, ['new']);
    assert.deepEqual(deleted, ['slow', 'missing']);
    assert.equal(prompts['pending'].size, 0);
});

test('settings requests are independent across guilds and invalidated on shutdown', async () => {
    const { SettingsPromptSender } = await import('../src/utils/commandHelpers.js');
    const registered: string[] = [];
    const prompts = new SettingsPromptSender((_interaction, id) => registered.push(id));
    const delayed = Promise.withResolvers<{ interaction: { responseMessageId: string } }>();
    const old = prompts.send(view().interaction({ reply: () => delayed.promise }), {});
    await prompts.send(view().interaction({
        guildId: 'other', reply: async () => ({ interaction: { responseMessageId: 'second' } }),
    }), {});
    delayed.resolve({ interaction: { responseMessageId: 'first' } });
    await old;
    const discard = mock.fn(async () => {});
    const onShutdown = prompts.send(view().interaction({ deleteReply: discard }), {});
    prompts.clear();
    await onShutdown;
    assert.equal(discard.mock.callCount(), 1);
    assert.deepEqual(registered, ['second', 'first']);
});
