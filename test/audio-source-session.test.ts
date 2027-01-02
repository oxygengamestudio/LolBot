import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { Track } from '../src/types/index.js';

const track: Track = {
    id: 'same', title: 'Same track', url: 'https://example.invalid/same', sourceType: 'url',
    duration: 60, thumbnail: '', requestedBy: 'Tester', requestedById: '200000000000000001',
};
const freshUrl = 'https://example.invalid/fresh.m4a';
let root: string;
let wrapper: any;
let cache: any;

before(async () => {
    root = await mkdtemp(join(tmpdir(), 'lolbot-source-session-'));
    process.env.DATA_DIR = root;
    process.env.CACHE_DIR = join(root, 'cache');
    process.env.FFMPEG_PATH = process.env.YTDLP_PATH = process.execPath;
    ({ audioWrapper: wrapper } = await import('../src/audio/AudioWrapper.js'));
    ({ mediaCacheManager: cache } = await import('../src/audio/MediaCacheManager.js'));
    await Promise.all([wrapper.dependenciesReady, cache.ready]);
    wrapper.dependenciesReady = Promise.resolve(true);
});

after(async () => {
    await cache.manifestWrite;
    await rm(root, { force: true, recursive: true });
});

function start(guild: string, signal?: AbortSignal) {
    return wrapper.createResource(guild, track, 0, false, 100, 0, signal);
}

test('a cancelled or disabled SponsorBlock wait starts no work', async t => {
    const { sponsorBlockService } = await import('../src/audio/SponsorBlockService.js');
    const request = t.mock.method(sponsorBlockService, 'getSegments', async () => []);
    const timers = t.mock.method(globalThis, 'setTimeout');
    assert.deepEqual(await wrapper.getSponsorSegmentsFast('abcdefghijk', true, AbortSignal.abort()), []);
    assert.deepEqual(await wrapper.getSponsorSegmentsFast('abcdefghijk', false), []);
    assert.equal(request.mock.callCount(), 0);
    assert.equal(timers.mock.callCount(), 0);
});

for (const outcome of ['success', 'failure', 'timeout', 'abort']) {
    test(`SponsorBlock wait releases the timer and abort listener on ${outcome}`, async t => {
        const { SponsorBlockService, sponsorBlockService } = await import('../src/audio/SponsorBlockService.js');
        const service = new SponsorBlockService();
        t.mock.method(sponsorBlockService, 'getSegments', service.getSegments.bind(service));
        const segments = [{ start: 5, end: 10 }];
        const pending = Promise.withResolvers<typeof segments>();
        const fetch = t.mock.method(service as any, 'fetchSegments', (_id: string, _signal: AbortSignal) => pending.promise);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const timers = t.mock.method(globalThis, 'setTimeout');
        const cleared = t.mock.method(globalThis, 'clearTimeout');
        const session = new AbortController();
        const wait = wrapper.getSponsorSegmentsFast('abcdefghijk', true, session.signal);
        const timer = timers.mock.calls[0].result;
        assert.equal(getEventListeners(session.signal, 'abort').length, 1);
        if (outcome === 'success') {
            pending.resolve(segments);
            assert.deepEqual(await wait, segments);
        } else if (outcome === 'failure') {
            pending.reject(new Error('unavailable'));
            await assert.rejects(wait, /unavailable/);
        } else {
            if (outcome === 'timeout') {
                t.mock.timers.tick(2_499);
                await tick();
                assert.equal(getEventListeners(session.signal, 'abort').length, 1);
                t.mock.timers.tick(1);
            } else {
                session.abort();
            }
            assert.deepEqual(await wait, []);
            await tick();
            assert.equal(fetch.mock.calls[0].arguments[1].aborted, true);
            pending.reject(new Error('late failure'));
            await tick();
        }
        assert.equal(service['pending'].size, 0);
        assert.equal(getEventListeners(session.signal, 'abort').length, 0);
        assert.ok(cleared.mock.calls.some(call => call.arguments[0] === timer));
    });
}

