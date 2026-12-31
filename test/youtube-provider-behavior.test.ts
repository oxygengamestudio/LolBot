import assert from 'node:assert/strict';
import { before, test } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || 'test-token';
process.env.DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || '123456789012345678';

type MutableYouTubeService = Record<string, any> & {
    getVideoInfo: (videoId: string, context?: { scopeKey?: string; signal?: AbortSignal }) => Promise<any>;
    getPlaylistTracks: (
        playlistId: string,
        requestedBy: string,
        requestedById: string,
        context?: { scopeKey?: string; signal?: AbortSignal }
    ) => Promise<any>;
    createTrackFromUrl: (
        url: string,
        requestedBy: string,
        requestedById: string,
        context?: { scopeKey?: string; signal?: AbortSignal }
    ) => Promise<any>;
};

let YouTubeService: new () => MutableYouTubeService;

before(async () => {
    ({ YouTubeService } = await import('../src/services/YouTubeService.js') as any);
});

function videoInfo(id: string): Record<string, unknown> {
    return {
        id,
        title: `Video ${id}`,
        duration: 180,
        thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
        channelTitle: 'Channel',
    };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) {
            throw new Error('Condition not reached before timeout');
        }
        await new Promise((resolve) => setImmediate(resolve));
    }
}

test('metadata cache misses share the global limit and keep one active operation per guild', async () => {
    const service = new YouTubeService();
    let releaseFetches!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
        releaseFetches = resolve;
    });
    let activeTotal = 0;
    let maxActiveTotal = 0;
    const activeByScope = new Map<string, number>();
    const maxActiveByScope = new Map<string, number>();

    service.fetchVideoInfo = async (id: string) => {
        const scope = id.split('-')[0] ?? 'unknown';
        activeTotal += 1;
        maxActiveTotal = Math.max(maxActiveTotal, activeTotal);
        const scopedActive = (activeByScope.get(scope) ?? 0) + 1;
        activeByScope.set(scope, scopedActive);
        maxActiveByScope.set(scope, Math.max(maxActiveByScope.get(scope) ?? 0, scopedActive));
        await fetchGate;
        activeTotal -= 1;
        activeByScope.set(scope, scopedActive - 1);
        return videoInfo(id);
    };

    const requests = [
        service.getVideoInfo('a-one', { scopeKey: 'a' }),
        service.getVideoInfo('a-two', { scopeKey: 'a' }),
        service.getVideoInfo('b-one', { scopeKey: 'b' }),
        service.getVideoInfo('c-one', { scopeKey: 'c' }),
        service.getVideoInfo('d-one', { scopeKey: 'd' }),
        service.getVideoInfo('e-one', { scopeKey: 'e' }),
    ];

    await waitFor(() => activeTotal === 4);
    assert.equal(maxActiveTotal, 4, 'la concurrence provider globale doit rester bornée à quatre');
    assert.equal(maxActiveByScope.get('a'), 1, 'une guilde ne doit avoir qu’une résolution active');

    releaseFetches();
    await Promise.all(requests);
    assert.equal(maxActiveTotal, 4);
    assert.equal(maxActiveByScope.get('a'), 1);
});

test('a queued metadata resolution is cancelled before it reaches the provider', async () => {
    const service = new YouTubeService();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
    });
    let fetchCount = 0;
    service.fetchVideoInfo = async (id: string) => {
        fetchCount += 1;
        if (id === 'first') {
            await firstGate;
        }
        return videoInfo(id);
    };

    const first = service.getVideoInfo('first', { scopeKey: 'guild' });
    await waitFor(() => fetchCount === 1);
    const controller = new AbortController();
    const queued = service.getVideoInfo('second', { scopeKey: 'guild', signal: controller.signal });
    controller.abort();

    await assert.rejects(queued, (error: any) => error?.name === 'AbortError');
    assert.equal(fetchCount, 1, 'une opération annulée en file ne doit pas appeler le provider');
    releaseFirst();
    await first;
});

test('playlist cache misses use the same scoped admission and remain single-flight', async () => {
    const service = new YouTubeService();
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
        releaseFetch = resolve;
    });
    let active = 0;
    let maxActive = 0;
    let fetchCount = 0;
    service.fetchPlaylistTracks = async (id: string) => {
        fetchCount += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await fetchGate;
        active -= 1;
        return { id, title: id, itemCount: 0, tracks: [] };
    };

    const first = service.getPlaylistTracks('same-playlist', 'A', '1', { scopeKey: 'guild' });
    const duplicate = service.getPlaylistTracks('same-playlist', 'B', '2', { scopeKey: 'guild' });
    const next = service.getPlaylistTracks('next-playlist', 'A', '1', { scopeKey: 'guild' });

    await waitFor(() => active === 1);
    assert.equal(fetchCount, 1, 'la même playlist doit partager une résolution en vol');
    assert.equal(maxActive, 1);
    releaseFetch();

    const [firstResult, duplicateResult] = await Promise.all([first, duplicate, next]);
    assert.equal(fetchCount, 2);
    assert.equal(maxActive, 1, 'une guilde ne doit pas résoudre deux playlists simultanément');
    assert.equal(firstResult?.id, duplicateResult?.id);
});

