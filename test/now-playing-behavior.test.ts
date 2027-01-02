import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as flushUpdates } from 'node:timers/promises';
import type { GuildQueue, Track } from '../src/types/index.js';

const testDataDir = join(tmpdir(), `lolbot-now-playing-${process.pid}`);
process.env.NODE_ENV = 'test';
process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || 'test-token';
process.env.DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || '123456789012345678';
process.env.DATA_DIR = testDataDir;

let queueManager: any;
let nowPlayingManager: any;
let guildSettingsManager: any;
let stopCommand: typeof import('../src/commands/stop.js');

function currentTrack(id: string): Track {
    return {
        id,
        provider: 'youtube',
        sourceId: id,
        canonicalUrl: `https://www.youtube.com/watch?v=${id}`,
        title: `Track ${id}`,
        url: `https://www.youtube.com/watch?v=${id}`,
        duration: 180,
        thumbnail: '',
        requestedBy: 'Tester',
        requestedById: '200000000000000001',
    };
}

function createQueue(
    guildId: string,
    edit: (payload: { components: any[] }) => Promise<unknown>,
    deleteMessage: () => Promise<unknown> = async () => undefined
): GuildQueue {
    const queue = {
        guildId,
        textChannel: { send: async () => undefined },
        voiceChannel: { id: `voice-${guildId}` },
        connection: null,
        player: null,
        tracks: [],
        currentTrack: currentTrack(guildId),
        playback: 'playing',
        pauseReason: null,
        volume: 100,
        nowPlayingMessage: { id: `card-${guildId}`, edit, delete: deleteMessage },
        lyricsMessages: [],
        lyricsTrackId: null,
        startedAt: Date.now() - 10_000,
        pausedAt: null,
        totalPausedTime: 0,
        isReconnecting: false,
        reconnectAttempts: 0,
        shouldKeepConnection: true,
        isManualDisconnect: false,
        lastStartMetrics: null,
    } as unknown as GuildQueue;
    queueManager.queues.set(guildId, queue);
    return queue;
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(predicate(), true, 'condition asynchrone non atteinte avant le délai du test');
}

function resetManager(): void {
    for (const timer of nowPlayingManager.updateIntervals.values()) clearInterval(timer);
    for (const { timer } of nowPlayingManager.retryTimers.values()) clearTimeout(timer);
    nowPlayingManager.updateIntervals.clear();
    nowPlayingManager.retryTimers.clear();
    nowPlayingManager.retryAttempts.clear();
    nowPlayingManager.pendingUpdates.clear();
    nowPlayingManager.pendingActions.clear();
    nowPlayingManager.preferRefresh = false;
    nowPlayingManager.nowPlayingDeletes.clear();
    nowPlayingManager.renders = new WeakMap();
    nowPlayingManager.controls = new WeakMap();
    nowPlayingManager.confirmedCards = new WeakMap();
    nowPlayingManager.generations = new WeakMap();
    nowPlayingManager.retryBaseDelayMs = 1_000;
    nowPlayingManager.retryMaxDelayMs = 30_000;
    nowPlayingManager.retryJitterMs = 250;
    queueManager.queues.clear();
}

before(async () => {
    await mkdir(testDataDir, { recursive: true });
    ({ queueManager } = await import('../src/services/QueueManager.js'));
    ({ nowPlayingManager } = await import('../src/services/NowPlayingManager.js'));
    ({ guildSettingsManager } = await import('../src/services/GuildSettingsManager.js'));
    stopCommand = await import('../src/commands/stop.js');
    const { config } = await import('../src/config.js');
    config.audio.ephemeralInfoDeleteDelay = 1;
});

afterEach(async () => {
    await waitFor(() => nowPlayingManager.updatesInFlight === 0);
    resetManager();
});

after(async () => {
    resetManager();
    await rm(testDataDir, { recursive: true, force: true });
});

test('periodic updates stay suppressed while a Now Playing retry backoff is active', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    nowPlayingManager.retryBaseDelayMs = 60;
    nowPlayingManager.retryMaxDelayMs = 60;
    nowPlayingManager.retryJitterMs = 0;
    let editCalls = 0;
    const queue = createQueue('guild-now-playing-backoff', async () => {
        editCalls += 1;
        throw new Error('temporary Discord failure');
    });

    await nowPlayingManager.updateNowPlaying(queue);
    assert.ok(nowPlayingManager.retryTimers.has(queue.guildId));
    assert.equal(editCalls, 1);

    for (let index = 0; index < 5; index += 1) {
        nowPlayingManager.scheduleUpdate(queue);
    }
    t.mock.timers.tick(59);
    await flushUpdates();
    assert.equal(editCalls, 1, 'les ticks périodiques ne doivent pas contourner le backoff');

    t.mock.timers.tick(1);
    await flushUpdates();
    assert.equal(editCalls, 2);
    nowPlayingManager.stopUpdateInterval(queue.guildId);
});

test('permanent Discord errors disable updates without scheduling retries', async () => {
    let editCalls = 0;
    const queue = createQueue('guild-now-playing-permanent', async () => {
        editCalls += 1;
        throw { code: 50013, status: 403 };
    });

    nowPlayingManager.scheduleUpdate(queue);
    await waitFor(() => editCalls === 1 && nowPlayingManager.updatesInFlight === 0);

    assert.equal(queue.nowPlayingMessage, null);
    assert.equal(nowPlayingManager.retryTimers.has(queue.guildId), false);
    assert.equal(nowPlayingManager.retryAttempts.has(queue.guildId), false);
});

test('transient Now Playing failures stop after five bounded retries', async () => {
    nowPlayingManager.retryBaseDelayMs = 1;
    nowPlayingManager.retryMaxDelayMs = 1;
    nowPlayingManager.retryJitterMs = 0;
    let editCalls = 0;
    const queue = createQueue('guild-now-playing-retry-cap', async () => {
        editCalls += 1;
        throw new Error('temporary Discord failure');
    });

    nowPlayingManager.scheduleUpdate(queue);
    await waitFor(() => queue.nowPlayingMessage === null, 1_000);

    assert.equal(editCalls, 6, 'un essai initial et cinq retries sont autorisés');
    assert.equal(nowPlayingManager.retryTimers.has(queue.guildId), false);
    assert.equal(nowPlayingManager.retryAttempts.has(queue.guildId), false);
});

