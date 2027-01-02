import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const testDir = fileURLToPath(new URL('../test/', import.meta.url));
const tests = readdirSync(testDir).filter(name => name.endsWith('.test.ts')).sort();
if (!tests.length) throw new Error('No regression tests found');
const isolatedDir = mkdtempSync(join(tmpdir(), 'lolbot-tests-'));
// Each worker loads Discord and may start media subprocesses. Limit the burst
// on developer machines and CI hosts with many logical cores.
const workers = Math.min(4, availableParallelism());
// A leading ** skips hidden checkout ancestors and can report 100% of zero files.
// Anchor the glob to this project, including when tests run from the temporary directory.
const sourceDir = fileURLToPath(new URL('../src/', import.meta.url)).replaceAll('\\', '/');
const coverage = process.argv.includes('--coverage')
    ? ['--experimental-test-coverage', `--test-coverage-include=${sourceDir}**/*.ts`] : [];

// Run outside the checkout so dotenv cannot read real bot credentials.
const env = {};
for (const name of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
    if (process.env[name]) env[name] = process.env[name];
}
Object.assign(env, {
    NODE_ENV: 'test', DISCORD_TOKEN: 'offline-test', DISCORD_CLIENT_ID: '123456789012345678',
    DATA_DIR: isolatedDir, LOG_LEVEL: 'NONE', YTDLP_AUTO_DOWNLOAD: 'false', DOTENV_CONFIG_QUIET: 'true',
    TMPDIR: isolatedDir, TMP: isolatedDir, TEMP: isolatedDir,
});
try {
    const result = spawnSync(process.execPath, [
        '--import', import.meta.resolve('tsx'), ...coverage, '--test',
        `--test-concurrency=${workers}`, ...tests.map(name => join(testDir, name)),
    ], { cwd: isolatedDir, env, stdio: 'inherit', timeout: 120_000 });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
} finally {
    rmSync(isolatedDir, { recursive: true, force: true });
}
