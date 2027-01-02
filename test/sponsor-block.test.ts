import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { SponsorBlockService } from '../src/audio/SponsorBlockService.js';

const video = 'abcdefghijk';
const response = '[{"segment":[30,35]}]';
const segments = [{ start: 30, end: 35 }];

test('eight abandoned videos release their HTTP requests and leave capacity for another guild', async t => {
    const service = new SponsorBlockService();
    const active = new Set<EventEmitter>();
    const replies: (() => void)[] = [];
    let aborted = 0;
    t.mock.method(https, 'request', (_options: unknown, respond: (stream: PassThrough) => void) => {
        const request = Object.assign(new EventEmitter(), {
            setTimeout: (ms: number) => assert.equal(ms, 10_000),
            end: () => active.add(request),
            destroy: (error?: Error) => {
                assert.ok(active.delete(request));
                aborted++;
                if (error) {
                    assert.equal(error.name, 'AbortError');
                    request.emit('error', error);
                }
            },
        });
        replies.push(() => {
            assert.ok(active.delete(request));
            const stream = Object.assign(new PassThrough(), { headers: {}, statusCode: 200 });
            respond(stream);
            stream.end(response);
        });
        return request;
    });

    for (let i = 0; i < 8; i++) {
        const session = new AbortController();
        const key = 'skipped000' + i;
        const wait = service.getSegments(key, true, { signal: session.signal });
        const transport = service['pending'].get(key)!.controller.signal;
        assert.equal(transport.aborted, false);
        session.abort();
        await tick();
        assert.equal(transport.aborted, true);
        assert.equal(transport.reason.name, 'AbortError');
        assert.equal(active.size, 0);
        assert.deepEqual(await wait, []);
        assert.equal(getEventListeners(session.signal, 'abort').length, 0);
    }
    assert.equal(aborted, 8);
    assert.equal(service['cache'].size, 0);
    const next = service.getSegments(video, true);
    const other = service.getSegments('otherguild0', true);
    assert.equal(active.size, 2);
    assert.equal(replies.length, 10);
    replies[8]();
    replies[9]();
    assert.deepEqual(await Promise.all([next, other]), [segments, segments]);
    assert.equal(service['pending'].size, 0);
});

test('at full capacity only an abandoned slot can be reused during the same turn', async t => {
    const service = new SponsorBlockService();
    const reply = Promise.withResolvers<string>();
    const request = t.mock.method(service as any, 'requestText', (_url: string, _signal: AbortSignal) => reply.promise);
    const active = Array.from({ length: 7 }, (_, i) => service.getSegments('playing000' + i, true));
    const session = new AbortController();
    const last = service.getSegments(video, true, { signal: session.signal });
    assert.deepEqual(await service.getSegments('otherguild0', true), []);
    assert.equal(request.mock.callCount(), 8);
    session.abort();
    const next = service.getSegments('otherguild0', true);
    assert.equal(request.mock.callCount(), 9);
    assert.equal(request.mock.calls[7].arguments[1].aborted, true);
    assert.equal(service['pending'].size, 8);
    reply.resolve(response);
    assert.deepEqual(await last, []);
    for (const result of await Promise.all([...active, next])) assert.deepEqual(result, segments);
});

for (const reader of ['other guild', 'crossfade', 'unbounded']) {
    test(`aborting and timing out individual readers preserves the ${reader} lookup`, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const service = new SponsorBlockService();
        const reply = Promise.withResolvers<string>();
        const request = t.mock.method(service as any, 'requestText', (_url: string, _signal: AbortSignal) => reply.promise);
        const session = new AbortController();
        const other = new AbortController();
        const skipped = service.getSegments(video, true, { signal: session.signal });
        const deadline = new AbortController();
        const slow = service.getSegments(video, true, { signal: deadline.signal, waitMs: 2_500 });
        t.mock.timers.tick(500);
        const kept = service.getSegments(video, true, reader === 'unbounded' ? {} : {
            waitMs: 2_500, signal: reader === 'crossfade' ? undefined : other.signal,
        });
        session.abort();
        t.mock.timers.tick(2_000);
        deadline.abort(); // Concurrent expiry and cancellation must release just one reader.
        assert.deepEqual(await Promise.all([skipped, slow]), [[], []]);
        await tick();
        assert.equal(request.mock.callCount(), 1);
        assert.equal(request.mock.calls[0].arguments[1].aborted, false);
        reply.resolve(response);
        assert.deepEqual(await kept, segments);
        assert.deepEqual(await service.getSegments(video, true), segments);
        assert.equal(request.mock.callCount(), 1);
        assert.equal(getEventListeners(other.signal, 'abort').length, 0);
    });
}

test('only positive results are reusable if they arrive during handoff without a reader', async t => {
    const service = new SponsorBlockService();
    const request = t.mock.method(service as any, 'requestText', async () => response);
    request.mock.mockImplementationOnce(async () => '[]');
    const session = new AbortController();
    const options = { signal: session.signal };
    const empty = service.getSegments(video, true, options);
    const found = service.getSegments('otherguild0', true, options);
    session.abort();
    await Promise.all([empty, found]);
    await tick();
    assert.equal(service['cache'].get(video), undefined);
    assert.deepEqual(service['cache'].get('otherguild0'), segments);
});

test('a late empty result cannot cache a miss or remove the replacement for the same video', async t => {
    const service = new SponsorBlockService();
    const late = Promise.withResolvers<string>();
    const fresh = Promise.withResolvers<string>();
    const request = t.mock.method(service as any, 'requestText', () => fresh.promise);
    request.mock.mockImplementationOnce(() => late.promise);
    const session = new AbortController();
    const abandoned = service.getSegments(video, true, { signal: session.signal });
    session.abort();
    await tick();
    const replacement = service.getSegments(video, true);
    late.resolve('[]');
    await tick();
    assert.deepEqual(await abandoned, []);
    assert.equal(service['cache'].get(video), undefined);
    const joined = service.getSegments(video, true);
    assert.equal(request.mock.callCount(), 2);
    fresh.resolve(response);
    assert.deepEqual(await Promise.all([replacement, joined]), [segments, segments]);
});