test('concurrent Now Playing cleanup deletes one Discord message and awaits the same operation', async () => {
    let deleteCalls = 0;
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
    const queue = createQueue(
        'guild-now-playing-idempotent-delete',
        async () => undefined,
        async () => {
            deleteCalls += 1;
            await deleteGate;
        }
    );

    const firstDelete = nowPlayingManager.deleteNowPlaying(queue);
    const secondDelete = nowPlayingManager.deleteNowPlaying(queue);
    assert.equal(queue.nowPlayingMessage, null, 'la référence doit être retirée avant le premier await');
    assert.equal(deleteCalls, 1);

    releaseDelete();
    await Promise.all([firstDelete, secondDelete]);
    assert.equal(deleteCalls, 1);
    assert.equal(nowPlayingManager.nowPlayingDeletes.has(queue.guildId), false);
});

test('slow cleanup never deletes a replacement Now Playing message created while it waits', async () => {
    let oldDeleteCalls = 0;
    let replacementDeleteCalls = 0;
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
    const queue = createQueue(
        'guild-now-playing-replacement',
        async () => undefined,
        async () => {
            oldDeleteCalls += 1;
            await deleteGate;
        }
    );

    const firstDelete = nowPlayingManager.deleteNowPlaying(queue);
    const coalescedDelete = nowPlayingManager.deleteNowPlaying(queue);
    const replacementMessage = {
        edit: async () => undefined,
        delete: async () => { replacementDeleteCalls += 1; },
    };
    queue.nowPlayingMessage = replacementMessage as never;

    releaseDelete();
    await Promise.all([firstDelete, coalescedDelete]);

    assert.equal(oldDeleteCalls, 1);
    assert.equal(replacementDeleteCalls, 0);
    assert.equal(queue.nowPlayingMessage, replacementMessage);
});

test('Now Playing identifies SoundCloud, links the canonical track, and shows the uploader', () => {
    const queue = createQueue('guild-now-playing-soundcloud', async () => undefined);
    queue.currentTrack = {
        ...currentTrack('soundcloud:2011421339'),
        provider: 'soundcloud',
        sourceId: '2011421339',
        canonicalUrl: 'https://soundcloud.com/skorxh/audio-dealer',
        url: 'https://soundcloud.com/skorxh/audio-dealer',
        title: 'Audio Dealer',
        channelTitle: '$KORCH',
    };

    const components = nowPlayingManager.createNowPlayingComponents(queue, 'fr');
    const content = String(components[0]?.components?.[0]?.content ?? '');
    assert.match(content, /\[Audio Dealer\]\(https:\/\/soundcloud\.com\/skorxh\/audio-dealer\)/);
    assert.match(content, /SoundCloud · \$KORCH/);
});

test('concurrent player refreshes coalesce without overlapping Discord edits', async () => {
    let active = 0;
    let maximum = 0;
    let calls = 0;
    const queue = createQueue('guild-coalesced', async () => {
        maximum = Math.max(maximum, ++active);
        calls += 1;
        await new Promise(resolve => setTimeout(resolve, 10));
        active -= 1;
    });
    await Promise.all(Array.from({ length: 20 }, () => nowPlayingManager.updateNowPlaying(queue)));
    assert.equal(maximum, 1);
    assert.ok(calls <= 2);
});

test('a slow guild keeps one slot and renders its latest state after another guild starts', async (t) => {
    t.mock.method(queueManager, 'getCurrentTime', () => 10);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const edits: string[] = [];
    let otherEdits = 0;
    const slow = createQueue('guild-slow', async ({ components }) => {
        edits.push(components[0].components[0].content);
        await gate;
    });
    const other = createQueue('guild-other', async () => { otherEdits += 1; });

    try {
        nowPlayingManager.scheduleUpdate(slow);
        await flushUpdates();
        assert.equal(edits.length, 1);
        slow.volume = 80;
        nowPlayingManager.scheduleUpdate(slow);
        slow.volume = 45;
        slow.playback = 'paused';
        queueManager.emit('trackPaused', slow);
        const slots = nowPlayingManager.updatesInFlight;
        nowPlayingManager.scheduleUpdate(other);
        await flushUpdates();
        assert.deepEqual({ slots, otherEdits, slowEdits: edits.length }, { slots: 1, otherEdits: 1, slowEdits: 1 });
    } finally {
        release();
        await flushUpdates();
    }

    assert.equal(edits.length, 2);
    assert.match(edits[1], /⏸️/);
    assert.match(edits[1], /45%/);
    assert.equal(otherEdits, 1);
});

test('two busy guilds defer a third and stopping one cancels its pending refresh', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const calls: string[] = [];
    const first = createQueue('guild-first', async () => {
        calls.push('first');
        await gate;
        throw new Error('late failure after stop');
    });
    const second = createQueue('guild-second', async () => { calls.push('second'); await gate; });
    const third = createQueue('guild-third', async () => { calls.push('third'); });
    try {
        nowPlayingManager.scheduleUpdate(first);
        nowPlayingManager.scheduleUpdate(second);
        await flushUpdates();
        first.volume = 25;
        nowPlayingManager.scheduleUpdate(first);
        nowPlayingManager.scheduleUpdate(third);
        await flushUpdates();
        assert.deepEqual(calls, ['first', 'second']);
        first.playback = 'stopping';
        const stopped = nowPlayingManager.deleteNowPlaying(first);
        release();
        await stopped;
        await flushUpdates();
        assert.deepEqual(calls, ['first', 'second', 'third']);
        assert.equal(first.nowPlayingMessage, null);
        assert.equal(nowPlayingManager.retryTimers.has(first.guildId), false);
        assert.equal(nowPlayingManager.pendingUpdates.size, 0);
    } finally {
        release();
    }
});

async function withBusyEditSlots(run: (releaseOne: () => void, releaseSlow: () => void) => Promise<void>) {
    const slow = createGate();
    const start = createGate();
    const both = Promise.all([
        nowPlayingManager.updateNowPlaying(createQueue('slow', () => slow.promise)),
        nowPlayingManager.updateNowPlaying(createQueue('start', () => start.promise)),
    ]);
    try {
        await flushUpdates();
        assert.equal(nowPlayingManager.updatesInFlight, 2);
        await run(start.resolve, slow.resolve);
    } finally {
        start.resolve();
        slow.resolve();
        await both;
    }
}

