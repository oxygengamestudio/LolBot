import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { geniusService } from '../src/services/GeniusService.js';

const query = 'inventaire boréal';
const artist = 'Atelier cobalt';
const pageUrl = 'https://genius.com/specimen-inventaire-lyrics';
const rows = Array.from({ length: 12 }, (_, index) =>
    `Bac ${index + 1} : volume relevé et viscosité contrôlée.`);
const asPage = (lines: string[]) =>
    `<div data-lyrics-container="true">${lines.join('<br/>')}</div>`;
const hit = {
    result: {
        id: 101, title: query, full_title: `${query} ${artist}`, url: pageUrl,
        primary_artist: { name: artist }, lyrics_state: 'complete',
    },
};
const found = { response: { sections: [{ type: 'top_hit', hits: [hit] }] } };
const missing = { response: { sections: [] } };

function mockPublicProvider(t: TestContext) {
    const service = geniusService as unknown as {
        getAccessToken(): Promise<string | null>;
        fetchJsonPublic(url: string): Promise<typeof found>;
        fetchText(url: string): Promise<string>;
    };
    t.mock.method(service, 'getAccessToken', async () => null);
    const search = t.mock.method(service, 'fetchJsonPublic', async (_url: string) => found);
    const page = t.mock.method(service, 'fetchText', async () => asPage(rows));
    return { search, page };
}

test('identical queries share the search and page while in flight and receive independent results', async (t) => {
    const { search, page } = mockPublicProvider(t);
    const pageStarted = Promise.withResolvers<void>();
    const firstPage = Promise.withResolvers<string>();
    page.mock.mockImplementationOnce(() => {
        pageStarted.resolve();
        return firstPage.promise;
    });

    const leader = geniusService.getLyrics(query);
    await pageStarted.promise;
    const followers = Array.from({ length: 7 }, () => geniusService.getLyrics(query));
    firstPage.resolve(asPage(rows));
    const results = await Promise.all([leader, ...followers]);

    assert.equal(search.mock.callCount(), 1);
    assert.equal(page.mock.callCount(), 1);
    assert.equal(new Set(results).size, results.length);
    for (const result of results) assert.equal(result?.lyrics, rows.join('\n'));

    const first = results[0];
    assert.ok(first);
    first.lyrics = 'Inventaire modifié localement';
    const second = results[1];
    assert.equal(second?.lyrics, rows.join('\n'));

    const newRows = [...rows, 'Volume vérifié à nouveau après la clôture du contrôle.'];
    page.mock.mockImplementationOnce(async () => asPage(newRows));
    assert.equal((await geniusService.getLyrics(query))?.lyrics, newRows.join('\n'));
    assert.equal(search.mock.callCount(), 2);
    assert.equal(page.mock.callCount(), 2);
});

test('case and whitespace variants never join the exact query in flight', async (t) => {
    const { search, page } = mockPublicProvider(t);
    const release = Promise.withResolvers<typeof found>();
    search.mock.mockImplementation(() => release.promise);
    const pending = [query, query.toUpperCase(), ` ${query} `, query].map(value =>
        geniusService.getLyrics(value));
    release.resolve(found);

    const results = await Promise.all(pending);
    for (const result of results) assert.equal(result?.lyrics, rows.join('\n'));
    assert.deepEqual(search.mock.calls.map(({ arguments: [url] }) => new URL(url).searchParams.get('q')),
        [query, query.toUpperCase(), query]);
    assert.equal(page.mock.callCount(), 3);
});

for (const outcome of ['missing', 'error'] as const) {
    test(`an in-flight ${outcome} is shared and the next identical query retries`, async (t) => {
        const { search, page } = mockPublicProvider(t);
        const release = Promise.withResolvers<typeof found>();
        search.mock.mockImplementationOnce(() => release.promise);
        const callers = Promise.allSettled(Array.from({ length: 8 }, () => geniusService.getLyrics(query)));
        const error = new Error('Synthetic connection reset');
        if (outcome === 'missing') release.resolve(missing);
        else release.reject(error);

        const expected = outcome === 'missing'
            ? { status: 'fulfilled', value: null }
            : { status: 'rejected', reason: error };
        assert.deepEqual(await callers, Array(8).fill(expected));
        assert.equal(search.mock.callCount(), 1);
        assert.equal(page.mock.callCount(), 0);

        assert.equal((await geniusService.getLyrics(query))?.lyrics, rows.join('\n'));
        assert.equal(search.mock.callCount(), 2);
        assert.equal(page.mock.callCount(), 1);
    });
}

test('at 64 distinct queries in flight only registered queries share, and completed slots are reusable', async (t) => {
    const { search } = mockPublicProvider(t);
    const release = Promise.withResolvers<typeof found>();
    search.mock.mockImplementation(() => release.promise);
    const queries = Array.from({ length: 64 }, (_, index) => `inventaire bac ${index}`);
    const registered = queries.map(value => geniusService.getLyrics(value));
    const existing = geniusService.getLyrics(queries[0]);
    const overflowQuery = 'inventaire bac 64';
    const overflow = [geniusService.getLyrics(overflowQuery), geniusService.getLyrics(overflowQuery)];
    release.resolve(missing);

    const results = await Promise.all([...registered, existing, ...overflow]);
    assert.deepEqual(results, Array(67).fill(null));
    assert.equal(search.mock.callCount(), 66);

    await Promise.all([geniusService.getLyrics(overflowQuery), geniusService.getLyrics(overflowQuery)]);
    assert.equal(search.mock.callCount(), 67);
});
