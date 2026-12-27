import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { type TestContext } from 'node:test';
import { ActivityType, type ActivityOptions } from 'discord.js';
import { startPresence } from '../src/services/Presence.js';
import type { PlaybackStatus } from '../src/types/index.js';

function setup(t: TestContext) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
    const queues = new Map<string, {
        guildId: string;
        playback: PlaybackStatus;
        currentTrack: { title: string } | null;
        startedAt: number;
    }>();
    const source = Object.assign(new EventEmitter(), { getAllQueues: () => queues });
    const sent: (ActivityOptions & { at: number })[] = [];
    function start() {
        const stop = startPresence(source, activity => {
            sent.push({ ...activity, at: Date.now() });
            // Comme discord.js, le destinataire peut modifier l'objet reçu.
            if (activity.type === ActivityType.Custom) activity.name = 'Custom Status';
        }, Date.now);
        t.after(stop);
        return stop;
    }
    function play(guildId: string, title: string) {
        const queue = { guildId, playback: 'playing' as const, currentTrack: { title }, startedAt: Date.now() };
        queues.set(guildId, queue);
        source.emit('trackStart', queue);
    }
    return { queues, source, start, play, sent, tick: (ms: number) => t.mock.timers.tick(ms) };
}

for (const event of ['queueStopped', 'queueEmpty', 'queueDeleted']) {
    test(`${event} on A preserves playback on B until B finishes naturally`, t => {
        const { queues, source, start, play, sent, tick } = setup(t);
        play('B', 'Bravo');
        start();
        play('A', 'Alpha');
        tick(250);
        const a = queues.get('A')!;
        if (event === 'queueDeleted') {
            queues.delete('A');
            source.emit(event, 'A', a);
        } else {
            a.playback = event === 'queueStopped' ? 'stopping' : 'idle';
            a.currentTrack = null;
            source.emit(event, a);
        }
        tick(250);
        assert.deepEqual(sent.map(s => s.name), ['Bravo', 'Alpha', 'Bravo']);
        assert.ok(sent.every(s => s.type === ActivityType.Listening));

        const b = queues.get('B')!;
        b.playback = 'idle';
        b.currentTrack = null;
        source.emit('trackEnd', b);
        source.emit('queueEmpty', b);
        tick(250);
        assert.equal(sent.at(-1)?.type, ActivityType.Custom);
        source.emit('queueEmpty', b);
        tick(250);
        assert.equal(sent.length, 4);
    });
}

test('paused and starting queues allow idle rotation, resuming stops it', t => {
    const { queues, source, start, play, sent, tick } = setup(t);
    play('A', 'Alpha');
    play('B', 'Bravo');
    queues.get('B')!.playback = 'starting';
    start();
    assert.equal(sent[0].name, 'Alpha');
    queues.get('A')!.playback = 'paused';
    source.emit('trackPaused', queues.get('A'));
    tick(250);
    tick(29_750);
    assert.deepEqual(sent.slice(1).map(s => s.type), [ActivityType.Custom, ActivityType.Custom]);
    assert.notEqual(sent[1].name, sent[2].name);
    play('A', 'Alpha');
    tick(250);
    source.emit('trackStart', queues.get('A'));
    tick(250);
    tick(30_000);
    tick(250);
    assert.equal(sent.length, 4);
    assert.equal(sent.at(-1)?.name, 'Alpha');
});

test('twenty simultaneous starts coalesce into the latest activity', t => {
    const { start, play, sent, tick } = setup(t);
    start();
    for (let i = 1; i <= 20; i++) play(String(i), `Track ${i}`);
    tick(250);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].name, 'Track 20');
});

test('the initial presence and successive bursts share a five-update sliding window', t => {
    const { queues, source, start, play, sent, tick } = setup(t);
    start();
    for (let i = 1; i <= 20; i++) {
        play('A', `Track ${i}`);
        tick(500);
    }
    assert.equal(sent.length, 5);
    play('B', 'Transient');
    queues.delete('B');
    source.emit('queueDeleted', 'B');
    tick(9_999);
    assert.equal(sent.length, 5);
    tick(1);
    assert.equal(sent.at(-1)?.name, 'Track 20');
    for (let i = 21; i <= 40; i++) {
        play('A', `Track ${i}`);
        tick(250);
    }
    tick(15_000);
    assert.equal(sent.at(-1)?.name, 'Track 40');
    for (let i = 5; i < sent.length; i++) {
        assert.ok(sent[i].at - sent[i - 5].at >= 20_000);
    }
});

test('a stop during throttling replaces a pending title with the current idle status', t => {
    const { queues, source, start, play, sent, tick } = setup(t);
    start();
    for (let i = 0; i < 5; i++) {
        play('A', String(i));
        tick(250);
    }
    const a = queues.get('A')!;
    a.playback = 'stopping';
    a.currentTrack = null;
    source.emit('queueStopped', a);
    tick(18_750);
    assert.equal(sent.length, 6);
    assert.equal(sent.at(-1)?.type, ActivityType.Custom);
    assert.ok(!sent.some(s => s.name === '4'));
});

test('shutdown cancels pending rate-limit and rotation timers and detaches listeners', t => {
    const { start, play, source, sent, tick } = setup(t);
    const stop = start();
    for (let i = 0; i < 6; i++) {
        play('A', String(i));
        tick(250);
    }
    stop();
    assert.deepEqual(source.eventNames(), []);
    play('A', 'After shutdown');
    tick(20_000);
    tick(30_000);
    tick(250);
    assert.equal(sent.length, 5);
});