test('new cards alternate with progress in FIFO order even with one slot blocked and more arrivals', async () => {
    const calls: string[] = [];
    const refresh = (id: string) => nowPlayingManager.updateNowPlaying(createQueue(id, async () => { calls.push(id); }));
    const send = (id: string) => {
        const queue = createQueue(id, async () => undefined);
        const message = queue.nowPlayingMessage;
        queue.nowPlayingMessage = null;
        queue.textChannel.send = (async () => {
            calls.push(id);
            if (id === 'new1') {
                void send('new3');
                void refresh('tick3');
            }
            return message;
        }) as never;
        return nowPlayingManager.createOrUpdateNowPlaying(queue);
    };
    await withBusyEditSlots(async releaseOne => {
        const work = [refresh('tick1'), refresh('tick2'), send('new1'), send('new2')];
        releaseOne();
        await Promise.all(work);
        await flushUpdates();
        assert.deepEqual(calls, ['new1', 'tick1', 'new2', 'tick2', 'new3', 'tick3']);
        assert.equal(nowPlayingManager.updatesInFlight, 1);
    });
});

test('a promoted tick joins the action tail once and track end resolves all cancelled waiters', async (t) => {
    t.mock.method(queueManager, 'getCurrentTime', () => 10);
    const calls: string[] = [];
    const card = (id: string) => createQueue(id, async () => { calls.push(id); });
    const promoted = card('promoted');
    await nowPlayingManager.updateNowPlaying(promoted);
    calls.length = 0;
    await withBusyEditSlots(async releaseOne => {
        const cancelled = card('cancelled');
        const tick = nowPlayingManager.updateNowPlaying(cancelled);
        const action = nowPlayingManager.createOrUpdateNowPlaying(cancelled);
        nowPlayingManager.onTrackEnd(cancelled);
        await Promise.all([tick, action]);

        const work = [
            nowPlayingManager.updateNowPlaying(promoted),
            nowPlayingManager.updateNowPlaying(card('tick')),
            nowPlayingManager.createOrUpdateNowPlaying(card('older')),
            nowPlayingManager.createOrUpdateNowPlaying(promoted),
            nowPlayingManager.createOrUpdateNowPlaying(card('later')),
            nowPlayingManager.createOrUpdateNowPlaying(promoted),
            nowPlayingManager.updateNowPlaying(promoted),
        ];
        releaseOne();
        await Promise.all(work);
        assert.deepEqual(calls, ['older', 'tick', 'promoted', 'later']);
        assert.equal(nowPlayingManager.pendingActions.size + nowPlayingManager.pendingUpdates.size, 0);
    });
});

test('periodic refreshes only edit changed content on the same confirmed card', async (t) => {
    let seconds = 10;
    t.mock.method(queueManager, 'getCurrentTime', () => seconds);
    let edits = 0;
    const queue = createQueue('guild-unchanged', async () => { edits += 1; });
    const refresh = async () => {
        nowPlayingManager.scheduleUpdate(queue);
        await flushUpdates();
    };
    for (let tick = 0; tick < 10; tick += 1) await refresh();
    assert.equal(edits, 1);
    seconds += 1;
    await refresh();
    queue.tracks.push(currentTrack('queued'));
    await refresh();
    queue.currentTrack!.thumbnail = 'https://example.org/cover.jpg';
    await refresh();
    await refresh();
    assert.equal(edits, 4);

    const replacement = { edit: async () => { edits += 1; } };
    queue.nowPlayingMessage = replacement as never;
    await refresh();
    assert.equal(edits, 5);
});

test('a queued track start survives a failed refresh without bypassing retry_after', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let edits = 0;
    const queue = createQueue('guild-pending-start', async () => {
        if (++edits === 1) throw { status: 429, retry_after: 3 };
    });
    await Promise.all([
        nowPlayingManager.updateNowPlaying(queue),
        nowPlayingManager.createOrUpdateNowPlaying(queue),
    ]);
    queueManager.emit('trackPaused', queue);
    await nowPlayingManager.updateNowPlaying(queue);
    assert.equal(nowPlayingManager.retryTimers.get(queue.guildId)?.request, 'createOrUpdate');
    t.mock.timers.tick(2_999);
    await flushUpdates();
    assert.equal(edits, 1);
    t.mock.timers.tick(1);
    await flushUpdates();
    assert.equal(edits, 2);
    assert.equal(nowPlayingManager.retryTimers.size, 0);
});

test('a failed edit waits for retry_after and retries the latest state even if it matches the previous card', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(queueManager, 'getCurrentTime', () => 10);
    const edits: string[] = [];
    const queue = createQueue('guild-retry-latest', async ({ components }) => {
        edits.push(components[0].components[0].content);
        if (edits.length === 2) throw { status: 429, retry_after: 3 };
    });
    await nowPlayingManager.updateNowPlaying(queue);
    queue.volume = 50;
    nowPlayingManager.scheduleUpdate(queue);
    await flushUpdates();
    queue.volume = 100;
    nowPlayingManager.scheduleUpdate(queue);
    await nowPlayingManager.updateNowPlaying(queue);
    t.mock.timers.tick(2_999);
    await flushUpdates();
    assert.equal(edits.length, 2);
    t.mock.timers.tick(1);
    await flushUpdates();
    assert.equal(edits.length, 3);
    assert.equal(edits[2], edits[0]);
    assert.match(edits[1], /50%/);
    assert.equal(nowPlayingManager.retryAttempts.has(queue.guildId), false);
    await nowPlayingManager.updateNowPlaying(queue);
    assert.equal(edits.length, 3);
});

