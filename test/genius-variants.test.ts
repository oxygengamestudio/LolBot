import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test, type TestContext } from 'node:test';
import { geniusService } from '../src/services/GeniusService.js';

const title = 'Lot boréal';
const artist = 'Atelier cobalt';
const queries = [
    'Lot boréal - Atelier cobalt (official video)',
    'Lot boréal - Atelier cobalt',
    'lot boréal atelier cobalt',
];
const inventory = (rows = 12, lot = 0) => Array.from({ length: rows }, (_, index) =>
    'Lot ' + lot + ', bac ' + (index + 1) + ' : volume relevé et viscosité contrôlée.');
const asPage = (rows: string[]) =>
    '<div data-lyrics-container="true">' + rows.join('<br/>') + '</div>';
const shortPage = asPage(['Fiche de contrôle incomplète.']);

function hit(id: number, options: { title?: string; artist?: string; state?: string; url?: string } = {}) {
    const name = options.title ?? title;
    const operator = options.artist ?? artist;
    return {
        result: {
            id,
            title: name,
            full_title: name + ' ' + operator,
            primary_artist: { name: operator },
            url: options.url ?? 'https://genius.com/specimen-' + id + '-lyrics',
            lyrics_state: options.state ?? 'complete',
        },
    };
}

type Hit = ReturnType<typeof hit>;

function mockProvider(t: TestContext, search: (variant: string) => Hit[], read: (url: string) => Promise<string>) {
    const service = geniusService as unknown as {
        getAccessToken(): Promise<string | null>;
        fetchJsonPublic(url: string): Promise<{ response: { sections: { type: string; hits: Hit[] }[] } }>;
        fetchText(url: string): Promise<string>;
    };
    t.mock.method(service, 'getAccessToken', async () => null);
    t.mock.method(service, 'fetchJsonPublic', async (url: string) => {
        const variant = new URL(url).searchParams.get('q');
        assert.ok(variant);
        return { response: { sections: [{ type: 'top_hit', hits: search(variant) }] } };
    });
    return t.mock.method(service, 'fetchText', read);
}

test('repeated rejected pages are read once per lookup and refreshed on the next lookup', async (t) => {
    const first = hit(201);
    const second = hit(202);
    const accepted = hit(203);
    const rows = inventory();
    const page = mockProvider(t, (variant) => {
        if (variant === queries[0] || variant === queries[1]) return [first, second];
        if (variant === queries[2]) return [first, second, accepted];
        return [];
    }, async (url) => url === accepted.result.url ? asPage(rows) : shortPage);

    const result = await geniusService.getLyrics(queries[0]);
    assert.equal(result?.url, accepted.result.url);
    assert.equal(result?.lyrics, rows.join('\n'));
    assert.deepEqual(page.mock.calls.map(({ arguments: [url] }) => url),
        [first.result.url, second.result.url, accepted.result.url]);

    const updated = inventory(12, 1);
    page.mock.mockImplementation(async () => asPage(updated));
    const refreshed = await geniusService.getLyrics(queries[0]);
    assert.equal(refreshed?.url, first.result.url);
    assert.equal(refreshed?.lyrics, updated.join('\n'));
    assert.equal(page.mock.callCount(), 4);
});

for (const includeLaterOriginal of [false, true]) {
    const outcome = includeLaterOriginal ? 'a later original' : 'the translation fallback';
    test('reused page text is rechecked with the mode and metadata of ' + outcome, async (t) => {
        // The long fixture also meets the search ranker's translation threshold.
        const longTitle = 'lot boréal inventaire bacs opérateur contrôle mesure dilution atelier cobalt relevé volume';
        const firstQuery = longTitle + ' (official video)';
        const partial = hit(301, { title: longTitle, state: 'partial' });
        const url = partial.result.url;
        const translation = hit(302, { title: longTitle + ' traduction', artist: 'Atelier azur', url });
        const original = hit(303, { title: longTitle + ' révisé', artist: 'Atelier cuivre', url });
        const rows = inventory(includeLaterOriginal ? 12 : 9);
        const page = mockProvider(t, (variant) => {
            if (variant === firstQuery) return [partial, translation];
            if (includeLaterOriginal && variant === longTitle) return [original];
            return [];
        }, async () => asPage(rows));

        const expected = (includeLaterOriginal ? original : translation).result;
        assert.deepEqual(await geniusService.getLyrics(firstQuery), {
            title: expected.title,
            fullTitle: expected.full_title,
            artist: expected.primary_artist.name,
            url,
            lyrics: rows.join('\n'),
        });
        assert.equal(page.mock.callCount(), 1);
    });
}

