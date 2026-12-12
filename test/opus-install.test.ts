import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';

// Utiliser la résolution réelle de l'installateur, y compris si npm imbrique ses dépendances.
const fromOpus = createRequire(createRequire(import.meta.url).resolve('@discordjs/opus'));
const fromInstaller = createRequire(fromOpus.resolve('@discordjs/node-pre-gyp'));
const adapter = fromInstaller('tar');
const tar = createRequire(fromInstaller.resolve('tar'))('tar-engine');

test('Opus installe une archive compressée avec le flux attendu par node-pre-gyp', async t => {
    const root = await mkdtemp(join(tmpdir(), 'lolbot-opus-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, 'out');
    await mkdir(cwd);
    await mkdir(join(root, 'prebuild'));
    await writeFile(join(root, 'prebuild', 'fixture.txt'), 'opus');
    const input = tar.create({ cwd: root, gzip: true }, ['prebuild/fixture.txt']);
    const entries: string[] = [];
    await pipeline(Readable.fromWeb(input), adapter.extract({
        cwd, strip: 1, onentry: (entry: { path: string }) => entries.push(entry.path),
    }));
    assert.deepEqual(entries, ['prebuild/fixture.txt']);
    assert.equal(await readFile(join(cwd, 'fixture.txt'), 'utf8'), 'opus');
});

test('une extraction Opus en échec signale une erreur au flux appelant', async t => {
    const root = await mkdtemp(join(tmpdir(), 'lolbot-opus-error-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'fixture.txt'), 'opus');
    const input = tar.create({ cwd: root, gzip: true }, ['fixture.txt']);
    await assert.rejects(pipeline(Readable.fromWeb(input), adapter.extract({
        cwd: root, strip: 0, onentry() { throw new Error('test extraction interrompue'); },
    })), /test extraction interrompue/);
});
