import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import { afterEach, test } from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { httpRequest } from '../src/utils/httpClient.js';

type FakeResponse = {
    statusCode: number;
    location?: string;
    encoding?: string;
    body?: Buffer;
    send?: (response: PassThrough, request: EventEmitter) => void;
};

const originalRequest = https.request;

function mockHttps(responses: FakeResponse[]) {
    const requests: string[] = [];
    const requestHeaders: Record<string, string>[] = [];
    const streams: PassThrough[] = [];

    https.request = ((options: Record<string, unknown>, callback: (response: any) => void) => {
        requests.push(`${String(options.protocol)}//${String(options.hostname)}${String(options.path)}`);
        requestHeaders.push(options.headers as Record<string, string>);
        const request = new EventEmitter() as any;
        let activeResponse: PassThrough | undefined;
        request.setTimeout = (_ms: number, callback: () => void) => request.on('timeout', callback);
        request.write = () => true;
        request.destroy = (error?: Error) => {
            activeResponse?.destroy();
            if (error) queueMicrotask(() => request.emit('error', error));
        };
        request.end = () => {
            queueMicrotask(() => {
                const next = responses.shift();
                assert.ok(next, 'une réponse HTTP factice est requise');
                const response = Object.assign(new PassThrough(), {
                    statusCode: next.statusCode,
                    headers: { location: next.location, 'content-encoding': next.encoding },
                });
                activeResponse = response;
                streams.push(response);
                // Once the HTTP message is complete, destroying its request has no effect on zlib.
                response.once('end', () => { request.destroy = () => {}; });
                callback(response);
                if (next.send) next.send(response, request);
                else if (!response.destroyed) response.end(next.body);
            });
        };
        return request;
    }) as typeof https.request;

    return { requests, requestHeaders, streams };
}

afterEach(() => {
    https.request = originalRequest;
});

test('bodyless HTTP responses stop after headers without downloading the page', async () => {
    const observed = mockHttps([{ statusCode: 200 }]);
    const response = await httpRequest({
        url: 'https://on.soundcloud.com/AbC123',
        allowedDomains: ['soundcloud.com'],
        responseType: 'none',
    });

    assert.equal(response.body, null);
    assert.equal(response.finalUrl, 'https://on.soundcloud.com/AbC123');
    assert.equal(observed.streams[0].destroyed, true);
    assert.equal(observed.requests.length, 1);
});

test('every redirect is revalidated against the SoundCloud HTTPS allowlist', async () => {
    for (const location of [
        'https://example.com/track',
        'http://soundcloud.com/user/track',
    ]) {
        const observed = mockHttps([{ statusCode: 302, location }]);
        await assert.rejects(
            httpRequest({
                url: 'https://on.soundcloud.com/AbC123',
                allowedDomains: ['soundcloud.com'],
                responseType: 'none',
            }),
            /Blocked (?:host|non-HTTPS URL)/
        );
        assert.equal(observed.requests.length, 1, 'la cible interdite ne doit jamais être contactée');
    }
});

test('redirect loops stop at the configured maximum', async () => {
    const observed = mockHttps([
        { statusCode: 302, location: 'https://on.soundcloud.com/loop' },
        { statusCode: 302, location: 'https://on.soundcloud.com/loop' },
        { statusCode: 302, location: 'https://on.soundcloud.com/loop' },
    ]);

    await assert.rejects(
        httpRequest({
            url: 'https://on.soundcloud.com/loop',
            allowedDomains: ['soundcloud.com'],
            maxRedirects: 2,
            responseType: 'none',
        }),
        /Too many redirects/
    );
    assert.equal(observed.requests.length, 3);
});

const request = { url: 'https://example.com/data', allowedDomains: ['example.com'] };
const payload = Buffer.alloc(64 * 1024, 0xff);

