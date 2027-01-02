import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

const MiB = 1024 * 1024;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-27T18:00:00.123Z');
const root = await mkdtemp(join(tmpdir(), 'lolbot-incidents-'));
after(() => rm(root, { recursive: true, force: true }));
process.env.DATA_DIR = root;
const directory = join(root, 'incidents');
await mkdir(directory);
await writeFile(join(directory, `${Date.now() - WEEK}-0.jsonl`), 'expired');
const { IncidentJournal, incidentJournal } = await import('../src/services/IncidentJournal.js');

function mockPersist(t: TestContext, journal: InstanceType<typeof IncidentJournal>) {
    return t.mock.method(journal as unknown as { persist: typeof journal['persist'] }, 'persist');
}

async function events(dir: string) {
    const files = (await readdir(dir)).sort();
    const data = await Promise.all(files.map(name => readFile(join(dir, name), 'utf8')));
    return data.join('').trimEnd().split('\n').map(line => JSON.parse(line));
}

test('startup purges stale data and preserves correlated outcomes under DATA_DIR across restarts', async t => {
    await incidentJournal.flush();
    assert.deepEqual(await readdir(directory), []);
    t.mock.method(Date, 'now', () => NOW);
    process.env.BOT_BUILD_SHA = 'ABCDEF12'.repeat(5);
    t.after(() => { delete process.env.BOT_BUILD_SHA; });
    const operationId = randomUUID();
    incidentJournal.record(operationId, 'source', 'retry', 'resource_failed');
    await incidentJournal.flush();
    const restarted = new IncidentJournal(directory);
    restarted.record(operationId, 'source', 'recovered', 'resource_failed');
    await restarted.flush();
    const common = { timestamp: '2026-12-27T18:00:00.123Z', buildSha: 'abcdef12'.repeat(5),
        operationId, stage: 'source', reason: 'resource_failed' };
    assert.deepEqual(await events(directory), [{ ...common, outcome: 'retry' }, { ...common, outcome: 'recovered' }]);
});

test('only a v4 UUID, closed categories and a validated commit can enter JSONL', async t => {
    const dir = join(root, 'privacy');
    const journal = new IncidentJournal(dir);
    const record = journal.record.bind(journal) as (...args: unknown[]) => void;
    const id = randomUUID();
    const raw = 'private title\nhttps://example.invalid/?token=test';
    process.env.BOT_BUILD_SHA = raw;
    t.after(() => { delete process.env.BOT_BUILD_SHA; });
    for (const value of ['123456789012345678', id + '\n' + raw, raw, new Error(raw),
        { toString: () => id, toJSON: () => raw }]) {
        record(value, 'voice', 'failed', 'voice_join_failed');
        record(id, value, 'failed', 'voice_join_failed');
        record(id, 'voice', value, 'voice_join_failed');
        record(id, 'voice', 'failed', value);
    }
    record(id, 'voice', 'failed', 'voice_join_failed', { query: raw });
    await journal.flush();
    assert.equal(journal.droppedCount, 0);
    const saved = await events(dir);
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], { timestamp: saved[0].timestamp, buildSha: 'local', operationId: id,
        stage: 'voice', outcome: 'failed', reason: 'voice_join_failed' });
});

test('hourly rotation lets an idle segment expire after seven days without removing later events', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
    const dir = join(root, 'idle');
    const journal = new IncidentJournal(dir);
    journal.record(randomUUID(), 'playback', 'failed', 'start_timeout');
    await journal.flush();
    const hour = 60 * 60 * 1000;
    t.mock.timers.tick(hour);
    const id = randomUUID();
    journal.record(id, 'playback', 'failed', 'start_timeout');
    await journal.flush();
    const flush = t.mock.method(journal, 'flush');
    t.mock.timers.tick(WEEK - hour - 1);
    assert.equal((await readdir(dir)).length, 2);
    t.mock.timers.tick(1);
    assert.equal(flush.mock.callCount(), 1);
    await flush.mock.calls[0].result;
    assert.deepEqual((await events(dir)).map(e => e.operationId), [id]);
    t.mock.timers.tick(hour);
    await flush.mock.calls[1].result;
    assert.deepEqual(await readdir(dir), []);
});

