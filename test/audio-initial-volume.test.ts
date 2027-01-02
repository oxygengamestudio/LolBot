import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, mock, test } from 'node:test';
import prism from 'prism-media';
import type { Track } from '../src/types/index.js';

const track: Track = {
    id: 'volume', title: 'Volume', url: 'https://example.invalid/volume', duration: 10,
    thumbnail: '', requestedBy: 'Tester', requestedById: '200000000000000001',
};
const frameBytes = 960 * 2 * 2;
function pcm(sample: number, frames: number): Buffer {
    const pair = Buffer.alloc(4);
    pair.writeInt16LE(sample, 0);
    pair.writeInt16LE(-sample, 2);
    return Buffer.alloc(frames * frameBytes, pair);
}

let root: string;
let wrapper: any;
let output: PassThrough;
let ffmpegArgs: string[];

// Substitute only the subprocesses. Keep the actual mixer, inline gain, encoder and readiness checks.
function spawn(file: string, args: string[]) {
    const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: 0,
    });
    if (args.includes('-version') || args.includes('--version') || file === 'fake-ytdlp') {
        queueMicrotask(() => {
            child.stdout.end();
            child.emit('close', 0);
        });
    } else {
        assert.equal(file, 'fake-ffmpeg');
        ffmpegArgs = args;
        output = child.stdout;
        child.stdout.once('end', () => child.emit('close', 0));
        if (!args.includes('copy')) queueMicrotask(() => child.stdout.write(pcm(1000, 8)));
    }
    return child;
}

before(async () => {
    root = await mkdtemp(join(tmpdir(), 'lolbot-volume-'));
    process.env.DATA_DIR = root;
    process.env.CACHE_DIR = join(root, 'cache');
    process.env.FFMPEG_PATH = 'fake-ffmpeg';
    process.env.YTDLP_PATH = 'fake-ytdlp';
    mock.method(childProcess, 'spawn', spawn);
    syncBuiltinESMExports();
    ({ audioWrapper: wrapper } = await import('../src/audio/AudioWrapper.js'));
    assert.equal(await wrapper.dependenciesReady, true);
});

after(async () => {
    mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { force: true, recursive: true });
});

for (const [route, volume, gain, fade] of [
    ['direct', 0, 0, 0],
    ['direct', 50, 0.5, 0],
    ['direct', 100, 1, 0],
    ['direct', 200, 2, 0],
    ['direct', 50, 0.5, 2],
    ['direct', -10, 0, 0],
    ['direct', 250, 2, 0],
    ['ytdlp', 50, 0.5, 0],
    ['unreliable', 0, 0, 2],
    ['url', 200, 2, 0],
    ['retry', 50, 0.5, 2],
] as const) {
    test(`${route} at ${volume}% with ${fade}s fade sets gain before encoding and allows live changes`, async (t) => {
        const guild = `guild-${route}-${volume}-${fade}`;
        const writes = t.mock.method(prism.opus.Encoder.prototype, 'write');
        if (route === 'direct') {
            t.mock.method(wrapper, 'waitForWarmDirectUrl', async () => 'https://example.invalid/audio.m4a');
        } else if (route === 'unreliable') {
            wrapper.markDirectStreamUnreliable(guild, track.id);
        } else if (route === 'url') {
            t.mock.method(wrapper, 'resolveDirectStreamUrlQuick', async () => null);
        }

        const attempts = t.mock.method(wrapper, 'createResourceWithYtdlpArgs');
        if (route === 'retry') {
            t.mock.method(wrapper, 'hasCookieEnv', () => true);
            attempts.mock.mockImplementationOnce(async () => ({
                resource: null, ytdlpErrors: 'Could not copy cookie database',
            }));
        }
        const song = route === 'url' ? { ...track, sourceType: 'url' } : track;
        const resource = await wrapper.createResource(guild, song, 0, false, volume, fade);
        assert.ok(resource);
        t.after(() => wrapper.teardownResource(resource));
        assert.equal(resource.metadata.sourceMode, route === 'direct' ? 'direct-ffmpeg' : 'ytdlp');
        assert.equal(Boolean(resource.metadata.mixer), fade > 0);
        if (route === 'retry') {
            assert.equal(attempts.mock.callCount(), 2);
            assert.equal(attempts.mock.calls[0].arguments[2], true);
            assert.equal(attempts.mock.calls[1].arguments[2], false);
        }

        assert.equal(ffmpegArgs.filter(arg => arg === '-filter_threads').length, 1);
        assert.equal(ffmpegArgs[ffmpegArgs.indexOf('-filter_threads') + 1], '1');

        // Check the PCM already consumed by Opus, not just the setting visible after readiness.
        const encodedInput = () => Buffer.concat(writes.mock.calls.map(call => call.arguments[0] as Buffer));
        assert.equal(resource.playStream.readableLength, 8);
        assert.deepEqual(encodedInput(), pcm(1000 * gain, 8));
        resource.volume.setVolume(0.25);
        output.end(pcm(1000, 1));
        let packets = 0;
        for await (const _packet of resource.playStream) packets++;
        assert.equal(packets, 9);
        assert.deepEqual(encodedInput().subarray(8 * frameBytes), pcm(250, 1));
    });
}

test('unfiltered Opus can bypass PCM only at unity gain', () => {
    const url = 'https://example.invalid/audio.webm?mime=audio%2Fwebm';
    for (const volume of [0, 50, 99.995, 100, 200]) {
        assert.equal(Boolean(wrapper.getNativeOpusStreamType(url, [], 0, volume)), volume === 100);
        assert.equal(wrapper.canCopyDirectOpus(url, [], 0, volume), volume === 100);
    }
});

test('FFmpeg copies Opus without a gain stage or encoder when native playback fails at 100%', async (t) => {
    const url = 'https://example.invalid/audio.webm?mime=audio%2Fwebm';
    const native = t.mock.method(wrapper, 'createNativeOpusResource', async () => null);
    t.mock.method(wrapper, 'waitForProcessStreamReady', async () => 'ready');
    const resource = await wrapper.createResourceWithDirectUrl('guild-copy', track, url, 0, [], 100);
    assert.ok(resource);
    t.after(() => {
        wrapper.teardownResource(resource);
        resource.playStream.destroy();
    });
    assert.equal(native.mock.callCount(), 1);
    assert.equal(resource.volume, undefined);
    assert.equal(resource.encoder, undefined);
});
