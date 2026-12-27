import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const testDataDir = join(tmpdir(), `lolbot-processes-${process.pid}`);
process.env.NODE_ENV = 'test';
process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || 'test-token';
process.env.DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || '123456789012345678';
process.env.DATA_DIR = testDataDir;

let manager: any;
let config: typeof import('../src/config.js').config;

before(async () => {
    await mkdir(testDataDir, { recursive: true });
    const cacheModule = await import('../src/audio/MediaCacheManager.js');
    ({ config } = await import('../src/config.js'));
    manager = new cacheModule.MediaCacheManager();
    await manager.ready;
    manager.ytdlpPath = process.execPath;
});

after(async () => {
    await rm(testDataDir, { recursive: true, force: true });
});

async function processExists(pid: number): Promise<boolean> {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
}

test('media subprocesses never inherit the test runner coverage directory', async () => {
    const { getSafeChildEnv } = await import('../src/utils/mediaProcess.js');
    const previous = process.env.NODE_V8_COVERAGE;
    try {
        process.env.NODE_V8_COVERAGE = join(testDataDir, 'parent-coverage');
        const env = getSafeChildEnv();
        assert.equal(env.NODE_V8_COVERAGE, '');
        assert.equal(await manager.runYtdlpText(['-e',
            "console.log(process.env.NODE_V8_COVERAGE ? 'inherited' : 'isolated')"]), 'isolated');
    } finally {
        if (previous === undefined) delete process.env.NODE_V8_COVERAGE;
        else process.env.NODE_V8_COVERAGE = previous;
    }
});

test('a stuck yt-dlp receives SIGTERM and is force-killed after the grace period', async t => {
    const originalTimeout = config.audio.ytDlpTimeoutMs;
    config.audio.ytDlpTimeoutMs = 300;
    const pidPath = join(testDataDir, 'stuck-ytdlp.pid');
    const termPath = join(testDataDir, 'stuck-ytdlp.signal');
    const script = [
        "const fs = require('node:fs')",
        `process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(termPath)}, 'SIGTERM'))`,
        `fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid))`,
        'setInterval(() => {}, 1000)',
    ].join(';');

    // The real child must have installed its handler before we advance the parent's clock.
    const realTimeout = setTimeout;
    async function readMarker(path: string) {
        const deadline = Date.now() + 5_000;
        do {
            const value = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw error;
            });
            if (value) return value;
            await new Promise(resolve => realTimeout(resolve, 10));
        } while (Date.now() < deadline);
        assert.fail(`Child did not publish ${path}`);
    }

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const run = manager.runYtdlpText(['-e', script]);
    try {
        const childPid = Number(await readMarker(pidPath));
        t.mock.timers.tick(299);
        assert.equal(await processExists(childPid), true);
        t.mock.timers.tick(1);
        // Windows terminates immediately. POSIX executes the installed handler.
        if (process.platform !== 'win32') {
            assert.equal(await readMarker(termPath), 'SIGTERM');
            t.mock.timers.tick(1_999);
            assert.equal(await processExists(childPid), true);
            t.mock.timers.tick(1);
        }
        assert.equal(await run, null);
        assert.equal(await processExists(childPid), false);
    } finally {
        config.audio.ytDlpTimeoutMs = originalTimeout;
        t.mock.timers.tick(2_300);
        await run;
    }
});

test('yt-dlp output is bounded and an excessive producer is terminated', async () => {
    const originalTimeout = config.audio.ytDlpTimeoutMs;
    config.audio.ytDlpTimeoutMs = 5_000;
    const script = "process.stdout.write('x'.repeat(70 * 1024)); setInterval(() => {}, 1000)";
    const startedAt = Date.now();

    try {
        assert.equal(await manager.runYtdlpText(['-e', script]), null);
        assert.ok(Date.now() - startedAt < 2_000, 'la limite de sortie doit interrompre le processus rapidement');
    } finally {
        config.audio.ytDlpTimeoutMs = originalTimeout;
    }
});

test('the FFmpeg process wrapper also enforces its output ceiling', async () => {
    const originalTimeout = config.audio.cacheDownloadTimeoutMs;
    config.audio.cacheDownloadTimeoutMs = 5_000;
    const script = "process.stderr.write('x'.repeat(70 * 1024)); setInterval(() => {}, 1000)";

    try {
        const result = await manager.runProcess(process.execPath, ['-e', script]);
        assert.equal(result.success, false);
        assert.match(String(result.error), /volumineuse/i);
    } finally {
        config.audio.cacheDownloadTimeoutMs = originalTimeout;
    }
});

test('the FFmpeg cache writer refuses bytes beyond its reserved output budget', async () => {
    const outputPath = join(testDataDir, 'bounded-media.tmp');
    const maximum = 32 * 1024;
    const script = "process.stdout.write('x'.repeat(96 * 1024)); setInterval(() => {}, 1000)";

    const result = await manager.runProcessToFile(
        process.execPath,
        ['-e', script],
        outputPath,
        maximum
    );

    assert.equal(result.success, false);
    assert.match(String(result.error), /supérieure/i);
    const info = await stat(outputPath).catch(() => null);
    assert.ok(!info || info.size <= maximum, 'aucun octet au-delà du budget ne doit être écrit');
    await rm(outputPath, { force: true });
});