test('a deleted Discord card is recreated once and the new send confirms its contents', async (t) => {
    t.mock.method(queueManager, 'getCurrentTime', () => 10);
    let edits = 0;
    let sends = 0;
    const queue = createQueue('guild-missing-message', async () => {
        edits += 1;
        if (edits === 2) throw { code: 10008 };
    });
    const replacement = { edit: async () => { edits += 1; } };
    queue.textChannel.send = (async () => { sends += 1; return replacement; }) as never;
    await nowPlayingManager.updateNowPlaying(queue);
    queue.volume = 42;
    await nowPlayingManager.updateNowPlaying(queue);
    assert.equal(queue.nowPlayingMessage, replacement);
    nowPlayingManager.scheduleUpdate(queue);
    await flushUpdates();
    assert.deepEqual({ sends, edits }, { sends: 1, edits: 2 });
});

test('a pause during the first send is displayed once and stable pause skips interval work', async (t) => {
    const { config } = await import('../src/config.js');
    t.mock.timers.enable({ apis: ['setInterval'] });
    const getTime = t.mock.method(queueManager, 'getCurrentTime', () => 10);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const edits: string[] = [];
    const queue = createQueue('guild-pause-during-send', async ({ components }) => {
        edits.push(components[0].components[0].content);
    });
    const message = queue.nowPlayingMessage;
    queue.nowPlayingMessage = null;
    queue.textChannel.send = (async () => { await gate; return message; }) as never;
    const creation = nowPlayingManager.onTrackStart(queue);
    await flushUpdates();
    queue.playback = 'paused';
    queueManager.emit('trackPaused', queue);
    release();
    await creation;
    await flushUpdates();
    assert.equal(edits.length, 1);
    assert.match(edits[0], /⏸️/);
    const renders = getTime.mock.callCount();
    t.mock.timers.tick(config.audio.updateInterval * 3);
    await flushUpdates();
    assert.equal(getTime.mock.callCount(), renders);
    queue.playback = 'playing';
    await nowPlayingManager.onTrackStart(queue);
    assert.equal(edits.length, 2);
    assert.match(edits[1], /▶️/);
    nowPlayingManager.onTrackEnd(queue);
});

test('a replacement session does not inherit the previous retry delay', async (t) => {
    t.mock.method(queueManager, 'getCurrentTime', () => 10);
    const old = createQueue('guild-replaced-backoff', async () => { throw new Error('offline'); });
    await nowPlayingManager.updateNowPlaying(old);
    assert.equal(nowPlayingManager.retryTimers.has(old.guildId), true);
    let edits = 0;
    const replacement = createQueue(old.guildId, async () => { edits += 1; });
    nowPlayingManager.scheduleUpdate(replacement);
    await flushUpdates();
    assert.equal(edits, 1);
    assert.equal(nowPlayingManager.retryTimers.has(old.guildId), false);
    assert.equal(nowPlayingManager.retryAttempts.has(old.guildId), false);
});

test('stop during slow message creation removes the late message and leaves no timer', async () => {
    let release!: (value: unknown) => void;
    let sends = 0;
    let deletes = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const queue = createQueue('guild-late-send', async () => undefined);
    queue.nowPlayingMessage = null;
    queue.textChannel.send = (async () => { sends += 1; return gate; }) as never;
    const creation = nowPlayingManager.onTrackStart(queue);
    await waitFor(() => sends === 1);
    queue.currentTrack = null;
    queue.playback = 'stopping';
    const deletion = nowPlayingManager.deleteNowPlaying(queue);
    const coalescedDeletion = nowPlayingManager.deleteNowPlaying(queue);
    release({ delete: async () => { deletes += 1; } });
    await Promise.all([creation, deletion, coalescedDeletion]);
    assert.equal(deletes, 1);
    assert.equal(queue.nowPlayingMessage, null);
    assert.equal(nowPlayingManager.updateIntervals.has(queue.guildId), false);
});

test('starting an update interval does not reset a pending Discord retry', async () => {
    const queue = createQueue('guild-start-with-retry', async () => {
        throw new Error('temporary initial edit failure');
    });
    await nowPlayingManager.onTrackStart(queue);

    assert.equal(nowPlayingManager.updateIntervals.has(queue.guildId), true);
    assert.equal(nowPlayingManager.retryTimers.has(queue.guildId), true);
    assert.equal(nowPlayingManager.retryAttempts.get(queue.guildId), 1);
});

test('a track ending during locale lookup never sends a stale card', async () => {
    let releaseLocale!: () => void;
    let enteredLocale = false;
    let sends = 0;
    const localeGate = new Promise<void>((resolve) => { releaseLocale = resolve; });
    const queue = createQueue('guild-ended-during-locale', async () => undefined);
    queue.nowPlayingMessage = null;
    queue.textChannel.send = (async () => { sends += 1; }) as never;
    const originalGetSettings = guildSettingsManager.getSettings;
    guildSettingsManager.getSettings = async (guildId: string) => {
        enteredLocale = true;
        await localeGate;
        return guildSettingsManager.getDefaults(guildId);
    };

    try {
        const creation = nowPlayingManager.onTrackStart(queue);
        await waitFor(() => enteredLocale);
        queue.currentTrack = null;
        nowPlayingManager.onTrackEnd(queue);
        releaseLocale();
        await creation;
        assert.equal(sends, 0);
        assert.equal(nowPlayingManager.updateIntervals.has(queue.guildId), false);
    } finally {
        releaseLocale();
        guildSettingsManager.getSettings = originalGetSettings;
    }
});

test('simultaneous Now Playing creations send one card without overlapping requests', async () => {
    let releaseSend!: (message: unknown) => void;
    let sends = 0;
    let edits = 0;
    const sendGate = new Promise((resolve) => { releaseSend = resolve; });
    const queue = createQueue('guild-double-create', async () => undefined);
    queue.nowPlayingMessage = null;
    queue.textChannel.send = (async () => { sends += 1; return sendGate; }) as never;
    const creations = [nowPlayingManager.createOrUpdateNowPlaying(queue)];
    await waitFor(() => sends === 1);
    creations.push(...Array.from({ length: 9 }, () => nowPlayingManager.createOrUpdateNowPlaying(queue)));
    const message = { edit: async () => { edits += 1; }, delete: async () => undefined };
    releaseSend(message);
    await Promise.all(creations);
    assert.equal(sends, 1);
    assert.equal(edits, 1, 'les demandes simultanées fusionnent leur rafraîchissement');
    assert.equal(queue.nowPlayingMessage, message);
});