test('a failed download and an empty extraction both permit another attempt at the same URL', async (t) => {
    const candidate = hit(401);
    const rows = inventory();
    const page = mockProvider(t, (variant) => queries.includes(variant) ? [candidate] : [], async () => asPage(rows));
    page.mock.mockImplementationOnce(async () => { throw new Error('Synthetic connection reset'); }, 0);
    page.mock.mockImplementationOnce(async () => '<html>Inventaire indisponible</html>', 1);

    assert.equal((await geniusService.getLyrics(queries[0]))?.lyrics, rows.join('\n'));
    assert.deepEqual(page.mock.calls.map(({ arguments: [url] }) => url), Array(3).fill(candidate.result.url));
});

test('a later variant can recover a page that returned insufficient text on the first read', async (t) => {
    const first = hit(411);
    const later = hit(412, { url: first.result.url, artist: 'Atelier cobalt révisé' });
    const rows = inventory();
    const page = mockProvider(t, (variant) => {
        if (variant === queries[0]) return [first];
        if (variant === queries[1]) return [later];
        return [];
    }, async () => asPage(rows));
    page.mock.mockImplementationOnce(async () => shortPage);

    const result = await geniusService.getLyrics(queries[0]);
    assert.equal(result?.lyrics, rows.join('\n'));
    assert.equal(result?.artist, later.result.primary_artist.name);
    assert.deepEqual(page.mock.calls.map(({ arguments: [url] }) => url), Array(2).fill(first.result.url));
});

for (const updated of [false, true]) {
    const outcome = updated ? 'can return an updated page' : 'stops after the page is still too short';
    test('rereading the first skipped URL in the new candidate order ' + outcome, async (t) => {
        const first = hit(421);
        const second = hit(422);
        const rows = inventory();
        const page = mockProvider(t, (variant) => {
            if (variant === queries[0]) return [first, second];
            if (variant === queries[1] || variant === queries[2]) return [second, first];
            return [];
        }, async () => shortPage);
        if (updated) page.mock.mockImplementationOnce(async () => asPage(rows), 2);

        assert.equal((await geniusService.getLyrics(queries[0]))?.lyrics ?? null, updated ? rows.join('\n') : null);
        assert.deepEqual(page.mock.calls.map(({ arguments: [url] }) => url), [
            first.result.url, second.result.url, second.result.url,
        ]);
    });
}

for (const useTranslation of [false, true]) {
    const name = useTranslation ? 'a skipped translation can be reread on its own' : 'no matches cause no page reads';
    test(name, async (t) => {
        const longTitle = 'lot boréal inventaire bacs opérateur contrôle mesure dilution atelier cobalt relevé volume';
        const query = longTitle + ' (official video)';
        const candidate = hit(431, { title: longTitle + ' traduction' });
        const rows = inventory(9);
        const page = mockProvider(t, (variant) =>
            useTranslation && (variant === query || variant === longTitle) ? [candidate] : [], async () => asPage(rows));
        if (useTranslation) page.mock.mockImplementationOnce(async () => shortPage);

        assert.equal((await geniusService.getLyrics(query))?.lyrics ?? null, useTranslation ? rows.join('\n') : null);
        assert.equal(page.mock.callCount(), useTranslation ? 2 : 0);
    });
}

