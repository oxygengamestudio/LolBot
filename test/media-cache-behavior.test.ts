import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import fsSync from 'node:fs';
import fs, { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import type { Track } from '../src/types/index.js';

const testDataDir = join(tmpdir(), `lolbot-media-cache-${process.pid}`);
process.env.NODE_ENV = 'test';
process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || 'test-token';
process.env.DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || '123456789012345678';
process.env.DATA_DIR = testDataDir;
process.env.CACHE_MAX_MB = '1';
process.env.CACHE_MAX_AGE_HOURS = '1';
process.env.CACHE_DOWNLOAD_CONCURRENCY = '2';

let MediaCacheManager: typeof import('../src/audio/MediaCacheManager.js').MediaCacheManager;
let config: typeof import('../src/config.js').config;

function track(id: string): Track {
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

function soundCloudTrack(id = '2011421339'): Track {
    return {
        ...track(`soundcloud:${id}`),
        provider: 'soundcloud',
        sourceId: id,
        canonicalUrl: 'https://soundcloud.com/skorxh/audio-dealer',
        url: 'https://soundcloud.com/skorxh/audio-dealer',
    };
}

function fileName(cacheKey: string, container: 'ogg' | 'webm' = 'ogg'): string {
    return `media-${Buffer.from(cacheKey).toString('base64url')}.${container}`;
}

async function writeManifest(
    root: string,
    items: Array<{ id: string; size: number; lastUsedAt: number; container?: 'ogg' | 'webm' }>
) {
    const audioDir = join(root, 'audio');
    await mkdir(audioDir, { recursive: true });
    const entries = [];
    for (const item of items) {
        const cacheKey = `youtube:${item.id}`;
        const container = item.container ?? 'ogg';
        const file = fileName(cacheKey, container);
        await writeFile(join(audioDir, file), Buffer.alloc(item.size, item.id.charCodeAt(0) || 1));
        entries.push({
            cacheKey,
            provider: 'youtube',
            sourceId: item.id,
            file,
            size: item.size,
            downloadedAt: item.lastUsedAt,
            lastUsedAt: item.lastUsedAt,
            codec: 'opus',
            container,
        });
    }
    await writeFile(join(audioDir, 'manifest.json'), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
}

async function managerFor(root: string) {
    config.paths.cache = root;
    const manager = new MediaCacheManager();
    await (manager as any).ready;
    return manager;
}

before(async () => {
    await mkdir(testDataDir, { recursive: true });
    ({ MediaCacheManager } = await import('../src/audio/MediaCacheManager.js'));
    ({ config } = await import('../src/config.js'));
});

after(async () => {
    await rm(testDataDir, { recursive: true, force: true });
});

test('a valid manifest survives a new manager instance and uses provider:sourceId keys', async () => {
    const root = join(testDataDir, 'persistent');
    const now = Date.now();
    await writeManifest(root, [{ id: 'persisted', size: 32, lastUsedAt: now }]);

    const first = await managerFor(root);
    const firstPath = await first.getTrackPath(track('persisted'));
    await (first as any).manifestWrite;
    const second = await managerFor(root);
    const secondPath = await second.getTrackPath('youtube:persisted');

    assert.ok(firstPath?.endsWith('.ogg'));
    assert.equal(secondPath, firstPath);
    const manifest = JSON.parse(await readFile(join(root, 'audio', 'manifest.json'), 'utf8'));
    assert.equal(manifest.entries[0].cacheKey, 'youtube:persisted');
});

test('stale bounded download and manifest temp files are removed on restart', async () => {
    const root = join(testDataDir, 'stale-temp');
    const audioDir = join(root, 'audio');
    await mkdir(audioDir, { recursive: true });
    const mediaTemp = join(audioDir, 'media-stale.123.tmp');
    const manifestTemp = join(audioDir, 'manifest.json.123.tmp');
    await writeFile(mediaTemp, Buffer.alloc(64));
    await writeFile(manifestTemp, '{}');

    await managerFor(root);

    await assert.rejects(readFile(mediaTemp));
    await assert.rejects(readFile(manifestTemp));
});

test('startup cleans temporary files in small batches even when one unlink fails', async t => {
    const root = join(testDataDir, 'cleanup-batches');
    const audio = join(root, 'audio');
    await writeManifest(root, [{ id: 'keep', size: 12, lastUsedAt: Date.now() }]);
    for (let n = 0; n < 13; n++) await writeFile(join(audio, n + '.tmp'), 'a');
    const remove = fs.unlink;
    let active = 0;
    let peak = 0;
    const unlinks = t.mock.method(fs, 'unlink', async (path: string) => {
        if (!path.startsWith(audio)) return remove(path);
        active++;
        peak = Math.max(peak, active);
        try {
            await setImmediate();
            if (path === join(audio, '0.tmp')) throw new Error('inaccessible');
            return await remove(path);
        } finally {
            active--;
        }
    });
    syncBuiltinESMExports();
    try {
        const cache = await managerFor(root);
        assert.equal(cache.getCacheSize(), 1);
        assert.equal(peak, 4);
        assert.equal(active, 0);
    } finally {
        unlinks.mock.restore();
        syncBuiltinESMExports();
    }
    assert.deepEqual((await readdir(audio)).filter(file => file.endsWith('.tmp')), ['0.tmp']);
});

test('missing files preserve later manifest metadata and allow unindexed and legacy media on restart', async () => {
    const root = join(testDataDir, 'missing-at-start');
    const audio = join(root, 'audio');
    const time = Date.now() - 12_345;
    await writeManifest(root, [
        { id: 'gone', size: 12, lastUsedAt: time },
        { id: 'keep', size: 16, lastUsedAt: time },
        { id: 'empty', size: 0, lastUsedAt: time },
    ]);
    await rm(join(audio, fileName('youtube:gone')));
    await writeFile(join(audio, fileName('youtube:stray')), 'abc');
    await writeFile(join(audio, 'legacy.webm'), 'abc');
    const cache = await managerFor(root);
    assert.equal(cache.getCacheSize(), 3);
    const manifest = JSON.parse(await readFile(join(audio, 'manifest.json'), 'utf8'));
    assert.equal(manifest.entries.find((item: any) => item.sourceId === 'keep')?.lastUsedAt, time);
    assert.equal(await cache.getTrackPath('gone'), null);
    assert.equal(await cache.getTrackPath('empty'), null);
    assert.equal(await cache.getTrackPath('stray'), join(audio, fileName('youtube:stray')));
    assert.equal(await cache.getTrackPath('legacy'), join(audio, fileName('youtube:legacy', 'webm')));
    await (cache as any).manifestWrite;
});

test('startup checks missing names separately and discovers media added after cleanup', async t => {
    const root = join(testDataDir, 'startup-listing');
    const audio = join(root, 'audio');
    const time = Date.now() - 12_345;
    await writeManifest(root, ['present', 'gone', 'appeared'].map(id => ({ id, size: 12, lastUsedAt: time })));
    const path = (id: string) => join(audio, fileName('youtube:' + id));
    await rm(path('gone'));
    await rm(path('appeared'));
    const read = fs.readFile;
    const manifest = join(audio, 'manifest.json');
    const readSpy = t.mock.method(fs, 'readFile', async (file: string) => {
        if (file === manifest) {
            await writeFile(path('appeared'), 'new media');
            await writeFile(path('unindexed'), 'other');
        }
        return read(file, 'utf8');
    });
    const exists = t.mock.method(fsSync, 'existsSync');
    const stats = t.mock.method(fs, 'stat');
    syncBuiltinESMExports();
    try {
        const cache = await managerFor(root);
        assert.equal(cache.getCacheSize(), 3);
        assert.ok(!exists.mock.calls.some(call => call.arguments[0] === path('present')));
        assert.ok(!stats.mock.calls.some(call => call.arguments[0] === path('gone')));
        const index = JSON.parse(await read(manifest, 'utf8'));
        assert.equal(index.entries.find((item: any) => item.sourceId === 'appeared')?.lastUsedAt, time);
        assert.equal(index.entries.find((item: any) => item.sourceId === 'unindexed')?.size, 5);
    } finally {
        stats.mock.restore();
        exists.mock.restore();
        readSpy.mock.restore();
        syncBuiltinESMExports();
    }
});

test('a file recreated during stat triggers reconstruction from that entry onward', async t => {
    const root = join(testDataDir, 'recreated');
    const audio = join(root, 'audio');
    const time = Date.now() - 60_000;
    await writeManifest(root, ['first', 'replaced', 'last'].map(id => ({ id, size: 12, lastUsedAt: time })));
    const replaced = join(audio, fileName('youtube:replaced'));
    const stat = fs.stat;
    let failed = false;
    const spy = t.mock.method(fs, 'stat', async (file: string) => {
        if (file !== replaced || failed) return stat(file);
        failed = true;
        await rm(file);
        await writeFile(file, 'replaced');
        throw Object.assign(new Error('removed and recreated'), { code: 'ENOENT' });
    });
    syncBuiltinESMExports();
    try {
        const cache = await managerFor(root);
        assert.equal(cache.getCacheSize(), 3);
        assert.ok(failed);
        const index = JSON.parse(await readFile(join(audio, 'manifest.json'), 'utf8'));
        const byId = (id: string) => index.entries.find((item: any) => item.sourceId === id);
        assert.equal(byId('first').lastUsedAt, time);
        assert.equal(byId('replaced').size, 8);
        assert.equal(byId('last').lastUsedAt, (await stat(join(audio, fileName('youtube:last')))).mtimeMs);
    } finally {
        spy.mock.restore();
        syncBuiltinESMExports();
    }
});

test('expired entries are rejected by the TTL even when present on disk', async () => {
    const root = join(testDataDir, 'ttl');
    await writeManifest(root, [{
        id: 'expired',
        size: 32,
        lastUsedAt: Date.now() - 2 * 60 * 60 * 1000,
    }]);

    const manager = await managerFor(root);
    assert.equal(await manager.getTrackPath(track('expired')), null);
    assert.equal(manager.getCacheSize(), 0);
});

test('capacity eviction is LRU and keeps the most recently used entry', async () => {
    const root = join(testDataDir, 'lru');
    const now = Date.now();
    await writeManifest(root, [
        { id: 'old', size: 700 * 1024, lastUsedAt: now - 10_000 },
        { id: 'new', size: 700 * 1024, lastUsedAt: now },
    ]);

    const manager = await managerFor(root);
    assert.equal(await manager.getTrackPath(track('old')), null);
    assert.ok(await manager.getTrackPath(track('new')));
    assert.equal(manager.getCacheSize(), 1);
});

test('an actively leased cache file is never credited as evicted capacity', async () => {
    const root = join(testDataDir, 'active-lease');
    const now = Date.now();
    await writeManifest(root, [{ id: 'playing', size: 700 * 1024, lastUsedAt: now }]);
    const manager = await managerFor(root) as any;
    const lease = await manager.acquireTrackPath(track('playing'));
    const secondLease = await manager.acquireTrackPath(track('playing'));
    assert.ok(lease);
    assert.ok(secondLease);

    const reservation = await manager.reserveOutputBudget('youtube:next');

    assert.equal(reservation, 324 * 1024, 'seul l’espace réellement libre peut être réservé');
    assert.equal(manager.getCacheSize(), 1);
    assert.ok(await manager.getTrackPath(track('playing')));

    manager.clearTrack(track('playing'));
    assert.equal(manager.getCacheSize(), 1, 'la suppression est différée tant que le fichier est lu');
    lease.release();
    assert.equal((await readFile(secondLease.path)).length, 700 * 1024);
    assert.equal(manager.getCacheSize(), 1);
    secondLease.release();
    assert.equal(manager.getCacheSize(), 0);
});

test('concurrent requests for one source share a single download', async () => {
    const root = join(testDataDir, 'single-flight');
    const manager = await managerFor(root);
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    (manager as any).downloadTrack = async () => {
        calls += 1;
        await gate;
        return '/tmp/cached-once.ogg';
    };

    const first = manager.ensureCached(track('deduplicated'));
    const second = manager.ensureCached(track('deduplicated'));
    await setImmediate();
    assert.equal(calls, 1);
    release();

    assert.equal(await first, '/tmp/cached-once.ogg');
    assert.equal(await second, '/tmp/cached-once.ogg');
    assert.equal(calls, 1);
});

test('stopping idle guilds leaves no empty preload state', async () => {
    const manager = await managerFor(join(testDataDir, 'idle-guilds')) as any;
    for (let i = 0; i < 1000; i++) {
        manager.preloadTracks([], `guild-${i}`);
    }

    assert.deepEqual({
        desired: manager.desiredPreloadKeys.size,
        queues: manager.preloadQueues.size,
        scheduled: manager.preloadGuildOrder.length,
        workers: manager.preloadWorkers,
    }, { desired: 0, queues: 0, scheduled: 0, workers: 0 });
});

test('one missing preload records one cache miss and starts one download', async () => {
    const manager = await managerFor(join(testDataDir, 'preload-miss')) as any;
    const { runtimeTelemetry } = await import('../src/services/RuntimeTelemetry.js');
    let downloads = 0;
    manager.downloadTrack = async () => { downloads += 1; return null; };

    const before = runtimeTelemetry.getSnapshot();
    manager.preloadTracks([track('missing')], 'guild-a');
    await setImmediate();
    assert.equal(downloads, 1);
    assert.equal(runtimeTelemetry.getSnapshot().cacheMisses - before.cacheMisses, 1);
});

function simulateOutput(manager: InstanceType<typeof MediaCacheManager>) {
    const outputs: string[] = [];
    (manager as any).resolveStream = async () => ({ url: 'local', codec: 'opus', container: 'ogg' });
    (manager as any).runProcessToFile = async (_command: string, _args: string[], path: string) => {
        outputs.push(path);
        await writeFile(path, 'new audio');
        return { success: true };
    };
    return outputs;
}

function preloadTogether(t: TestContext, manager: InstanceType<typeof MediaCacheManager>, item: Track) {
    const ensure = t.mock.method(manager, 'ensureCached');
    manager.preloadTracks([item], 'guild-a');
    manager.preloadTracks([item], 'guild-b');
    assert.equal(ensure.mock.callCount(), 1);
    return ensure.mock.calls[0].result;
}

for (const step of ['stat', 'rename'] as const) {
    test(`cancelling both guilds during ${step} discards the unpublished output`, async (t) => {
        const root = join(testDataDir, `cancel-${step}`);
        const manager = await managerFor(root);
        const outputs = simulateOutput(manager);
        const { stat, rename } = fs;
        let cancelled = false;
        function cancelDuring<T>(path: string, pending: Promise<T>) {
            if (path !== outputs[0]) return pending;
            manager.preloadTracks([], 'guild-a');
            manager.preloadTracks([], 'guild-b');
            cancelled = true;
            return pending;
        }
        const spy = step === 'stat'
            ? t.mock.method(fs, 'stat', (path: string) => cancelDuring(path, stat(path)))
            : t.mock.method(fs, 'rename', (from: string, to: string) => cancelDuring(from, rename(from, to)));
        syncBuiltinESMExports();
        t.after(() => {
            spy.mock.restore();
            syncBuiltinESMExports();
        });

        const result = await preloadTogether(t, manager, track(`cancel-${step}`));
        assert.ok(cancelled);
        assert.equal(result, null);
        assert.equal(manager.getCacheSize(), 0);
        assert.equal((manager as any).reservedOutputBytes, 0);
        assert.deepEqual(await readdir(join(root, 'audio')), ['manifest.json']);
    });
}

test('a failed media rename cleans the temporary output before returning the budget', async () => {
    const root = join(testDataDir, 'failed-rename');
    const manager = await managerFor(root);
    const outputs = simulateOutput(manager);
    const target = join(root, 'audio', fileName('youtube:blocked'));
    await mkdir(target);

    assert.equal(await manager.ensureCached(track('blocked')), null);
    assert.equal(outputs.length, 1);
    await assert.rejects(readFile(outputs[0]), { code: 'ENOENT' });
    assert.deepEqual(await readdir(target), []);
    assert.equal(manager.getCacheSize(), 0);
    assert.equal((manager as any).reservedOutputBytes, 0);
});

test('a shared preload validates an indexed track once and replaces an expired or missing file', async (t) => {
    for (const state of ['expired', 'missing', 'valid']) {
        const root = join(testDataDir, `shared-${state}`);
        const item = track(state);
        await writeManifest(root, [{ id: state, size: 32, lastUsedAt: Date.now() }]);
        const manager = await managerFor(root);
        const entry = (manager as any).entries.get(`youtube:${state}`);
        if (state === 'expired') entry.lastUsedAt = 0;
        if (state === 'missing') await rm(entry.path);
        const outputs = simulateOutput(manager);
        const lookup = t.mock.method(manager, 'getTrackPath');

        const pending = preloadTogether(t, manager, item);
        manager.preloadTracks([], 'guild-a');
        assert.equal(await pending, entry.path);
        assert.equal(lookup.mock.callCount(), 1);
        assert.equal(outputs.length, state === 'valid' ? 0 : 1);
        const lease = await manager.acquireTrackPath(item);
        assert.ok(lease);
        if (state === 'valid') assert.equal((await readFile(lease.path)).length, 32);
        else assert.equal(await readFile(lease.path, 'utf8'), 'new audio');
        lease.release();
        await (manager as any).manifestWrite;
    }
});

test('a shared preload defers eviction of an expired file until its last reader leaves', async (t) => {
    const root = join(testDataDir, 'expired-readers');
    await writeManifest(root, [{ id: 'playing', size: 32, lastUsedAt: Date.now() }]);
    const manager = await managerFor(root);
    const outputs = simulateOutput(manager);
    const item = track('playing');
    const first = await manager.acquireTrackPath(item);
    const second = await manager.acquireTrackPath(item);
    assert.ok(first && second);
    (manager as any).entries.get('youtube:playing').lastUsedAt = 0;

    assert.equal(await preloadTogether(t, manager, item), null);
    first.release();
    assert.equal((await readFile(second.path)).length, 32);
    assert.equal(outputs.length, 0);
    second.release();
    assert.equal(manager.getCacheSize(), 0);
    await (manager as any).pendingUnlinks.get('youtube:playing');
    await assert.rejects(readFile(second.path), { code: 'ENOENT' });
    await (manager as any).manifestWrite;
});

test('an active reader acquired during a refresh keeps the original file', async () => {
    const root = join(testDataDir, 'refresh-lease');
    await writeManifest(root, [{ id: 'playing', size: 32, lastUsedAt: Date.now() }]);
    const manager = await managerFor(root);
    const outputs = simulateOutput(manager);
    const item = track('playing');
    let lease!: Awaited<ReturnType<typeof manager.acquireTrackPath>>;
    (manager as any).resolveStream = async () => {
        lease = await manager.acquireTrackPath(item);
        return { url: 'local', codec: 'opus', container: 'ogg' };
    };

    assert.equal(await manager.ensureCached(item, true), null);
    assert.ok(lease);
    assert.equal((await readFile(lease.path)).length, 32);
    lease.release();
    for (const path of outputs) await assert.rejects(readFile(path), { code: 'ENOENT' });
    await (manager as any).manifestWrite;
});

function blockPreloads(manager: InstanceType<typeof MediaCacheManager>) {
    const started: Array<{ id: string; signal: AbortSignal }> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    (manager as any).downloadTrack = async (item: Track, _force: boolean, signal: AbortSignal) => {
        started.push({ id: item.id, signal });
        await gate;
        return null;
    };
    return { started, release };
}

test('a shared preload is cancelled only when its last guild stops', async () => {
    const manager = await managerFor(join(testDataDir, 'shared-preload')) as any;
    const { started, release } = blockPreloads(manager);
    try {
        manager.preloadTracks([track('shared')], 'guild-a');
        await setImmediate();
        manager.preloadTracks([track('shared')], 'guild-b');
        manager.preloadTracks([], 'guild-a');
        assert.equal(started.length, 1);
        assert.equal(started[0].signal.aborted, false);
        manager.preloadTracks([], 'guild-b');
        assert.equal(started[0].signal.aborted, true);
    } finally {
        release();
        await setImmediate();
    }
    assert.equal(manager.activeDownloads, 0);
    assert.equal(manager.preloadWorkers, 0);
    assert.equal(manager.preloadQueues.size, 0);
    assert.equal(manager.desiredPreloadKeys.size, 0);
});

test('a new guild can request the same track while cancellation finishes', async () => {
    const manager = await managerFor(join(testDataDir, 'preload-restart')) as any;
    const { started, release } = blockPreloads(manager);
    try {
        manager.preloadTracks([track('restart')], 'guild-a');
        await setImmediate();
        manager.preloadTracks([], 'guild-a');
        manager.preloadTracks([track('restart')], 'guild-b');
        await setImmediate();
        assert.equal(started.length, 1);
    } finally {
        release();
        await setImmediate();
    }
    assert.deepEqual(started.map(({ signal }) => signal.aborted), [true, false]);
    assert.equal(manager.preloadWorkers, 0);
});

test('simultaneous requests for one preload leave the second worker available', async () => {
    const manager = await managerFor(join(testDataDir, 'shared-workers')) as any;
    const { started, release } = blockPreloads(manager);
    try {
        manager.preloadTracks([track('shared')], 'guild-a');
        manager.preloadTracks([track('shared')], 'guild-b');
        manager.preloadTracks([track('other')], 'guild-c');
        await setImmediate();
        assert.deepEqual(started.map(({ id }) => id), ['shared', 'other']);
    } finally {
        release();
        await setImmediate();
    }
    assert.equal(manager.preloadWorkers, 0);
});

test('preload selection is round-robin across guild queues', async () => {
    const root = join(testDataDir, 'fairness');
    const manager = await managerFor(root) as any;
    manager.preloadQueues.set('guild-a', [track('a1'), track('a2')]);
    manager.preloadQueues.set('guild-b', [track('b1'), track('b2')]);
    manager.preloadGuildOrder.push('guild-a', 'guild-b');

    const first = manager.takeNextPreload();
    const second = manager.takeNextPreload();
    assert.equal(manager.takeNextPreload(), null, 'une guilde ne peut pas avoir deux preloads actifs');

    manager.activePreloadGuilds.delete(first.guildId);
    manager.preloadGuildOrder.push(first.guildId);
    const third = manager.takeNextPreload();
    manager.activePreloadGuilds.delete(second.guildId);
    manager.preloadGuildOrder.push(second.guildId);
    const fourth = manager.takeNextPreload();

    const order = [first.track.id, second.track.id, third.track.id, fourth.track.id];
    assert.deepEqual(order, ['a1', 'b1', 'a2', 'b2']);
});

test('the global cache download semaphore never exceeds two operations', async () => {
    const root = join(testDataDir, 'semaphore');
    const manager = await managerFor(root) as any;
    let active = 0;
    let maximum = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const operation = () => manager.withDownloadSlot(async () => {
        active += 1;
        maximum = Math.max(maximum, active);
        await gate;
        active -= 1;
    });

    const pending = [operation(), operation(), operation()];
    await setImmediate();
    assert.equal(maximum, 2);
    release();
    await Promise.all(pending);
    assert.equal(maximum, 2);
});

test('concurrent cache outputs share the aggregate disk budget', async () => {
    const root = join(testDataDir, 'output-reservations');
    const manager = await managerFor(root) as any;

    const first = await manager.reserveOutputBudget('youtube:first');
    const second = await manager.reserveOutputBudget('youtube:second');

    assert.equal(first, 1024 * 1024);
    assert.equal(second, 0, 'un second FFmpeg ne peut pas réserver au-delà du plafond global');
    assert.equal(manager.reservedOutputBytes, 1024 * 1024);
});

test('an unlink awaiting physical confirmation is not credited to a new output', async () => {
    const root = join(testDataDir, 'pending-unlink-budget');
    const manager = await managerFor(root) as any;
    manager.pendingUnlinkedBytes = 256 * 1024;

    const reservation = await manager.reserveOutputBudget('youtube:next');

    assert.equal(reservation, 768 * 1024);
    manager.reservedOutputBytes -= reservation;
    manager.pendingUnlinkedBytes = 0;
});

test('SoundCloud cache resolution requires a Track URL and keeps provider identity', async () => {
    const root = join(testDataDir, 'soundcloud-provider');
    const manager = await managerFor(root) as any;
    const observedArgs: string[][] = [];
    manager.runYtdlpText = async (args: string[]) => {
        observedArgs.push(args);
        return 'https://cf-media.sndcdn.com/example.128.mp3';
    };

    const scTrack = soundCloudTrack();
    const resolved = await manager.resolveStream(scTrack);
    assert.equal(resolved?.url, 'https://cf-media.sndcdn.com/example.128.mp3');
    assert.ok(observedArgs[0].includes('https://soundcloud.com/skorxh/audio-dealer'));
    assert.equal(manager.normalizeIdentity(scTrack).cacheKey, 'soundcloud:2011421339');
    assert.equal(manager.normalizeIdentity(scTrack.id).cacheKey, 'soundcloud:2011421339');

    observedArgs.length = 0;
    assert.equal(await manager.resolveStream('soundcloud:2011421339'), null);
    assert.equal(observedArgs.length, 0, 'une URL SoundCloud ne doit jamais être reconstruite depuis le seul identifiant');
});