test('a slow previous-track send is deleted and the next track gets its own card', async () => {
    let releaseOldSend!: (message: unknown) => void;
    let sends = 0;
    let oldDeletes = 0;
    let nextDeletes = 0;
    const sendGate = new Promise((resolve) => { releaseOldSend = resolve; });
    const queue = createQueue('guild-track-transition-send', async () => undefined);
    const nextMessage = {
        edit: async () => undefined,
        delete: async () => { nextDeletes += 1; },
    };
    queue.nowPlayingMessage = null;
    queue.textChannel.send = (async () => {
        sends += 1;
        return sends === 1 ? sendGate : nextMessage;
    }) as never;

    const oldCreation = nowPlayingManager.onTrackStart(queue);
    await waitFor(() => sends === 1);
    queue.currentTrack = null;
    nowPlayingManager.onTrackEnd(queue);
    const cleanup = nowPlayingManager.deleteNowPlaying(queue);
    queue.currentTrack = currentTrack('next-track');
    const nextCreation = nowPlayingManager.onTrackStart(queue);
    releaseOldSend({ delete: async () => { oldDeletes += 1; } });
    await Promise.all([oldCreation, cleanup, nextCreation]);

    assert.equal(sends, 2);
    assert.equal(oldDeletes, 1);
    assert.equal(nextDeletes, 0, 'le nettoyage ancien ne doit pas capturer la carte suivante après await');
    assert.equal(queue.nowPlayingMessage, nextMessage);
    assert.equal(nowPlayingManager.updateIntervals.has(queue.guildId), true);
});

test('a deleted queue cleans its late send without starting an update interval', async () => {
    let releaseSend!: (message: unknown) => void;
    let sends = 0;
    let deletes = 0;
    const sendGate = new Promise((resolve) => { releaseSend = resolve; });
    const queue = createQueue('guild-deleted-during-send', async () => undefined);
    queue.nowPlayingMessage = null;
    queue.textChannel.send = (async () => { sends += 1; return sendGate; }) as never;
    const creation = nowPlayingManager.onTrackStart(queue);
    await waitFor(() => sends === 1);
    queueManager.queues.delete(queue.guildId);
    const cleanup = nowPlayingManager.deleteNowPlaying(queue);
    releaseSend({ delete: async () => { deletes += 1; } });
    await Promise.all([creation, cleanup]);

    assert.equal(deletes, 1);
    assert.equal(queue.nowPlayingMessage, null);
    assert.equal(nowPlayingManager.updateIntervals.has(queue.guildId), false);
});

test('a replaced queue keeps its new card, interval, and retry when the old send completes', async () => {
    let releaseSend!: (message: unknown) => void;
    let sends = 0;
    let deletes = 0;
    let replacementDeletes = 0;
    const sendGate = new Promise((resolve) => { releaseSend = resolve; });
    const oldQueue = createQueue('guild-replaced-during-send', async () => undefined);
    oldQueue.nowPlayingMessage = null;
    oldQueue.textChannel.send = (async () => { sends += 1; return sendGate; }) as never;
    const oldCreation = nowPlayingManager.onTrackStart(oldQueue);
    await waitFor(() => sends === 1);
    const replacement = createQueue(oldQueue.guildId, async () => undefined, async () => { replacementDeletes += 1; });
    await nowPlayingManager.onTrackStart(replacement);
    const replacementMessage = replacement.nowPlayingMessage;
    const interval = nowPlayingManager.updateIntervals.get(replacement.guildId);
    nowPlayingManager.scheduleRetry(replacement, new Error('replacement transient failure'));
    const retry = nowPlayingManager.retryTimers.get(replacement.guildId);
    const oldCleanup = nowPlayingManager.deleteNowPlaying(oldQueue);
    releaseSend({ delete: async () => { deletes += 1; } });
    await Promise.all([oldCreation, oldCleanup]);

    assert.equal(deletes, 1);
    assert.equal(replacementDeletes, 0);
    assert.equal(oldQueue.nowPlayingMessage, null);
    assert.equal(replacement.nowPlayingMessage, replacementMessage);
    assert.equal(nowPlayingManager.updateIntervals.get(replacement.guildId), interval);
    assert.equal(nowPlayingManager.retryTimers.get(replacement.guildId), retry);
});

test('an old edit failure cannot clear or delete a newer track card', async () => {
    let rejectOldEdit!: (error: unknown) => void;
    let oldEdits = 0;
    let newEdits = 0;
    let newDeletes = 0;
    const editGate = new Promise((_resolve, reject) => { rejectOldEdit = reject; });
    const queue = createQueue('guild-stale-edit-failure', async () => {
        oldEdits += 1;
        await editGate;
    });
    const oldUpdate = nowPlayingManager.updateNowPlaying(queue);
    await waitFor(() => oldEdits === 1);
    nowPlayingManager.onTrackEnd(queue);
    queue.currentTrack = currentTrack('replacement-track');
    const replacementMessage = {
        edit: async () => { newEdits += 1; },
        delete: async () => { newDeletes += 1; },
    };
    queue.nowPlayingMessage = replacementMessage as never;
    const nextUpdate = nowPlayingManager.onTrackStart(queue);
    rejectOldEdit({ code: 10008 });
    await Promise.all([oldUpdate, nextUpdate]);

    assert.equal(newEdits, 1);
    assert.equal(newDeletes, 0);
    assert.equal(queue.nowPlayingMessage, replacementMessage);
});

function createGate() {
    let resolve!: () => void;
    const promise = new Promise<void>(finish => { resolve = finish; });
    return { promise, resolve };
}

function makeButton(queue: GuildQueue, action: string, events: string[] = []) {
    const { guildId } = queue;
    const card = nowPlayingManager.createNowPlayingComponents(queue, 'fr')[0];
    const button = card.components.at(-1).components.find((item: any) => item.custom_id.startsWith(action));
    assert.ok(button, action);
    const interaction: Record<string, any> = {
        customId: button.custom_id,
        message: { id: queue.nowPlayingMessage!.id },
        guildId,
        locale: 'fr',
        deferred: false,
        replied: false,
        member: {
            user: { id: '189457295279783936', tag: 'owner' },
            voice: { channelId: `voice-${guildId}`, channel: { id: `voice-${guildId}` } },
        },
        deferReply: async () => {
            events.push('defer');
            interaction.deferred = true;
        },
        editReply: async () => { events.push('edit'); },
        followUp: async () => { events.push('followUp'); },
        reply: async () => { events.push('reply'); },
        deleteReply: async () => undefined,
    };
    return interaction;
}

