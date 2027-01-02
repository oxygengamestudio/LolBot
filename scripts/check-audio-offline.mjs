// Manual integration check: node scripts/check-audio-offline.mjs
import assert from 'node:assert/strict';
import childProcess, { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const rate = 48_000;
const frameSize = 960; // 20 ms of stereo, signed 16-bit PCM
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;

async function launch() {
    // Only the child loads project modules. Its cwd contains no .env, even when run from the repo.
    const dir = mkdtempSync(resolve(tmpdir(), 'lolbot-audio-'));
    try {
        const child = fork(fileURLToPath(import.meta.url), ['--worker'], {
            cwd: dir, execArgv: ['--import', import.meta.resolve('tsx')],
            timeout: 60_000, // Deadlock guard only. Audio assertions use sample positions.
            env: {
                PATH: process.env.PATH, NODE_ENV: 'test', LOG_LEVEL: 'NONE', DOTENV_CONFIG_QUIET: 'true',
                DISCORD_TOKEN: 'offline-test', DISCORD_CLIENT_ID: '123456789012345678',
                TMPDIR: dir, TMP: dir, TEMP: dir, XDG_CACHE_HOME: dir, TSX_DISABLE_CACHE: '1',
                DATA_DIR: dir, CACHE_DIR: join(dir, 'cache'), FFMPEG_PATH: 'ffmpeg',
                YTDLP_AUTO_DOWNLOAD: 'false', YTDLP_PATH: join(dir, 'absent-yt-dlp'),
            },
        });
        const stop = () => child.kill();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        const [code, signal] = await once(child, 'exit');
        if (signal) throw new Error(`Audio check interrupted (${signal})`);
        process.exitCode = code;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function tone(file, hz, duration, codec) {
    execFileSync('ffmpeg', [
        '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=${rate}:duration=${duration}`,
        '-ac', '2', '-c:a', codec, '-threads', '1', file,
    ]);
}

function guardPlayback(files) {
    const jobs = [];
    const spawn = childProcess.spawn;
    const deny = () => {
        process.exitCode = 1; // Even if a fallback in the wrapper catches this error.
        throw new Error('Unexpected network or subprocess access during offline playback');
    };
    globalThis.fetch = deny;
    Socket.prototype.connect = deny;
    childProcess.spawn = (file, args, options) => {
        if (options?.shell) deny();
        // The wrapper probes both binaries at startup. The missing absolute path returns ENOENT.
        if (file === process.env.YTDLP_PATH && args.join(' ') === '--version') return spawn(file, args, options);
        if (file !== 'ffmpeg') deny();
        if (args.join(' ') !== '-version') {
            const inputs = args.flatMap((arg, i) => arg === '-i' ? [args[i + 1]] : []);
            if (inputs.length !== 1 || !files.includes(inputs[0]) || args.at(-1) !== 'pipe:1') deny();
        }
        const child = spawn(file, args, options);
        jobs.push(new Promise(resolve => child.once('close', code => resolve(code))));
        return child;
    };
    syncBuiltinESMExports();
    return jobs;
}

function capture(resource) {
    const stats = { packets: [], times: [], padding: 0, misses: 0 };
    const read = resource.read.bind(resource);
    resource.read = () => {
        const previous = resource.playbackDuration;
        const packet = read();
        if (!packet) stats.misses++;
        else if (previous === resource.playbackDuration) stats.padding++; // Voice's trailing silence
        else {
            stats.times.push(performance.now());
            stats.packets.push(Buffer.from(packet));
        }
        return packet;
    };
    return stats;
}

function measure(pcm) {
    assert.equal(pcm.length, frameSize * 4, 'Expected one stereo frame');
    let power = 0, peak = 0;
    let cos1 = 0, sin1 = 0, cos2 = 0, sin2 = 0;
    for (let i = 0; i < frameSize; i++) {
        const left = pcm.readInt16LE(i * 4);
        const right = pcm.readInt16LE(i * 4 + 2);
        power += left ** 2 + right ** 2;
        peak = Math.max(peak, Math.abs(left), Math.abs(right));
        // Project the left channel onto both tones, independent of codec phase delay.
        const angle = 2 * Math.PI * 500 * i / rate;
        cos1 += left * Math.cos(angle);
        sin1 += left * Math.sin(angle);
        cos2 += left * Math.cos(3 * angle);
        sin2 += left * Math.sin(3 * angle);
    }
    const rms = Math.sqrt(power / (frameSize * 2));
    assert.ok(rms > 100 && peak < 32767, `Silent or clipped frame (RMS ${rms}, peak ${peak})`);
    return { rms, low: 2 * Math.hypot(cos1, sin1) / frameSize, high: 2 * Math.hypot(cos2, sin2) / frameSize };
}

async function decode({ id, stats, resource, expected }) {
    const { default: prism } = await import('prism-media');
    const { packets, times, padding, misses } = stats;
    const intervals = times.slice(1).map((time, i) => time - times[i]);
    const gap = Math.max(...intervals);
    const fps = 1000 / mean(intervals);
    console.log(`${id}: ${packets.length} frames, ${padding} padding, ${misses} misses. Timing (diagnostic only): ` +
        `${fps.toFixed(2)} fps, max gap ${gap.toFixed(1)} ms`);
    if (gap > 40 || Math.abs(fps - 50) > 1) console.warn(`${id}: irregular timing, check system load`);
    assert.equal(packets.length, expected, id);
    assert.equal(padding, resource.silencePaddingFrames, id);
    assert.equal(misses, 0, id);
    const frames = [];
    const decoder = new prism.opus.Decoder({ rate, channels: 2, frameSize });
    await pipeline(packets, decoder, async stream => {
        for await (const pcm of stream) frames.push(measure(pcm));
    });
    assert.equal(frames.length, expected, 'Missing decoded Opus frames');
    return frames;
}

function checkLevels(mix, half) {
    const ratios = half.map(({ rms }, i) => rms / mix[i].rms);
    for (const [start, end, tolerance] of [[0, 8, 0.055], [70, 85, 0.035]]) {
        const rms = frames => Math.sqrt(mean(frames.slice(start, end).map(x => x.rms ** 2)));
        const fullLevel = rms(mix);
        const halfLevel = rms(half);
        const gain = halfLevel / fullLevel;
        const range = `${start * 20}–${end * 20} ms`;
        console.log(`RMS ${range}: ${halfLevel.toFixed(1)} / ${fullLevel.toFixed(1)}, gain ${gain.toFixed(3)}`);
        assert.ok(Math.abs(gain - 0.5) < tolerance, `Incorrect gain at ${range}`);
    }
    assert.ok(Math.abs(ratios[0] - 0.5) < 0.1, 'Incorrect volume on first packet');
    assert.ok(ratios.slice(2, 90).every(x => Math.abs(x - 0.5) < 0.055), 'Unstable gain before fade');

    // The overlap spans media time 1800–2400 ms. Average five frames per observation.
    const levels = [80, 97, 105, 113, 130].map(i => {
        const window = mix.slice(i - 2, i + 3);
        return { ms: i * 20, low: mean(window.map(x => x.low)), high: mean(window.map(x => x.high)) };
    });
    console.log('Fade (ms: 500 Hz / 1500 Hz):', levels.map(x =>
        `${x.ms}: ${Math.round(x.low)} / ${Math.round(x.high)}`).join(', '));
    assert.ok(levels[0].low > 2000 && levels[0].high < 100, 'Wrong starting tone');
    assert.ok(levels[2].low > 1600 && levels[2].high > 1600, 'No overlap at fade midpoint');
    assert.ok(half[105].low > 1000 && half[105].high < 100, 'Fade leaked into second player');
    assert.ok(levels[4].low < 100 && levels[4].high > 2000, 'Wrong ending tone');
    assert.ok(levels.slice(1).every((x, i) => x.low < levels[i].low && x.high > levels[i].high), 'Uneven fade');
}

// Feed the same non-seekable input to both paths. The expected slice is taken
// from FFmpeg's filtered 48 kHz stereo output, including any resampling delay.
function checkPipeSeek(wrapper) {
    for (const sampleRate of [44_100, 48_000]) {
        const input = execFileSync('ffmpeg', [
            '-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
            `sine=frequency=523.25:sample_rate=${sampleRate}:duration=3`,
            '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1',
        ]);
        for (const segments of [[], [{ start: 1.8, end: 2.3 }]]) {
            const decode = seconds => execFileSync('ffmpeg', wrapper.buildYtdlpFfmpegArgs(seconds, segments), {
                input, stdio: ['pipe', 'pipe', 'pipe'],
            });
            const full = decode(0);
            const tail = decode(1.001);
            assert.ok(tail.length > 0);
            assert.ok(tail.equals(full.subarray(48_048 * 4)), `Misaligned pipe at ${sampleRate} Hz`);
        }
    }
}

async function check() {
    const { DATA_DIR, CACHE_DIR } = process.env;
    const source = join(DATA_DIR, 'source.wav');
    const audio = join(CACHE_DIR, 'audio');
    const next = join(audio, `media-${Buffer.from('local:next').toString('base64url')}.ogg`);
    mkdirSync(audio, { recursive: true });
    tone(source, 500, 2.4, 'pcm_s16le');
    tone(next, 1500, 1.2, 'flac'); // Ogg with FFmpeg's built-in lossless encoder
    const jobs = guardPlayback([source, next]);
    const { audioWrapper: wrapper } = await import('../src/audio/AudioWrapper.ts');
    const { mediaCacheManager: cache } = await import('../src/audio/MediaCacheManager.ts');
    const voice = await import('@discordjs/voice');
    await Promise.all([wrapper.dependenciesReady, cache.ready]);
    assert.ok(wrapper.ffmpegAvailable && !wrapper.ytdlpAvailable, 'Unexpected media binaries');
    checkPipeSeek(wrapper);
    const track = (id, duration) => ({ id, provider: 'local', sourceId: id, title: id, url: '', duration });
    const readers = [];
    let accepted = 0;
    try {
        for (const [id, volume, fade, expected] of [['mix', 100, 0.6, 150], ['half', 50, 0, 120]]) {
            wrapper.crossfadeSecondsByGuild.set(id, fade);
            const resource = await wrapper.createResourceWithDirectUrl(id, track('source', 2.4), source, 0, [], volume);
            assert.equal(resource?.metadata.sourceMode, 'direct-ffmpeg');
            const player = voice.createAudioPlayer({ behaviors: { noSubscriber: voice.NoSubscriberBehavior.Play } });
            readers.push({ id, player, resource, expected, stats: capture(resource) });
            resource.volume.setVolume(volume / 100); // Like QueueManager, after the first packets are buffered.
            if (fade) {
                assert.ok(await wrapper.crossfadeInto(id, resource, track('next', 1.2), false, fade, () => {
                    accepted++;
                    return true;
                }), 'Failed to attach cached tone');
            }
        }
        const idle = readers.map(({ player }) => once(player, voice.AudioPlayerStatus.Idle));
        for (const { player, resource } of readers) player.play(resource);
        await Promise.all(idle);
        const [mix, half] = await Promise.all(readers.map(decode));
        checkLevels(mix, half);
        assert.equal(accepted, 1);
        assert.equal(readers[0].resource.metadata.trackId, 'next');
    } finally {
        for (const { player, resource } of readers) {
            player.stop(true);
            wrapper.teardownResource(resource);
        }
    }
    await Promise.all(readers.map(({ resource }) => resource.metadata.fullyClosed));
    await cache.manifestWrite;
    assert.deepEqual(await Promise.all(jobs), [0, 0, 0, 0], 'FFmpeg version, two sources and next deck');
    for (const { player, resource } of readers) {
        assert.equal(player.state.status, voice.AudioPlayerStatus.Idle);
        assert.equal(resource.metadata.outputBytes, 120 * frameSize * 4);
        for (const stream of [resource.playStream, resource.volume, resource.encoder, resource.metadata.mixer]) {
            if (stream) assert.ok(stream.destroyed, 'Audio stream still open');
        }
    }
    const runs = () => readdirSync(CACHE_DIR, { recursive: true }).filter(name => /(^|\/)run-/.test(name));
    for (let i = 0; i < 100 && runs().length; i++) await delay(25); // Async rm after FFmpeg closes
    assert.deepEqual(runs(), []);
    assert.equal(cache.activeLeases.size, 0);
    assert.equal(wrapper.activeRunDirectories.size, 0);
    assert.equal(voice.getVoiceConnections().size, 0);
    assert.ok(!process.exitCode, 'Unexpected network or subprocess access');
    console.log('PASS: volume, crossfade, Opus frames and cleanup');
}

if (process.send && process.argv[2] === '--worker') await check();
else await launch();