for (const retryFails of [false, true]) {
    const name = retryFails
        ? 'the translation fallback survives a connection error on the final reread'
        : 'a reread original takes priority over an available translation';
    test(name, async (t) => {
        const longTitle = 'lot boréal inventaire bacs opérateur contrôle mesure dilution atelier cobalt relevé volume';
        const query = longTitle + ' (official video)';
        const original = hit(441, { title: longTitle });
        const translation = hit(442, { title: longTitle + ' traduction' });
        const rows = inventory();
        const page = mockProvider(t, (variant) => {
            if (variant === query) return [original, translation];
            if (variant === longTitle) return [original];
            return [];
        }, async () => asPage(rows));
        page.mock.mockImplementationOnce(async () => shortPage);
        if (retryFails) {
            page.mock.mockImplementationOnce(async () => { throw new Error('Synthetic connection reset'); }, 2);
        }

        const result = await geniusService.getLyrics(query);
        assert.equal(result?.url, (retryFails ? translation : original).result.url);
        assert.equal(result?.lyrics, rows.join('\n'));
        assert.deepEqual(page.mock.calls.map(({ arguments: [url] }) => url), [
            original.result.url, translation.result.url, original.result.url,
        ]);
    });
}

test('a final reread can reuse its new text for a translation at the same URL', async (t) => {
    const longTitle = 'lot boréal inventaire bacs opérateur contrôle mesure dilution atelier cobalt relevé volume';
    const query = longTitle + ' (official video)';
    const original = hit(451, { title: longTitle });
    const translation = hit(452, { title: longTitle + ' traduction', url: original.result.url });
    const rows = inventory(9);
    const page = mockProvider(t, (variant) => variant === query || variant === longTitle ? [original, translation] : [],
        async () => asPage(rows));
    page.mock.mockImplementationOnce(async () => shortPage);

    const result = await geniusService.getLyrics(query);
    assert.equal(result?.title, translation.result.title);
    assert.equal(result?.lyrics, rows.join('\n'));
    assert.equal(page.mock.callCount(), 2);
});

test('a later download after eviction clears the pending reread for that URL', async (t) => {
    const candidates = Array.from({ length: 9 }, (_, index) => hit(501 + index));
    const page = mockProvider(t, (variant) => {
        if (variant === queries[0]) return candidates.slice(0, 5);
        if (variant === queries[1]) return [candidates[0], ...candidates.slice(5)];
        if (variant === queries[2]) return [candidates[0], candidates[8]];
        return [];
    }, async () => shortPage);

    assert.equal(await geniusService.getLyrics(queries[0]), null);
    const urls = candidates.map(({ result }) => result.url);
    assert.deepEqual(page.mock.calls.map(({ arguments: [url] }) => url), [...urls, urls[0], urls[8]]);
});

test('oversized page text and URL keys are still tried without retaining them', async (t) => {
    const longText = hit(601);
    const longUrl = hit(602, { url: 'https://genius.com/' + 'a'.repeat(2048) + '-lyrics' });
    const page = mockProvider(t, (variant) => {
        if (variant === queries[0] || variant === queries[1]) return [longText, longUrl];
        return [];
    }, async (url) => url === longText.result.url ? asPage(['Inventaire '.repeat(1600)]) : shortPage);

    assert.equal(await geniusService.getLyrics(queries[0]), null);
    assert.deepEqual(page.mock.calls.map(({ arguments: [url] }) => url),
        [longText.result.url, longUrl.result.url, longText.result.url, longUrl.result.url]);
});

test('concurrent variant lookups keep separate page contents for the same URL', async (t) => {
    const partial = hit(701, { state: 'partial' });
    const complete = hit(702, { url: partial.result.url });
    const context = new AsyncLocalStorage<number>();
    const release = Promise.withResolvers<void>();
    const page = mockProvider(t, (variant) => {
        if (variant.startsWith(queries[1] + ' (')) return [partial];
        if (variant === queries[1]) return [complete];
        return [];
    }, async () => {
        const lot = context.getStore();
        assert.notEqual(lot, undefined);
        await release.promise;
        return asPage(inventory(12, lot));
    });

    const lots = Array.from({ length: 16 }, (_, index) => index);
    const pending = lots.map(lot => context.run(lot,
        () => geniusService.getLyrics(queries[1] + ' (contrôle ' + lot + ')')));
    release.resolve();
    const results = await Promise.all(pending);

    assert.deepEqual(results.map(result => result?.lyrics), lots.map(lot => inventory(12, lot).join('\n')));
    assert.equal(page.mock.callCount(), lots.length);
});