async function verifyStopButtonOrder(stayConnected: boolean): Promise<void> {
    const guildId = `guild-stop-button-${stayConnected ? 'stay' : 'leave'}`;
    const events: string[] = [];
    let deleteCalls = 0;
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
    const queue = createQueue(
        guildId,
        async () => undefined,
        async () => {
            deleteCalls += 1;
            events.push('cleanup-start');
            await deleteGate;
            events.push('cleanup-end');
        }
    );
    const interaction = makeButton(queue, 'np_stop', events);
    const originalGetSettings = guildSettingsManager.getSettings;
    const originalStop = queueManager.stop;
    const originalDeleteQueue = queueManager.deleteQueue;
    guildSettingsManager.getSettings = async () => {
        events.push('settings');
        return {
            ...guildSettingsManager.getDefaults(guildId),
            stayConnected,
        };
    };
    queueManager.stop = (id: string) => {
        events.push('stop');
        return originalStop.call(queueManager, id);
    };
    queueManager.deleteQueue = (id: string, manual: boolean) => {
        events.push('deleteQueue');
        return originalDeleteQueue.call(queueManager, id, manual);
    };

    try {
        const handling = nowPlayingManager.handleButtonInteraction(interaction);
        await waitFor(() => events.includes('cleanup-start'));
        assert.equal(events[0], 'defer', 'Discord doit être acquitté avant les settings et le nettoyage');
        assert.equal(events.includes('edit'), false, 'la réponse finale attend le nettoyage Discord');

        releaseDelete();
        await handling;

        const action = stayConnected ? 'stop' : 'deleteQueue';
        assert.ok(events.indexOf('defer') < events.indexOf(action));
        assert.ok(events.indexOf(action) < events.indexOf('cleanup-start'));
        assert.ok(events.indexOf('cleanup-end') < events.indexOf('edit'));
        assert.equal(deleteCalls, 1);
        assert.equal(events.includes(stayConnected ? 'deleteQueue' : 'stop'), false);
        assert.equal(events.includes('reply'), false);
        assert.equal(events.includes('followUp'), false);
        assert.equal(queue.nowPlayingMessage, null);
    } finally {
        guildSettingsManager.getSettings = originalGetSettings;
        queueManager.stop = originalStop;
        queueManager.deleteQueue = originalDeleteQueue;
    }
}

test('Stop button defers, cleans once, then edits when the bot stays connected', async () => {
    await verifyStopButtonOrder(true);
});

test('a deferred Stop button preserves the newer play command and cancels the previous one', async t => {
    const { PendingPlaybackCommand } = await import('../src/services/PendingPlaybackCommands.js');
    const queue = createQueue('guild-order-stop', async () => undefined);
    const button = makeButton(queue, 'np_stop');
    const early = new PendingPlaybackCommand(queue.guildId, queue.voiceChannel.id);
    const gate = createGate();
    t.mock.method(button, 'deferReply', async () => { button.deferred = true; await gate.promise; });
    t.mock.method(guildSettingsManager, 'getSettings', async () => ({
        ...guildSettingsManager.getDefaults(queue.guildId), stayConnected: true,
    }));
    const stopping = nowPlayingManager.handleButtonInteraction(button);
    const later = new PendingPlaybackCommand(queue.guildId, queue.voiceChannel.id);
    t.after(() => { early.release(); later.release(); });
    gate.resolve();
    await stopping;
    assert.equal(early.signal.aborted, true);
    assert.equal(later.current, true);
    assert.equal(queue.currentTrack, null);
});

test('Stop button defers, cleans once, then edits when the bot leaves voice', async () => {
    await verifyStopButtonOrder(false);
});

test('/stop defers before locale/settings work and waits for slow Now Playing cleanup', async () => {
    const guildId = 'guild-stop-command-order';
    const events: string[] = [];
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
    createQueue(
        guildId,
        async () => undefined,
        async () => {
            events.push('cleanup-start');
            await deleteGate;
            events.push('cleanup-end');
        }
    );
    const originalGetSettings = guildSettingsManager.getSettings;
    const originalStop = queueManager.stop;
    guildSettingsManager.getSettings = async () => {
        events.push('settings');
        return {
            ...guildSettingsManager.getDefaults(guildId),
            stayConnected: true,
        };
    };
    queueManager.stop = (id: string) => {
        events.push('stop');
        return originalStop.call(queueManager, id);
    };
    const interaction: Record<string, any> = {
        inGuild: () => true,
        guildId,
        locale: 'fr',
        deferred: false,
        replied: false,
        member: {
            user: { id: '189457295279783936', tag: 'owner' },
            voice: { channelId: `voice-${guildId}`, channel: { id: `voice-${guildId}` } },
        },
        deferReply: async () => {
            events.push('defer');
            interaction.deferred = true;
        },
        editReply: async () => { events.push('edit'); },
        followUp: async () => { events.push('followUp'); },
        reply: async () => { events.push('reply'); },
        deleteReply: async () => undefined,
    };

    try {
        const handling = stopCommand.execute(interaction as never);
        await waitFor(() => events.includes('cleanup-start'));
        assert.equal(events[0], 'defer');
        assert.equal(events.includes('edit'), false);
        releaseDelete();
        await handling;
        assert.ok(events.indexOf('defer') < events.indexOf('settings'));
        assert.ok(events.indexOf('stop') < events.indexOf('cleanup-start'));
        assert.ok(events.indexOf('cleanup-end') < events.indexOf('edit'));
        assert.equal(events.includes('reply'), false);
        assert.equal(events.includes('followUp'), false);
    } finally {
        guildSettingsManager.getSettings = originalGetSettings;
        queueManager.stop = originalStop;
    }
});

