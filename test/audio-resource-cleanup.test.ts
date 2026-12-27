import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, test } from 'node:test';
import { CrossfadeMixer } from '../src/audio/CrossfadeMixer.js';
import type { Track } from '../src/types/index.js';

let root: string;
let wrapper: any;
let cache: any;

function track(id: string): Track {
    return {
        id, provider: 'youtube', sourceId: id, title: `Private title ${id}`,
        url: `https://example.invalid/${id}`, canonicalUrl: `https://example.invalid/${id}`,
        duration: 180, thumbnail: '', requestedBy: 'Tester', requestedById: '200000000000000001',
    };
}

before(async () => {
    root = await mkdtemp(join(tmpdir(), 'lolbot-audio-cleanup-'));
    process.env.DATA_DIR = root;
    process.env.CACHE_DIR = join(root, 'cache');
    const audio = join(process.env.CACHE_DIR, 'audio');
    await mkdir(audio, { recursive: true });
    for (const id of ['mkdir', 'spawn', 'playing']) {
        const key = Buffer.from(`youtube:${id}`).toString('base64url');
        await writeFile(join(audio, `media-${key}.ogg`), 'fixture');
    }
    ({ audioWrapper: wrapper } = await import('../src/audio/AudioWrapper.js'));
    ({ mediaCacheManager: cache } = await import('../src/audio/MediaCacheManager.js'));
    await Promise.all([cache.ready, wrapper.dependenciesReady]);
});

after(async () => {
    await cache.manifestWrite;
    await rm(root, { recursive: true, force: true });
});

test('a failed crossfade directory creation releases only its own lease on a shared file', async (t) => {
    const song = track('mkdir');
    const reader = await cache.acquireTrackPath(song);
    assert.ok(reader);
    t.after(() => reader.release());
    const mixer = new CrossfadeMixer(new PassThrough(), 5);
    t.after(() => mixer.destroy());
    const guildId = 'guild-mkdir-fail';
    await writeFile(wrapper.getGuildCacheDir(guildId), 'not a directory');
    const attached = await wrapper.crossfadeInto(guildId, { metadata: { mixer } }, song, false, 3, () => true);

    assert.equal(attached, false);
    assert.equal(cache.activeLeases.get('youtube:mkdir'), 1);
    cache.clearTrack(song);
    assert.equal(existsSync(reader.path), true);
    reader.release();
    assert.equal(cache.activeLeases.has('youtube:mkdir'), false);
    assert.equal(cache.pendingRemovals.has('youtube:mkdir'), false);
    await cache.pendingUnlinks.get('youtube:mkdir');
    assert.equal(existsSync(reader.path), false);
});

test('a synchronous FFmpeg spawn failure releases the lease and its new working directory', async (t) => {
    const guildId = 'guild-spawn-fail';
    const original = wrapper.ffmpegPath;
    t.after(() => { wrapper.ffmpegPath = original; });
    wrapper.ffmpegPath = 'invalid\0executable';
    await assert.rejects(wrapper.createNextDeck(guildId, track('spawn'), false), { code: 'ERR_INVALID_ARG_VALUE' });
    assert.deepEqual(await readdir(wrapper.getGuildCacheDir(guildId)), []);
    assert.equal(cache.activeLeases.has('youtube:spawn'), false);
});

test('a prepared crossfade holds its lease until detached, then closes the child and cleans up once', async (t) => {
    const guildId = 'guild-deck-ready';
    const mixer = new CrossfadeMixer(new PassThrough(), 5);
    const resource = { metadata: { mixer } };
    const original = wrapper.ffmpegPath;
    t.after(() => {
        mixer.destroy();
        wrapper.ffmpegPath = original;
    });
    wrapper.ffmpegPath = process.execPath;
    t.mock.method(wrapper, 'buildDirectFfmpegArgs', () => [
        '-e', 'process.stdout.write(Buffer.alloc(3840)); setTimeout(() => {}, 5000)',
    ]);
    const closed = Promise.withResolvers<void>();
    const terminate = wrapper.terminateProcess.bind(wrapper);
    t.mock.method(wrapper, 'terminateProcess', (child: ChildProcess) => {
        child.once('close', () => closed.resolve());
        terminate(child);
    });
    const cleanup = t.mock.method(wrapper, 'cleanupRunDirectory');
    assert.equal(await wrapper.crossfadeInto(guildId, resource, track('playing'), false, 3, () => true), true);
    assert.equal(cache.activeLeases.get('youtube:playing'), 1);
    assert.equal(cleanup.mock.callCount(), 0);

    wrapper.cancelCrossfade(resource);
    await closed.promise;
    assert.equal(cleanup.mock.callCount(), 1);
    await cleanup.mock.calls[0].result;
    assert.equal(cache.activeLeases.has('youtube:playing'), false);
    assert.deepEqual(await readdir(wrapper.getGuildCacheDir(guildId)), []);
});

test('preloading does not log the raw title or URL at INFO', async (t) => {
    const { logger } = await import('../src/utils/Logger.js');
    const info = t.mock.method(logger, 'info', () => undefined);
    t.mock.method(cache, 'preloadTracks', () => undefined);
    const song = track('private');
    await wrapper.preloadTracks('guild-private', [song]);
    const logged = JSON.stringify(info.mock.calls.map((call) => call.arguments));
    assert.ok(!logged.includes(song.title));
    assert.ok(!logged.includes(song.url));
});