for (const lateUrl of [null, 'https://example.invalid/old.m4a']) {
    test(`late direct resolution (${lateUrl ? 'success' : 'failure'}) cannot replace a restarted source`, async (t) => {
        const guild = 'restart-' + Boolean(lateUrl);
        const old = new AbortController();
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const fresh = { playStream: new PassThrough() };
        t.after(() => { fresh.playStream.destroy(); });
        const fetch = t.mock.method(wrapper, 'fetchDirectStreamUrl', async () => ({ url: freshUrl, ytdlpErrors: '' }));
        fetch.mock.mockImplementationOnce(async () => {
            started.resolve();
            await finish.promise;
            return { url: lateUrl, ytdlpErrors: lateUrl ? '' : 'failed' };
        });
        const direct = t.mock.method(wrapper, 'createResourceWithDirectUrl', async () => fresh);
        const fallback = t.mock.method(wrapper, 'createResourceWithYtdlp', async () => null);

        const previous = start(guild, old.signal);
        await started.promise;
        old.abort();
        await wrapper.cleanupGuildTemp(guild);
        assert.equal(await start(guild, new AbortController().signal), fresh);
        finish.resolve();
        const abandoned = await previous;
        assert.deepEqual({
            url: wrapper.cache.get(`${guild}:same`)?.streamUrl,
            mode: wrapper.getLastSourceMode(guild),
            direct: direct.mock.callCount(), fallback: fallback.mock.callCount(),
        }, { url: freshUrl, mode: 'direct', direct: 1, fallback: 0 });
        assert.equal(abandoned, null);
        assert.equal(fetch.mock.calls[0].arguments[4], old.signal);
        assert.equal(fresh.playStream.destroyed, false);
    });
}

test('cancellation while waiting for a shared warmup cannot start another source', async (t) => {
    const guild = 'shared-warmup';
    const old = new AbortController();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    t.mock.method(wrapper, 'fetchDirectStreamUrl', async () => {
        await finish.promise;
        return { url: freshUrl, ytdlpErrors: '' };
    });
    const wait = wrapper.waitForWarmDirectUrl.bind(wrapper);
    t.mock.method(wrapper, 'waitForWarmDirectUrl', (...args: unknown[]) => {
        started.resolve();
        return wait(...args);
    });
    const direct = t.mock.method(wrapper, 'createResourceWithDirectUrl', async () => null);
    const fallback = t.mock.method(wrapper, 'createResourceWithYtdlp', async () => null);
    const warmup = wrapper.warmTrack(guild, track);
    const previous = start(guild, old.signal);
    await started.promise;
    old.abort();
    finish.resolve();
    await Promise.all([warmup, previous]);
    assert.equal(direct.mock.callCount(), 0);
    assert.equal(fallback.mock.callCount(), 0);
    assert.equal(wrapper.cache.get(`${guild}:same`)?.streamUrl, freshUrl);
});

test('a late local resource is torn down and releases just its lease after closure', async (t) => {
    const guild = 'late-local';
    const old = new AbortController();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const release = t.mock.fn();
    const teardown = t.mock.fn();
    const resource = { playStream: new PassThrough(), metadata: { teardown, fullyClosed: closed.promise } };
    t.after(() => { resource.playStream.destroy(); });
    t.mock.method(cache, 'acquireTrackPath', async () => ({ path: 'local', release }));
    t.mock.method(wrapper, 'createResourceWithDirectUrl', async () => {
        started.resolve();
        await finish.promise;
        return resource;
    });
    const previous = start(guild, old.signal);
    await started.promise;
    old.abort();
    wrapper.lastSourceModeByGuild.set(guild, 'ytdlp');
    finish.resolve();
    const abandoned = await previous;
    assert.equal(teardown.mock.callCount(), 1);
    assert.equal(resource.playStream.destroyed, true);
    assert.equal(abandoned, null);
    assert.equal(wrapper.getLastSourceMode(guild), 'ytdlp');
    assert.equal(release.mock.callCount(), 0);
    closed.resolve();
    await closed.promise;
    assert.equal(release.mock.callCount(), 1);
});

test('one attempt per exact direct URL before falling back, scoped to this start', async (t) => {
    const guild = 'duplicate';
    t.mock.method(wrapper, 'fetchDirectStreamUrl', async () => ({ url: freshUrl, ytdlpErrors: '' }));
    await wrapper.warmTrack(guild, track);
    const direct = t.mock.method(wrapper, 'createResourceWithDirectUrl', async () => null);
    const fallback = t.mock.method(wrapper, 'createResourceWithYtdlp', async () => null);
    await start(guild);
    await start(guild);
    assert.deepEqual(direct.mock.calls.map((call: { arguments: unknown[] }) => call.arguments[2]), [freshUrl, freshUrl]);
    assert.equal(fallback.mock.callCount(), 2);
});