test('Stop cannot destroy a replacement session while awaiting the final settings read', async (t) => {
    const queue = createQueue('guild-stale-stop', async () => undefined);
    const events: string[] = [];
    const button = makeButton(queue, 'np_stop', events);
    const gate = createGate();
    let reads = 0;
    t.mock.method(guildSettingsManager, 'isLocaleConfigured', async () => false);
    t.mock.method(guildSettingsManager, 'getSettings', async () => {
        if (++reads === 2) await gate.promise;
        return { ...guildSettingsManager.getDefaults(queue.guildId), stayConnected: true };
    });

    const handling = nowPlayingManager.handleButtonInteraction(button);
    await flushUpdates();
    assert.equal(reads, 2);
    const replacement = createQueue(queue.guildId, async () => undefined);
    const track = replacement.currentTrack;
    gate.resolve();
    await handling;
    assert.equal(queueManager.getQueue(queue.guildId), replacement);
    assert.equal(replacement.currentTrack, track);
    assert.deepEqual(events, ['defer', 'edit']);
});

for (const action of ['np_pause', 'np_resume', 'np_skip', 'np_stop']) {
    test(`${action} rejects a changed command epoch during locale lookup`, async (t) => {
        const queue = createQueue(`guild-epoch-${action}`, async () => undefined);
        if (action === 'np_resume') queue.playback = 'paused';
        let epoch = 5;
        t.mock.method(queueManager, 'getCommandEpoch', () => epoch);
        const mutation = t.mock.method(queueManager, action.slice(3), () => true);
        const leave = t.mock.method(queueManager, 'deleteQueue', () => undefined);
        const events: string[] = [];
        const button = makeButton(queue, action, events);
        const gate = createGate();
        t.mock.method(guildSettingsManager, 'getSettings', async () => {
            await gate.promise;
            return guildSettingsManager.getDefaults(queue.guildId);
        });
        const handling = nowPlayingManager.handleButtonInteraction(button);
        await flushUpdates();
        epoch++;
        gate.resolve();
        await handling;
        assert.equal(mutation.mock.callCount() + leave.mock.callCount(), 0);
        assert.deepEqual(events, ['np_stop', 'np_resume'].includes(action) ? ['defer', 'edit'] : ['reply']);
    });
}

test('Skip rejects another message, legacy controls and a second click on a repeated track', async (t) => {
    const queue = createQueue('guild-repeat-skip', async () => undefined);
    const button = makeButton(queue, 'np_skip');
    const skip = t.mock.method(queueManager, 'skip', () => {
        nowPlayingManager.onTrackEnd(queue);
        // Even a replay of the exact same Track on the same message is a new occurrence.
        return true;
    });
    await nowPlayingManager.handleButtonInteraction({ ...button, message: { id: 'old-card' } });
    await nowPlayingManager.handleButtonInteraction({ ...button, customId: 'np_skip' });
    await nowPlayingManager.handleButtonInteraction({ ...button, customId: `${button.customId}:unexpected` });
    assert.equal(skip.mock.callCount(), 0);
    await Promise.all([button, { ...button }].map(click => nowPlayingManager.handleButtonInteraction(click)));
    assert.equal(skip.mock.callCount(), 1);
    await nowPlayingManager.onTrackStart(queue);
    const next = makeButton(queue, 'np_skip');
    assert.notEqual(next.customId, button.customId);
    await nowPlayingManager.handleButtonInteraction({ ...button });
    assert.equal(skip.mock.callCount(), 1);
    await nowPlayingManager.handleButtonInteraction(next);
    assert.equal(skip.mock.callCount(), 2);
});

test('pause and resume pass ticks without overlapping a busy guild or forcing unchanged edits', async (t) => {
    t.mock.method(queueManager, 'getCurrentTime', () => 10);
    const calls: string[] = [];
    const card = (id: string) => createQueue(id, async () => { calls.push(id); });
    const paused = card('pause');
    const resumed = card('resume');
    resumed.playback = 'paused';
    t.mock.method(queueManager, 'pause', () => {
        paused.playback = 'paused';
        queueManager.emit('trackPaused', paused);
        return true;
    });
    t.mock.method(queueManager, 'resume', async () => {
        resumed.playback = 'playing';
        return true;
    });
    await withBusyEditSlots(async (releaseOne, releaseSlow) => {
        const replacement = nowPlayingManager.createOrUpdateNowPlaying(card('slow'));
        const ticks = ['tick1', 'tick2'].map(id => nowPlayingManager.updateNowPlaying(card(id)));
        const events: string[] = [];
        await nowPlayingManager.handleButtonInteraction(makeButton(paused, 'np_pause', events));
        await nowPlayingManager.handleButtonInteraction(makeButton(resumed, 'np_resume', events));
        assert.deepEqual(events, ['reply', 'defer', 'edit']);
        assert.deepEqual(calls, []);
        releaseOne();
        await Promise.all(ticks);
        queueManager.emit('trackPaused', paused);
        await flushUpdates();
        assert.deepEqual(calls, ['pause', 'tick1', 'resume', 'tick2']);
        releaseSlow();
        await replacement;
        assert.deepEqual(calls, ['pause', 'tick1', 'resume', 'tick2', 'slow']);
    });
});

test('Pause acknowledges a replacement queue while both edit slots are busy and refreshes it later', async (t) => {
    const gate = createGate();
    const block = async () => gate.promise;
    const first = createQueue('guild-slot-a', block);
    const second = createQueue('guild-slot-b', block);
    const edits: string[] = [];
    const events: string[] = [];
    t.mock.method(queueManager, 'pause', (guildId: string) => {
        queueManager.getQueue(guildId).playback = 'paused';
        return true;
    });
    try {
        nowPlayingManager.scheduleUpdate(first);
        nowPlayingManager.scheduleUpdate(second);
        await flushUpdates();
        assert.equal(nowPlayingManager.updatesInFlight, 2);
        const replacement = createQueue(first.guildId, async ({ components }) => {
            edits.push(components[0].components[0].content);
        });
        const handling = nowPlayingManager.handleButtonInteraction(makeButton(replacement, 'np_pause', events));
        await flushUpdates();
        assert.equal(replacement.playback, 'paused');
        assert.equal(edits.length, 0);
        assert.deepEqual(events, ['reply']);
        gate.resolve();
        await handling;
        await flushUpdates();
        assert.equal(edits.length, 1);
        assert.match(edits[0], /⏸️/);
    } finally {
        gate.resolve();
    }
});