test('createTrackFromUrl delegates admission once and propagates the abort signal without nested deadlock', async () => {
    const service = new YouTubeService();
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    service.fetchVideoInfo = async (id: string, signal?: AbortSignal) => {
        observedSignal = signal;
        return videoInfo(id);
    };

    const track = await Promise.race([
        service.createTrackFromUrl(
            'https://www.youtube.com/watch?v=abcdefghijk',
            'Requester',
            '123',
            { scopeKey: 'guild', signal: controller.signal }
        ),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('nested admission deadlock')), 250)),
    ]);

    assert.equal(track?.sourceId, 'abcdefghijk');
    assert.equal(observedSignal, controller.signal);
});

test('video and playlist metadata caches are LRU-bounded and eagerly remove expired entries', async t => {
    let now = 1_000;
    t.mock.method(Date, 'now', () => now);
    const service = new YouTubeService();
    const videoFetches: string[] = [];
    const playlistFetches: string[] = [];
    service.fetchVideoInfo = async (id: string) => {
        videoFetches.push(id);
        return videoInfo(id);
    };
    service.fetchPlaylistTracks = async (id: string) => {
        playlistFetches.push(id);
        return { id, title: `Playlist ${id}`, itemCount: 0, tracks: [] };
    };

    for (let i = 1; i <= 256; i++) {
        await service.getVideoInfo('video-' + i);
        await service.getPlaylistTracks('playlist-' + i, 'A', '1');
        now += 10;
    }
    await service.getVideoInfo('video-1'); // Refresh LRU, not TTL.
    await service.getVideoInfo('video-257');
    await service.getPlaylistTracks('playlist-257', 'A', '1');
    assert.equal(service.videoInfoCache.size, 256);
    assert.equal(service.playlistCache.size, 256);

    await service.getVideoInfo('video-1');
    await service.getVideoInfo('video-2');
    await service.getPlaylistTracks('playlist-2', 'A', '1');
    await service.getPlaylistTracks('playlist-1', 'A', '1');
    assert.deepEqual(videoFetches.slice(256), ['video-257', 'video-2']);
    assert.deepEqual(playlistFetches.slice(256), ['playlist-257', 'playlist-1']);

    now = 1_000 + 600_000 + 10;
    await service.getVideoInfo('video-257');
    await service.getPlaylistTracks('playlist-257', 'A', '1');
    assert.equal(service.videoInfoCache.size, 255);
    assert.equal(service.playlistCache.size, 255);
    await service.getVideoInfo('video-1');
    await service.getPlaylistTracks('playlist-2', 'A', '1');
    assert.deepEqual(videoFetches.slice(258), ['video-1']);
    assert.deepEqual(playlistFetches.slice(258), ['playlist-2']);
});

test('negative metadata results use the short TTL and are fetched again after expiry', async t => {
    let now = 1_000;
    t.mock.method(Date, 'now', () => now);
    const service = new YouTubeService();
    let fetchCount = 0;
    let playlistFetches = 0;
    service.fetchPlaylistTracks = async () => {
        playlistFetches++;
        return null;
    };
    service.fetchVideoInfo = async (id: string) => {
        fetchCount += 1;
        return id === 'missing' ? null : videoInfo(id);
    };
    await service.getVideoInfo('present');
    assert.equal(await service.getVideoInfo('missing'), null);
    assert.equal(await service.getPlaylistTracks('missing', 'A', '1'), null);
    now += 29_999;
    assert.equal(await service.getPlaylistTracks('missing', 'B', '2'), null);
    assert.equal(playlistFetches, 1);
    assert.equal(await service.getVideoInfo('missing'), null);
    assert.equal(fetchCount, 2);
    now++;
    assert.equal(await service.getPlaylistTracks('missing', 'B', '2'), null);
    assert.equal(playlistFetches, 2);
    assert.equal(await service.getVideoInfo('missing'), null);
    assert.equal(fetchCount, 3, 'un résultat négatif expiré doit être résolu à nouveau');
    assert.equal((await service.getVideoInfo('present')).id, 'present');
    assert.equal(fetchCount, 3, 'a successful result keeps its ten-minute TTL');
});

test('video and playlist lookups never reuse expired metadata after a clock rollback', async t => {
    let now = 1_000;
    t.mock.method(Date, 'now', () => now);
    const service = new YouTubeService();
    let videoFetches = 0;
    let playlistFetches = 0;
    service.fetchVideoInfo = async (id: string) => {
        if (id === 'target' && ++videoFetches === 1) return null;
        return { ...videoInfo(id), title: `Video ${videoFetches}` };
    };
    service.fetchPlaylistTracks = async (id: string) => {
        if (id === 'target' && ++playlistFetches === 1) return null;
        return { id, title: `Playlist ${playlistFetches}`, itemCount: 0, tracks: [] };
    };
    const lookup = (id: string) => Promise.all([
        service.getVideoInfo(id),
        service.getPlaylistTracks(id, 'Requester', '1'),
    ]);

    assert.deepEqual(await lookup('target'), [null, null]);
    await lookup('other');
    now = 30_999;
    assert.deepEqual(await lookup('target'), [null, null]);
    now = 31_000;
    await lookup('other');
    now = 20_000;
    const recovered = await lookup('target');
    assert.deepEqual(recovered.map(item => item?.title), ['Video 2', 'Playlist 2']);
    now = 31_000;
    assert.deepEqual(await lookup('target'), recovered);

    now = 619_999;
    await lookup('other');
    assert.deepEqual(await lookup('target'), recovered);
    now = 620_000;
    await lookup('other');
    now = 600_000;
    assert.deepEqual((await lookup('target')).map(item => item?.title), ['Video 3', 'Playlist 3']);
    assert.equal(videoFetches, 3);
    assert.equal(playlistFetches, 3);
});