test('a different direct URL is still eligible after a cached one fails', async (t) => {
    const guild = 'updated-url';
    const oldUrl = 'https://example.invalid/old.m4a';
    wrapper.cache.set(`${guild}:same`, { streamUrl: oldUrl });
    const fresh = { playStream: new PassThrough() };
    t.after(() => { fresh.playStream.destroy(); });
    t.mock.method(wrapper, 'waitForWarmDirectUrl', async () => freshUrl);
    const direct = t.mock.method(wrapper, 'createResourceWithDirectUrl',
        async (_guild: string, _track: Track, url: string) => url === freshUrl ? fresh : null);
    const fallback = t.mock.method(wrapper, 'createResourceWithYtdlp', async () => null);
    assert.equal(await start(guild), fresh);
    assert.deepEqual(direct.mock.calls.map((call: { arguments: unknown[] }) => call.arguments[2]), [oldUrl, freshUrl]);
    assert.equal(fallback.mock.callCount(), 0);
});

for (const stage of ['resolution', 'fallback']) {
    test(`cancellation prevents a second yt-dlp attempt during ${stage}`, async (t) => {
        const guild = 'abort-' + stage;
        const old = new AbortController();
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        if (stage === 'fallback') wrapper.markDirectStreamUnreliable(guild, track.id);
        t.mock.method(wrapper, 'hasCookieEnv', () => true);
        const fail = async () => {
            started.resolve();
            await finish.promise;
            return { url: null, resource: null, ytdlpErrors: 'Could not copy cookie database' };
        };
        const fetch = t.mock.method(wrapper, 'fetchDirectStreamUrl', fail);
        const stream = t.mock.method(wrapper, 'createResourceWithYtdlpArgs', fail);
        const previous = start(guild, old.signal);
        await started.promise;
        old.abort();
        wrapper.lastSourceModeByGuild.set(guild, 'direct');
        finish.resolve();
        assert.equal(await previous, null);
        assert.equal(fetch.mock.callCount() + stream.mock.callCount(), 1);
        assert.equal(wrapper.cache.has(`${guild}:same`), false);
        assert.equal(wrapper.getLastSourceMode(guild), 'direct');
    });
}

for (const route of ['direct', 'producer', 'transcoder', 'warmup', 'metadata']) {
    test(`synchronous spawn failure cleans the ${route} run and any started producer`, async (t) => {
        const guild = 'spawn-' + route;
        const { ffmpegPath, ytdlpPath } = wrapper;
        t.after(() => { Object.assign(wrapper, { ffmpegPath, ytdlpPath }); });
        const invalid = 'invalid\0executable';
        wrapper.ffmpegPath = invalid;
        wrapper.ytdlpPath = route === 'transcoder' ? process.execPath : invalid;
        t.mock.method(wrapper, 'getYtdlpExtraArgs', () => ['-e', 'setTimeout(() => {}, 1500)', '--']);
        const terminate = t.mock.method(wrapper, 'terminateProcess');
        const attempt = route === 'direct' ? wrapper.createResourceWithDirectUrl(guild, track, 'local', 0)
            : route === 'warmup' ? wrapper.fetchDirectStreamUrl(guild, track.url, false, 1000)
            : route === 'metadata' ? wrapper.fetchYtdlpInfo(guild, track.url, false)
            : wrapper.createResourceWithYtdlpArgs(guild, track, false, 0, []);
        await assert.rejects(attempt, { code: 'ERR_INVALID_ARG_VALUE' });
        if (route === 'transcoder') {
            assert.equal(terminate.mock.callCount(), 1);
            const child = terminate.mock.calls[0].arguments[0] as ChildProcess;
            assert.ok(child.signalCode || child.exitCode !== null);
        }
        assert.deepEqual(await readdir(wrapper.getGuildCacheDir(guild)), []);
        assert.equal([...wrapper.activeRunDirectories.values()].includes(guild), false);
    });
}