for (const missing of [false, true]) {
    test(`temporary send failure retries creation ${missing ? 'after 10008' : 'on track start'} and restores progress`, async (t) => {
        const { config } = await import('../src/config.js');
        t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
        t.mock.method(queueManager, 'getCurrentTime', () => 10);
        nowPlayingManager.retryJitterMs = 0;
        const queue = createQueue(`guild-retry-send-${missing}`, async () => { throw { code: 10008 }; });
        if (!missing) queue.nowPlayingMessage = null;
        const edits: string[] = [];
        const message = { edit: async ({ components }: any) => { edits.push(components[0].components[0].content); } };
        let sends = 0;
        queue.textChannel.send = (async () => {
            if (++sends === 1) throw { status: 503 };
            return message;
        }) as never;
        await nowPlayingManager.onTrackStart(queue);
        assert.equal(nowPlayingManager.retryTimers.has(queue.guildId), true);
        assert.equal(nowPlayingManager.updateIntervals.has(queue.guildId), false);
        nowPlayingManager.scheduleUpdate(queue);
        t.mock.timers.tick(999);
        await flushUpdates();
        assert.equal(sends, 1);
        t.mock.timers.tick(1);
        await flushUpdates();
        assert.equal(sends, 2);
        assert.equal(queue.nowPlayingMessage, message);
        assert.equal(nowPlayingManager.retryAttempts.has(queue.guildId), false);
        queue.volume = 43;
        t.mock.timers.tick(config.audio.updateInterval);
        await flushUpdates();
        assert.equal(edits.length, 1);
        assert.match(edits[0], /43%/);
        nowPlayingManager.onTrackEnd(queue);
    });
}

test('lyrics cleanup followed by card recreation restarts the progress interval', async (t) => {
    const { config } = await import('../src/config.js');
    t.mock.timers.enable({ apis: ['setInterval'] });
    let seconds = 10;
    t.mock.method(queueManager, 'getCurrentTime', () => seconds);
    const queue = createQueue('guild-lyrics-progress', async () => undefined);
    await nowPlayingManager.onTrackStart(queue);
    await nowPlayingManager.deleteNowPlaying(queue);
    const edits: string[] = [];
    queue.textChannel.send = (async () => ({
        edit: async ({ components }: any) => { edits.push(components[0].components[0].content); },
    })) as never;
    await nowPlayingManager.createOrUpdateNowPlaying(queue);
    seconds = 25;
    t.mock.timers.tick(config.audio.updateInterval);
    await flushUpdates();
    assert.equal(edits.length, 1);
    assert.match(edits[0], /0:25/);
    nowPlayingManager.onTrackEnd(queue);
});

test('a different track with the same video id invalidates Pause even before the next edit', async (t) => {
    const queue = createQueue('guild-pause-replay', async () => undefined);
    const button = makeButton(queue, 'np_pause');
    const pause = t.mock.method(queueManager, 'pause', () => true);
    queue.currentTrack = currentTrack(queue.guildId);
    await nowPlayingManager.handleButtonInteraction(button);
    assert.equal(pause.mock.callCount(), 0);
});

test('a replacement session with its own card takes over the progress interval', async (t) => {
    const { config } = await import('../src/config.js');
    t.mock.timers.enable({ apis: ['setInterval'] });
    let seconds = 10;
    t.mock.method(queueManager, 'getCurrentTime', () => seconds);
    const first = createQueue('guild-existing-interval', async () => undefined);
    await nowPlayingManager.onTrackStart(first);
    let edits = 0;
    const replacement = createQueue(first.guildId, async () => { edits++; });
    await nowPlayingManager.onTrackStart(replacement);
    await nowPlayingManager.deleteNowPlaying(first);
    seconds = 15;
    t.mock.timers.tick(config.audio.updateInterval);
    await flushUpdates();
    assert.equal(edits, 2);
    nowPlayingManager.onTrackEnd(replacement);
});

test('repeated send failures stop after five retries and leave no progress timer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    nowPlayingManager.retryJitterMs = 0;
    const queue = createQueue('guild-send-retry-cap', async () => undefined);
    queue.nowPlayingMessage = null;
    let sends = 0;
    queue.textChannel.send = (async () => { sends++; throw { status: 503 }; }) as never;
    await nowPlayingManager.onTrackStart(queue);
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000]) {
        t.mock.timers.tick(delay);
        await flushUpdates();
    }
    assert.equal(sends, 6);
    assert.equal(nowPlayingManager.retryTimers.has(queue.guildId), false);
    assert.equal(nowPlayingManager.retryAttempts.has(queue.guildId), false);
    assert.equal(nowPlayingManager.updateIntervals.has(queue.guildId), false);
});

for (const outcome of ['resumed', 'failed', 'replaced']) {
    test(`Resume waits for the audio transition and rechecks its card (${outcome})`, async (t) => {
        const gate = createGate();
        const edits: string[] = [];
        const queue = createQueue(`guild-resume-${outcome}`, async ({ components }) => {
            edits.push(components[0].components[0].content);
        });
        queue.playback = 'paused';
        const events: string[] = [];
        const button = makeButton(queue, 'np_resume', events);
        const reply = t.mock.method(button, 'editReply');
        const resume = t.mock.method(queueManager, 'resume', async () => {
            await gate.promise;
            if (outcome === 'failed') return false;
            queue.playback = 'playing';
            return true;
        });
        const handling = nowPlayingManager.handleButtonInteraction(button);
        await flushUpdates();
        assert.equal(resume.mock.callCount(), 1);
        assert.deepEqual(events, ['defer']);
        assert.equal(edits.length, 0);
        if (outcome === 'replaced') queue.currentTrack = currentTrack(queue.guildId);
        gate.resolve();
        await handling;
        await flushUpdates();
        assert.deepEqual(events, ['defer', 'edit']);
        const content = reply.mock.calls[0].arguments[0].content;
        if (outcome === 'resumed') {
            assert.equal(content, '▶️');
            assert.equal(edits.length, 1);
            assert.match(edits[0], /▶️/);
        } else {
            assert.match(content, outcome === 'failed' ? /Impossible de reprendre/ : /sélection a changé/);
            assert.equal(edits.length, 0);
        }
    });
}