test('rotation checks actual file sizes and frees space before crossing 20 MiB after restart', async t => {
    t.mock.method(Date, 'now', () => NOW);
    const dir = join(root, 'rotation');
    const journal = new IncidentJournal(dir);
    journal.record(randomUUID(), 'playback', 'retry', 'stream_ended_early');
    await journal.flush();
    const first = join(dir, (await readdir(dir))[0]);
    await truncate(first, MiB - 1);
    journal.record(randomUUID(), 'playback', 'failed', 'player_unavailable');
    await journal.flush();
    assert.equal((await stat(first)).size, MiB - 1);
    const rotated = (await readdir(dir)).sort();
    assert.equal(rotated.length, 2);
    await truncate(first, MiB);
    await truncate(join(dir, rotated[1]), MiB);

    for (let i = 1; i <= 20; i++) {
        const path = join(dir, `${NOW - i}-0.jsonl`);
        await writeFile(path, '');
        await truncate(path, MiB);
    }
    await writeFile(join(dir, 'unrelated.jsonl'), 'keep');
    const restarted = new IncidentJournal(dir);
    await restarted.flush();
    const files = await readdir(dir);
    assert.ok(!files.includes(`${NOW - 20}-0.jsonl`) && !files.includes(`${NOW - 19}-0.jsonl`));
    assert.ok(files.includes(`${NOW - 18}-0.jsonl`));
    assert.equal(await readFile(join(dir, 'unrelated.jsonl'), 'utf8'), 'keep');
    const journalSize = async () => {
        const segments = (await readdir(dir)).filter(name => /^\d/.test(name));
        const sizes = await Promise.all(segments.map(async name => (await stat(join(dir, name))).size));
        return sizes.reduce((a, b) => a + b, 0);
    };
    assert.equal(await journalSize(), 20 * MiB);
    restarted.record(randomUUID(), 'source', 'failed', 'resource_failed');
    await restarted.flush();
    assert.ok(!(await readdir(dir)).includes(`${NOW - 18}-0.jsonl`));
    const bytes = await journalSize();
    assert.ok(bytes > 19 * MiB && bytes <= 20 * MiB);
});

test('a synchronous burst is bounded and concurrent flushes wait for the same writer', async () => {
    const dir = join(root, 'burst');
    const journal = new IncidentJournal(dir);
    const id = randomUUID();
    for (let i = 0; i < 10_000; i++) journal.record(id, 'search', 'failed', 'no_result');
    journal.record('invalid', 'search', 'failed', 'no_result');
    assert.equal(journal.droppedCount, 10_000 - 256);
    const writing = journal.flush();
    await Promise.resolve();
    journal.record(id, 'reconnect', 'cancelled', 'disconnected');
    assert.equal(journal.flush(), writing);
    await writing;
    const saved = await events(dir);
    assert.equal(saved.length, 257);
    assert.equal(saved.at(-1).outcome, 'cancelled');
    assert.equal(journal.droppedCount, 10_000 - 256);
});

test('a failed stat drains the current group before a concurrent flush can rescan', async t => {
    t.mock.method(Date, 'now', () => NOW);
    const dir = join(root, 'stat-failure');
    await mkdir(dir);
    const expired = `${NOW - WEEK}-0.jsonl`;
    const seeded = [expired, ...[1, 2, 3].map(offset => `${NOW - offset}-0.jsonl`)].sort();
    for (const name of seeded) await writeFile(join(dir, name), '');

    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const actualStat = stat;
    let calls = 0;
    const mocked = t.mock.method(fs, 'stat', async (path: Parameters<typeof stat>[0]) => {
        if (typeof path === 'string' && path.startsWith(dir + sep)) {
            calls++;
            if (calls === 1) {
                started.resolve();
                throw Object.assign(new Error('metadata unavailable'), { code: 'EIO' });
            }
            if (calls === 2) await release.promise;
        }
        return actualStat(path);
    });
    syncBuiltinESMExports();
    t.after(() => {
        mocked.mock.restore();
        syncBuiltinESMExports();
    });

    const journal = new IncidentJournal(dir);
    journal.record(randomUUID(), 'search', 'failed', 'no_result');
    const writing = journal.flush();
    const id = randomUUID();
    try {
        await started.promise;
        await setImmediate();
        assert.equal(calls, 2);
        assert.equal(journal.droppedCount, 0);
        journal.record(id, 'reconnect', 'recovered', 'disconnected');
        assert.equal(journal.flush(), writing);
        assert.deepEqual((await readdir(dir)).sort(), seeded);
        assert.equal(calls, 2);
    } finally {
        release.resolve();
        await writing;
    }

    assert.equal(calls, 2 + seeded.length);
    assert.equal(journal.droppedCount, 1);
    assert.ok(!(await readdir(dir)).includes(expired));
    assert.deepEqual((await events(dir)).map(e => e.operationId), [id]);
});