test('a malformed redirect rejects without exposing either URL and releases the response', { timeout: 2000 }, async () => {
    const { signal } = new AbortController();
    const { requests, streams } = mockHttps([
        { statusCode: 302, location: '/next?key=origin' },
        { statusCode: 302, location: 'https://[invalid.test]/?token=target' },
    ]);

    await assert.rejects(httpRequest({ ...request, signal }), (error: Error) => {
        assert.deepEqual(error, new Error('Invalid HTTP redirect URL'));
        return true;
    });
    assert.deepEqual(requests, [request.url, 'https://example.com/next?key=origin']);
    assert.equal(streams[1].destroyed, true);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('a stalled redirect or error body still times out after the result settles', async () => {
    const pending: EventEmitter[] = [];
    const stall = (response: PassThrough, req: EventEmitter) => {
        response.write('partial');
        pending.push(req);
    };
    const { streams } = mockHttps([
        { statusCode: 302, location: '/target', send: stall },
        { statusCode: 200, body: Buffer.from('ok') },
        { statusCode: 404, send: stall },
    ]);
    assert.equal((await httpRequest(request)).body, 'ok');
    await assert.rejects(httpRequest(request), /HTTP 404/);
    for (const req of pending) req.emit('timeout');
    assert.equal(streams[0].destroyed, true);
    assert.equal(streams[2].destroyed, true);
});

for (const [encoding, body] of [
    ['identity', payload],
    ['gzip', gzipSync(payload)],
    ['br', brotliCompressSync(payload)],
    ['deflate', deflateSync(payload)],
] as const) {
    test(`${encoding} respects the decoded byte limit without returning a partial buffer`, async () => {
        const reply = { statusCode: 200, encoding, body };
        mockHttps([reply, reply, reply]);
        const options = { ...request, responseType: 'buffer', maxBytes: payload.length } as const;
        assert.deepEqual((await httpRequest(options)).body, payload);
        await assert.rejects(httpRequest({ ...options, maxBytes: payload.length - 1 }), /Response too large/);
        assert.deepEqual((await httpRequest({ ...options, decompress: false })).body, body);
    });

    test(`premature close during ${encoding} rejects and releases the abort listener`, { timeout: 2000 }, async () => {
        const { signal } = new AbortController();
        mockHttps([{ statusCode: 200, encoding, send(response) {
            response.write(body.subarray(0, 8));
            response.destroy();
        } }]);
        await assert.rejects(httpRequest({ ...request, signal }), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
        assert.equal(getEventListeners(signal, 'abort').length, 0);
    });
}

test('identity counts UTF-8 bytes and removes listeners between requests', async () => {
    const text = 'Été • 東京';
    const reply = {
        statusCode: 200,
        send(response: PassThrough) {
            response.setEncoding('utf8');
            response.end(text);
        },
    };
    const { signal } = new AbortController();
    const { streams } = mockHttps([reply, reply]);
    const maxBytes = Buffer.byteLength(text);
    assert.equal((await httpRequest({ ...request, signal, maxBytes })).body, text);
    await assert.rejects(httpRequest({ ...request, signal, maxBytes: maxBytes - 1 }), /Response too large/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(getEventListeners(signal, 'abort').length, 0);
    for (const stream of streams) {
        assert.equal(stream.listenerCount('data'), 0);
        assert.equal(stream.listenerCount('error'), 0);
    }
});

test('abort after HTTP end still interrupts decompression', async () => {
    const controller = new AbortController();
    mockHttps([{ statusCode: 200, encoding: 'gzip', send(response) {
        response.once('end', () => controller.abort());
        response.end(gzipSync(payload));
    } }]);
    await assert.rejects(httpRequest({ ...request, signal: controller.signal }), { name: 'AbortError' });
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('a timeout closes the unfinished body and a later transport error cannot override it', async () => {
    const { signal } = new AbortController();
    const { streams } = mockHttps([{ statusCode: 200, encoding: 'gzip', send(response, req) {
        response.write(gzipSync(payload).subarray(0, 8));
        req.emit('timeout');
        req.emit('error', new Error('socket closed'));
    } }]);
    await assert.rejects(httpRequest({ ...request, signal, timeoutMs: 100 }), /Request timeout after 100ms/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(streams[0].destroyed, true);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('only YouTube HTML search negotiates compression and a truncated gzip falls back to yt-dlp', async (t) => {
    const { YouTubeService } = await import('../src/services/YouTubeService.js');
    const service = new YouTubeService();
    const warn = t.mock.method(console, 'warn', () => {});
    const { requestHeaders } = mockHttps([
        { statusCode: 200, encoding: 'gzip', body: gzipSync(payload).subarray(0, -8) },
        { statusCode: 200, body: Buffer.from('{}') },
    ]);
    service['searchWithYtdlp'] = async () => [
        { id: 'fallback', title: 'Orbite', channelTitle: 'Artist', duration: '3:00', thumbnail: '' },
    ];
    assert.equal((await service.search('Orbite', 1))[0]?.id, 'fallback');
    assert.equal(warn.mock.callCount(), 1);
    await service['fetchJson']('https://www.googleapis.com/youtube/v3/videos');
    assert.equal(requestHeaders[0]['Accept-Encoding'], 'br, gzip');
    assert.equal(requestHeaders[1]['Accept-Encoding'], undefined);
});
