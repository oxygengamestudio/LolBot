import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { before, test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';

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

const abortError = new DOMException('Provider aborted', 'AbortError');
const searchFailureCases = [
    { name: 'abort with cancelled signal', error: abortError, signalState: 'cancelled', logs: false },
    { name: 'abort with live signal', error: abortError, signalState: 'live', logs: true },
    { name: 'abort without signal', error: abortError, signalState: 'absent', logs: true },
    { name: 'timeout before cancellation', error: new Error('Provider timed out'), signalState: 'cancelled', logs: true },
    { name: '429 before cancellation', error: new Error('HTTP 429'), signalState: 'cancelled', logs: true },
] as const;

for (const stage of ['web', 'yt-dlp'] as const) {
    test(`${stage} search silences only cancellation errors with a cancelled signal`, async (t) => {
        for (const { name, error, signalState, logs } of searchFailureCases) {
            await t.test(name, async (t) => {
                const service = new YouTubeService();
                const controller = new AbortController();
                const signal = signalState === 'absent' ? undefined : controller.signal;
                const fail = (operationSignal?: AbortSignal): Promise<never> => {
                    assert.equal(operationSignal, signal);
                    const failure = Promise.reject(error);
                    if (signalState === 'cancelled') controller.abort();
                    return failure;
                };
                const warn = t.mock.method(console, 'warn', () => {});
                t.mock.method(service, 'searchWithYouTubeWeb', async (_query: string, _limit: number, operationSignal?: AbortSignal) =>
                    stage === 'web' ? fail(operationSignal) : []);
                const fallback = t.mock.method(service, 'runYtdlpJson', async (_args: string[], operationSignal?: AbortSignal) =>
                    stage === 'yt-dlp' ? fail(operationSignal) : { entries: [{ id: 'abcdefghijk', title: 'Fixture' }] });

                const result = service.search('fixture', 1, { signal });
                if (signalState === 'cancelled') {
                    await assert.rejects(result, { name: 'AbortError', message: 'Media search aborted' });
                } else {
                    const ids = (await result).map((item: { id: string }) => item.id);
                    assert.deepEqual(ids, stage === 'web' ? ['abcdefghijk'] : []);
                }
                assert.equal(fallback.mock.callCount(), stage === 'web' && signalState === 'cancelled' ? 0 : 1);
                const warning = stage === 'web'
                    ? 'YouTube web search failed, falling back to yt-dlp:'
                    : 'yt-dlp ytsearch fallback failed:';
                assert.deepEqual(warn.mock.calls.map((call) => call.arguments), logs ? [[warning, error.message]] : []);
            });
        }
    });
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

test('a queued text search reuses autocomplete only if it found a usable result', async () => {
    const query = 'fixture artist';
    const match = { id: 'abcdefghijk', title: query, duration: '3:00', thumbnail: '' };
    const unrelated = { ...match, title: 'completely unrelated' };
    for (const firstBatch of [[match], [], [unrelated]]) {
        const service = new YouTubeService();
        let calls = 0;
        service.searchWithYouTubeWeb = async () => ++calls === 1 ? firstBatch : [match];
        service.searchWithYtdlp = async () => [];
        const scopeKey = 'guild';
        const suggestions = service.search(query, 1, { scopeKey, signal: new AbortController().signal });
        const play = service.searchWithRanking(query, 1, { scopeKey, playbackSignal: new AbortController().signal });
        const [options, tracks] = await Promise.all([suggestions, play]);
        const usable = firstBatch[0] === match;
        assert.equal(options.length, usable ? 1 : 0);
        assert.equal(tracks[0]?.id, match.id);
        assert.equal(calls, usable ? 1 : 2);
    }
});

for (const limit of ['guild', 'global']) {
    test(`cancelled text searches release the ${limit} wait list and allow immediate resubmission`, async () => {
        const service = new YouTubeService();
        const gate = Promise.withResolvers<void>();
        const calls: string[] = [];
        service.searchWithYouTubeWeb = async (query: string) => {
            calls.push(query);
            await gate.promise;
            return [{ id: 'abcdefghijk', title: query, duration: '3:00', thumbnail: '' }];
        };
        const blockers = Array.from({ length: limit === 'guild' ? 1 : 4 }, (_, i) =>
            service.search(`busy ${i}`, 1, { scopeKey: String(i) }));
        const scopeKey = limit === 'guild' ? '0' : 'other';
        const search = (query: string, controller: AbortController) =>
            service.searchWithRanking(query, 1, { scopeKey, playbackSignal: controller.signal });
        const [first, second, fresh] = [new AbortController(), new AbortController(), new AbortController()];
        const cancelled = [search('café', first), search('CAFE!', second)];
        await turn();
        const semaphore = limit === 'guild' ? service.scopedProviderSemaphores.get(scopeKey) : service.globalProviderSemaphore;
        assert.equal(semaphore.waiters.length, 1);
        second.abort();
        assert.equal(semaphore.waiters.length, 1);
        const ahead = service.search('next', 1, { scopeKey: limit === 'guild' ? scopeKey : 'another' });
        await turn();
        assert.equal(semaphore.waiters.length, 2);
        first.abort();
        assert.equal(semaphore.waiters.length, 1);
        const retry = search('cafe', fresh); // Before the abandoned promise's finally runs.
        await turn();
        const late = service.search('Café', 1, { scopeKey });
        await turn();
        assert.equal(semaphore.waiters.length, 2);
        assert.equal(service.searchCache.size, 0);
        assert.equal(calls.length, blockers.length);
        gate.resolve();
        await Promise.all([...blockers, ...cancelled, ahead]);
        assert.equal((await retry)[0]?.title, 'cafe');
        assert.equal((await late)[0]?.title, 'cafe');
        assert.deepEqual(calls.slice(blockers.length), ['next', 'cafe']);
        assert.equal(getEventListeners(fresh.signal, 'abort').length, 0);
        assert.equal(service.searchInFlight.size, 0);
        assert.equal(service.scopedProviderSemaphores.size, 0);
        assert.equal(service.globalProviderSemaphore.idle, true);
    });
}

test('a stable subscriber survives both /play and autocomplete cancellation', async () => {
    const service = new YouTubeService();
    const scopeKey = 'guild';
    const autocomplete = new AbortController();
    const playback = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    service.searchWithYouTubeWeb = async (title: string, _limit: number, signal?: AbortSignal) => {
        signals.push(signal);
        if (signal) {
            autocomplete.abort();
            throw abortError;
        }
        return [{ id: 'abcdefghijk', title, duration: '3:00', thumbnail: '' }];
    };
    const suggestions = service.search('song', 1, { scopeKey, signal: autocomplete.signal });
    const play = service.searchWithRanking('song', 1, { scopeKey, playbackSignal: playback.signal });
    const stable = service.search('song', 1, { scopeKey });
    playback.abort();
    await assert.rejects(suggestions, { name: 'AbortError' });
    await play;
    assert.equal((await stable)[0]?.title, 'song');
    assert.deepEqual(signals, [autocomplete.signal, undefined]);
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

test('Data API video fields preserve metadata and yt-dlp fallback behavior', async (t) => {
    const service = new YouTubeService();
    service.apiKey = 'test';
    t.mock.method(console, 'warn', () => {});
    const fallback = t.mock.method(service, 'getVideoInfoWithYtdlp', async (id: string) => videoInfo(id));
    const requests: URL[] = [];
    service.fetchJson = async (rawUrl: string) => {
        const url = new URL(rawUrl);
        requests.push(url);
        const id = url.searchParams.get('id');
        if (id === 'missing') return { items: [] };
        if (id === 'error') throw new Error('test request failure');

        const thumbnails = { default: { url: 'small' }, ...(id === 'high' && { high: { url: 'large' } }) };
        return { items: [{
            id,
            snippet: { title: 'A &amp; B', channelTitle: 'C &amp; D', channelId: 'UC1', thumbnails },
            contentDetails: { duration: 'PT1M2S' },
        }] };
    };

    for (const [id, thumbnail] of [['high', 'large'], ['default', 'small']]) {
        assert.deepEqual(await service.getVideoInfo(id), {
            id, title: 'A & B', channelTitle: 'C & D', channelId: 'UC1', duration: 62, thumbnail,
        });
    }
    assert.equal(await service.getVideoInfo('missing'), null);
    assert.equal(fallback.mock.callCount(), 0);

    assert.deepEqual(await service.getVideoInfo('error'), videoInfo('error'));
    assert.equal(fallback.mock.callCount(), 1);
    assert.equal(fallback.mock.calls[0].arguments[0], 'error');

    assert.deepEqual(requests.map(({ searchParams }) => searchParams.get('id')), ['high', 'default', 'missing', 'error']);
    for (const { pathname, searchParams } of requests) {
        assert.equal(pathname, '/youtube/v3/videos');
        assert.equal(searchParams.get('part'), 'snippet,contentDetails');
        assert.equal(searchParams.get('fields'),
            'items(id,snippet(title,channelTitle,channelId,thumbnails(high/url,default/url)),contentDetails/duration)');
    }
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

test('video and playlist metadata caches are LRU-bounded and eagerly remove expired entries', async () => {
    const service = new YouTubeService();
    service.metadataCacheMaxEntries = 3;
    service.fetchVideoInfo = async (id: string) => videoInfo(id);
    service.fetchPlaylistTracks = async (id: string) => ({
        id,
        title: `Playlist ${id}`,
        itemCount: 0,
        tracks: [],
    });

    await service.getVideoInfo('video-1');
    await service.getVideoInfo('video-2');
    await service.getVideoInfo('video-3');
    await service.getVideoInfo('video-1'); // Refresh video-1 in the LRU.
    await service.getVideoInfo('video-4');

    assert.equal(service.videoInfoCache.size, 3);
    assert.equal(service.videoInfoCache.has('video-2'), false);
    assert.equal(service.videoInfoCache.has('video-1'), true);

    await service.getPlaylistTracks('playlist-1', 'A', '1');
    await service.getPlaylistTracks('playlist-2', 'A', '1');
    await service.getPlaylistTracks('playlist-3', 'A', '1');
    await service.getPlaylistTracks('playlist-4', 'A', '1');

    assert.equal(service.playlistCache.size, 3);
    assert.equal(service.playlistCache.has('playlist-1'), false);

    service.videoInfoCache.get('video-1').expiresAt = Date.now() - 1;
    service.playlistCache.get('playlist-2').expiresAt = Date.now() - 1;
    await service.getVideoInfo('video-5');
    await service.getPlaylistTracks('playlist-5', 'A', '1');

    assert.equal(service.videoInfoCache.has('video-1'), false);
    assert.equal(service.playlistCache.has('playlist-2'), false);
});

test('YouTube web warnings retain redirect paths and leave non-HTTP errors intact', async (t) => {
    const redirect = 'Too many redirects for https://m.youtube.com/results/loop%3Fpart%23hash';
    const oversized = 'Response too large for https://www.youtube.com/results';
    const jsonError = 'Unexpected token in JSON at https://www.youtube.com/results?fixture=1#trace';
    const cases = [
        [new Error(redirect + '?search_query=fixture#trace'), redirect],
        [new Error(oversized + '#trace'), oversized],
        [new SyntaxError(jsonError), jsonError],
    ] as const;

    for (const [error, detail] of cases) {
        await t.test(error.name + ': ' + detail, async (t) => {
            const service = new YouTubeService();
            const warn = t.mock.method(console, 'warn', () => {});
            t.mock.method(service, 'searchWithYouTubeWeb', async () => { throw error; });
            const fallback = t.mock.method(service, 'runYtdlpJson', async () => ({
                entries: [{ id: 'abcdefghijk', title: 'Fixture' }],
            }));

            assert.equal((await service.search('fixture', 1))[0]?.id, 'abcdefghijk');
            assert.equal(fallback.mock.callCount(), 1);
            assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
                ['YouTube web search failed, falling back to yt-dlp:', detail],
            ]);
        });
    }
});

test('YouTube Data API warnings omit URL parameters while cooldowns use the raw failures', async (t) => {
    const cases = [
        ['video', 'HTTP 429 from https://www.googleapis.com/youtube/v3/videos', '?id=fixture#trace', 1, 15],
        ['playlist', 'HTTP 500 from https://www.googleapis.com/youtube/v3/playlists', '?id=fixture-quota', 1, 15],
        ['video', 'Request timeout after 15000ms for https://www.googleapis.com/youtube/v3/videos', '?id=fixture', 3, 5],
    ] as const;

    for (const [kind, detail, urlSuffix, failures, cooldownMinutes] of cases) {
        await t.test(detail, async (t) => {
            const service = new YouTubeService();
            service.apiKey = 'fixture';
            const now = 30_000;
            t.mock.method(Date, 'now', () => now);
            const error = new Error(detail + urlSuffix);
            const warn = t.mock.method(console, 'warn', () => {});
            const decision = t.mock.method(service, 'noteDataApiFailure');
            const upstream = t.mock.method(
                service, kind === 'video' ? 'getVideoInfoWithGoogle' : 'getPlaylistTracksWithGoogle',
                async () => { throw error; }
            );
            const fallback = t.mock.method(
                service, kind === 'video' ? 'getVideoInfoWithYtdlp' : 'getPlaylistTracksWithYtdlp',
                async () => null
            );
            const lookup = (id: string) => kind === 'video'
                ? service.getVideoInfo(id)
                : service.getPlaylistTracks(id, 'Fixture', '1');

            for (let index = 0; index < failures; index++) {
                assert.equal(await lookup(`fixture-${index}`), null);
                assert.equal(decision.mock.calls[index]?.arguments[0], error);
                assert.equal(service.dataApiUnavailableUntil, index + 1 === failures ? now + cooldownMinutes * 60_000 : 0);
            }
            assert.equal(error.message, detail + urlSuffix);
            assert.equal(await lookup('during-cooldown'), null);
            assert.equal(upstream.mock.callCount(), failures);
            assert.equal(fallback.mock.callCount(), failures + 1);
            assert.deepEqual(warn.mock.calls.map(call => call.arguments), Array.from({ length: failures }, () => [
                `YouTube Data API ${kind} lookup failed, falling back to yt-dlp:`, detail,
            ]));
        });
    }
});

test('negative metadata results use the short TTL and are fetched again after expiry', async () => {
    const service = new YouTubeService();
    let fetchCount = 0;
    service.fetchVideoInfo = async () => {
        fetchCount += 1;
        return null;
    };

    const before = Date.now();
    assert.equal(await service.getVideoInfo('missing'), null);
    assert.equal(await service.getVideoInfo('missing'), null);
    assert.equal(fetchCount, 1);

    const cached = service.videoInfoCache.get('missing');
    assert.ok(cached);
    assert.ok(cached.expiresAt >= before + 29_000);
    assert.ok(cached.expiresAt <= Date.now() + 30_000);

    cached.expiresAt = Date.now() - 1;
    assert.equal(await service.getVideoInfo('missing'), null);
    assert.equal(fetchCount, 2, 'un résultat négatif expiré doit être résolu à nouveau');
});

test('Data API field masks preserve playlist metadata and match durations by id', async () => {
    const high = { url: 'large' };
    const small = { url: 'small' };
    const thumbnails = { high, default: small };
    const results = [];
    for (const full of [true, false]) {
        const service = new YouTubeService();
        service.apiKey = 'test';
        service.getPlaylistTracksWithYtdlp = () => assert.fail('unexpected fallback');
        const extra = full ? { description: 'Unused', publishedAt: '2026-01-01T00:00:00Z' } : {};
        const responses = [
            [{ snippet: { ...extra, title: 'Rock &amp; pop' } }],
            [
                { snippet: { ...extra, resourceId: { videoId: 'a' }, title: 'A &amp; B', thumbnails } },
                { snippet: { title: 'Unavailable' } },
                { snippet: { resourceId: { videoId: 'b' }, title: 'B', thumbnails: { default: small } } },
                { snippet: { resourceId: { videoId: 'c' } } },
            ],
            [{ id: 'b', contentDetails: { duration: 'PT3M' } }, { id: 'a', contentDetails: { duration: 'PT1M2S' } }],
        ];
        const requests: URL[] = [];
        service.fetchJson = async (url: string) => {
            requests.push(new URL(url));
            const items = responses.shift();
            return full ? { items, etag: 'unused', pageInfo: { totalResults: items?.length } } : { items };
        };

        const playlist = await service.getPlaylistTracks('list', 'Listener', '1');
        assert.deepEqual(requests.map(({ pathname, searchParams }) =>
            [pathname.split('/').pop(), searchParams.get('part'), searchParams.get('fields')]), [
            ['playlists', 'snippet', 'items/snippet/title'],
            ['playlistItems', 'snippet', 'items(snippet(title,resourceId/videoId,thumbnails(high/url,default/url)))'],
            ['videos', 'contentDetails', 'items(id,contentDetails/duration)'],
        ]);
        assert.equal(requests[2].searchParams.get('id'), 'a,b,c');
        results.push(playlist);
    }

    assert.deepEqual(results[1], results[0]);
    const playlist = results[1];
    assert.equal(playlist.title, 'Rock & pop');
    assert.deepEqual(playlist.tracks.map((track: any) => [track.id, track.title, track.duration, track.thumbnail]), [
        ['a', 'A & B', 62, 'large'], ['b', 'B', 180, 'small'], ['c', 'Unknown title', 0, ''],
    ]);
});

test('an empty playlist returns null but failed duration lookup still falls back', async (t) => {
    const service = new YouTubeService();
    service.apiKey = 'test';
    t.mock.method(console, 'warn', () => {});
    const fallback = t.mock.fn(async () => ({ title: 'Backup', entries: [{ id: 'abcdefghijk' }] }));
    service.runYtdlpJson = fallback;
    service.fetchJson = async () => ({});
    assert.equal(await service.getPlaylistTracks('missing', 'A', '1'), null);
    assert.equal(fallback.mock.callCount(), 0);

    service.fetchJson = async (url: string) => {
        if (new URL(url).pathname.endsWith('/videos')) throw new Error('test failure');
        return { items: [{ snippet: { title: 'List', resourceId: { videoId: 'abcdefghijk' } } }] };
    };
    assert.equal((await service.getPlaylistTracks('list', 'A', '1'))?.title, 'Backup');
    assert.equal(fallback.mock.callCount(), 1);
});