test('shutdown flush saves arrivals during a failed write and counts only the failed batch', async t => {
    const dir = join(root, 'during-failure');
    const journal = new IncidentJournal(dir);
    const started = Promise.withResolvers<void>();
    const first = Promise.withResolvers<never>();
    const persist = mockPersist(t, journal);
    persist.mock.mockImplementationOnce(() => {
        started.resolve();
        return first.promise;
    });

    journal.record(randomUUID(), 'source', 'retry', 'resource_failed');
    journal.record(randomUUID(), 'voice', 'failed', 'unexpected');
    const shutdown = journal.flush();
    await started.promise;
    const id = randomUUID();
    journal.record(id, 'reconnect', 'recovered', 'disconnected');
    assert.equal(journal.flush(), shutdown);
    first.reject(new Error('disk full'));
    await shutdown;

    assert.equal(persist.mock.callCount(), 2);
    assert.deepEqual((await events(dir)).map(e => e.operationId), [id]);
    assert.equal(journal.droppedCount, 2);
});

test('a later segment failure does not count events already saved by the same flush', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
    const dir = join(root, 'partial');
    const journal = new IncidentJournal(dir);
    const persist = mockPersist(t, journal);
    persist.mock.mockImplementationOnce(async () => { throw new Error('disk full'); }, 1);
    const id = randomUUID();
    journal.record(id, 'source', 'retry', 'resource_failed');
    const writing = journal.flush();
    await Promise.resolve();
    t.mock.timers.tick(60 * 60 * 1000);
    journal.record(randomUUID(), 'voice', 'failed', 'unexpected');
    journal.record(randomUUID(), 'voice', 'failed', 'unexpected');
    await writing;
    assert.deepEqual((await events(dir)).map(e => e.operationId), [id]);
    assert.equal(journal.droppedCount, 2);
});

test('persistent I/O failures never replay a batch or loop on idle maintenance', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
    const journal = new IncidentJournal(join(root, 'offline'));
    const persist = mockPersist(t, journal);
    persist.mock.mockImplementation(async () => { throw new Error('disk full'); });
    const id = randomUUID();
    for (let i = 0; i < 260; i++) journal.record(id, 'search', 'failed', 'no_result');
    await Promise.resolve();
    journal.record(id, 'voice', 'failed', 'unexpected');
    await journal.flush();
    assert.deepEqual(persist.mock.calls.map(call => call.arguments[0].length), [256, 1]);
    assert.equal(journal.droppedCount, 261);

    const flush = t.mock.method(journal, 'flush');
    for (let i = 0; i < 3; i++) {
        t.mock.timers.tick(WEEK);
        await flush.mock.calls.at(-1)?.result;
    }
    assert.deepEqual(persist.mock.calls.map(call => call.arguments[0].length), [256, 1, 0]);
    assert.equal(journal.droppedCount, 261);
});

test('a transient idle cleanup failure still expires old data without counting a loss', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
    const dir = join(root, 'cleanup');
    const journal = new IncidentJournal(dir);
    journal.record(randomUUID(), 'source', 'retry', 'resource_failed');
    await journal.flush();
    const flush = t.mock.method(journal, 'flush');
    mockPersist(t, journal).mock.mockImplementationOnce(async () => { throw new Error('offline'); });
    t.mock.timers.tick(WEEK);
    await flush.mock.calls[0].result;
    assert.equal((await readdir(dir)).length, 1);
    t.mock.timers.tick(60_000);
    await flush.mock.calls[1].result;
    assert.deepEqual(await readdir(dir), []);
    assert.equal(journal.droppedCount, 0);
});

test('unavailable storage drops the failed batch without blocking subsequent writes', async () => {
    const dir = join(root, 'unavailable');
    await writeFile(dir, 'blocked');
    const journal = new IncidentJournal(dir);
    journal.record(randomUUID(), 'voice', 'failed', 'unexpected');
    await journal.flush();
    assert.equal(await readFile(dir, 'utf8'), 'blocked');
    assert.equal(journal.droppedCount, 1);
    await rm(dir);
    const id = randomUUID();
    journal.record(id, 'reconnect', 'recovered', 'disconnected');
    await journal.flush();
    assert.deepEqual((await events(dir)).map(e => e.operationId), [id]);
    assert.equal(journal.droppedCount, 1);
});
