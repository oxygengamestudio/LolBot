import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AudioPlayerStatus, createAudioPlayer, entersState, NoSubscriberBehavior, StreamType } from '@discordjs/voice';
import type { Track } from '../src/types/index.js';

const testDataDir = join(tmpdir(), `lolbot-native-opus-${process.pid}`);
process.env.NODE_ENV = 'test';
process.env.DISCORD_TOKEN = 'offline-test';
process.env.DISCORD_CLIENT_ID = '123456789012345678';
process.env.DATA_DIR = testDataDir;

let wrapper: any;
let originalReadyTimeout: number;

before(async () => {
    await mkdir(testDataDir, { recursive: true });
    ({ audioWrapper: wrapper } = await import('../src/audio/AudioWrapper.js'));
    await wrapper.dependenciesReady;
    originalReadyTimeout = wrapper.directStreamReadyWaitMs;
    wrapper.directStreamReadyWaitMs = 25;
});

after(async () => {
    wrapper.directStreamReadyWaitMs = originalReadyTimeout;
    wrapper.clearCache();
    await rm(testDataDir, { recursive: true, force: true });
});

const track: Track = {
    id: 'native-opus-test', provider: 'youtube', sourceId: 'native-opus-test',
    canonicalUrl: 'https://www.youtube.com/watch?v=native-opus-test',
    url: 'https://www.youtube.com/watch?v=native-opus-test', title: 'Native Opus fixture',
    duration: 180, thumbnail: '', requestedBy: 'Tester', requestedById: '200000000000000001',
};
const silencePacket = Buffer.from([0xf8, 0xff, 0xfe]);

// Small Ogg pages exercise the real demuxer without downloads or external binaries.
function oggPage(packet: Buffer, sequence: number): Buffer {
    const header = Buffer.alloc(28);
    header.write('OggS');
    header[5] = sequence === 0 ? 2 : 0;
    header.writeUInt32LE(1, 14);
    header.writeUInt32LE(sequence, 18);
    header[26] = 1;
    header[27] = packet.length;
    const page = Buffer.concat([header, packet]);
    let crc = 0;
    for (const byte of page) {
        crc ^= byte << 24;
        for (let bit = 0; bit < 8; bit += 1) {
            crc = (crc << 1) ^ ((crc & 0x80000000) ? 0x04c11db7 : 0);
        }
    }
    page.writeUInt32LE(crc >>> 0, 22);
    return page;
}

function initialAudio(): Buffer {
    const head = Buffer.alloc(19);
    head.write('OpusHead');
    head[8] = 1;
    head[9] = 2;
    head.writeUInt32LE(48_000, 12);
    return Buffer.concat([oggPage(head, 0), oggPage(silencePacket, 1), oggPage(silencePacket, 2)]);
}

function httpBody(errorOnAbort = false) {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let signal: AbortSignal | undefined;
    let cancellations = 0;
    const body = new ReadableStream<Uint8Array>({
        start(value) { controller = value; },
        cancel() { cancellations += 1; },
    });
    return {
        controller,
        get signal() { return signal; },
        get cancellations() { return cancellations; },
        fetch: async (_input: unknown, init?: RequestInit) => {
            signal = init?.signal ?? undefined;
            if (errorOnAbort) {
                signal?.addEventListener('abort', () => {
                    controller.error(new DOMException('The request was aborted', 'AbortError'));
                }, { once: true });
            }
            return new Response(body);
        },
    };
}

async function waitFor(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 1_000;
    while (!predicate()) {
        assert.ok(Date.now() < deadline, 'native HTTP stream cleanup must complete');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

function createResource() {
    return wrapper.createNativeOpusResource(track, 'https://media.example.invalid/test.ogg', StreamType.OggOpus, 0);
}

test('an HTTP body failure before audio starts returns null without an uncaught source error', async t => {
    const http = httpBody();
    t.mock.method(globalThis, 'fetch', http.fetch);
    const pending = createResource();
    setImmediate(() => http.controller.error(new Error('socket interrupted before first byte')));

    assert.equal(await pending, null);
    assert.equal(http.signal?.aborted, true);
});

test('an HTTP body interruption during playback reaches the player and closes its resource', async t => {
    const http = httpBody();
    t.mock.method(globalThis, 'fetch', http.fetch);
    http.controller.enqueue(initialAudio());
    const resource = await createResource();
    assert.ok(resource);
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    const errors: Error[] = [];
    player.on('error', error => errors.push(error));
    t.after(() => { player.stop(true); wrapper.teardownResource(resource); });
    player.play(resource);
    await entersState(player, AudioPlayerStatus.Playing, 250);

    http.controller.error(new Error('HTTP socket interrupted during playback'));
    await waitFor(() => errors.length > 0 && resource.playStream.destroyed);

    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /HTTP socket interrupted/);
    assert.equal(http.signal?.aborted, true);
});

test('stopping the audio consumer cancels an unfinished HTTP body', async t => {
    const http = httpBody();
    t.mock.method(globalThis, 'fetch', http.fetch);
    http.controller.enqueue(initialAudio());
    const resource = await createResource();
    assert.ok(resource);
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    player.on('error', () => undefined);
    t.after(() => { player.stop(true); wrapper.teardownResource(resource); });
    player.play(resource);
    await entersState(player, AudioPlayerStatus.Playing, 250);

    player.stop(true);
    await waitFor(() => http.cancellations === 1 && http.signal?.aborted === true);
    assert.equal(resource.playStream.destroyed, true);
});

test('explicit teardown safely handles the HTTP abort error and remains idempotent', async t => {
    const http = httpBody(true);
    t.mock.method(globalThis, 'fetch', http.fetch);
    http.controller.enqueue(initialAudio());
    const resource = await createResource();
    assert.ok(resource);
    t.after(() => wrapper.teardownResource(resource));

    wrapper.teardownResource(resource);
    wrapper.teardownResource(resource);
    await waitFor(() => resource.playStream.destroyed);
    assert.equal(http.signal?.aborted, true);
});

test('a normally completed HTTP stream preserves all decoded Opus packets', async t => {
    const http = httpBody();
    t.mock.method(globalThis, 'fetch', http.fetch);
    http.controller.enqueue(initialAudio());
    const resource = await createResource();
    assert.ok(resource);
    t.after(() => wrapper.teardownResource(resource));
    http.controller.enqueue(oggPage(silencePacket, 3));
    http.controller.close();

    const packets: Buffer[] = [];
    for await (const packet of resource.playStream) packets.push(packet);
    assert.deepEqual(packets, [silencePacket, silencePacket, silencePacket]);
});
