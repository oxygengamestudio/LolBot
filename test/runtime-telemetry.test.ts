import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import perfHooks from 'node:perf_hooks';
import { test } from 'node:test';
import type { ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { botVersion } from '../src/utils/version.js';

// The query creates a fresh timer and measurement window in this process.
function isolatedMetrics(name: 'window' | 'minute'): Promise<typeof import('../src/services/RuntimeTelemetry.js')> {
    return import(`../src/services/RuntimeTelemetry.js?${name}`);
}

// Exercise the real INFO formatter in this test process only.
const logLevel = process.env.LOG_LEVEL;
process.env.LOG_LEVEL = 'INFO';
await import('../src/utils/Logger.js');
if (logLevel === undefined) delete process.env.LOG_LEVEL;
else process.env.LOG_LEVEL = logLevel;

test('one INFO line per four samples retains independent peaks and resets minute measurements', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const output: string[] = [];
    t.mock.method(console, 'log', (line: string) => output.push(line));
    let now = 0n;
    let cpu = 0;
    let rss = 0;
    let loopMs = 0;
    let active = 0;
    t.mock.method(process.hrtime, 'bigint', () => now);
    t.mock.method(process, 'cpuUsage', () => ({ user: cpu, system: 0 }));
    t.mock.method(process, 'memoryUsage', () => ({ rss: rss * 1024 ** 2 }));
    t.mock.method(perfHooks, 'monitorEventLoopDelay', () => ({
        enable() {},
        reset() {},
        get count() { return loopMs ? 10 : 0; },
        percentile(p: number) { assert.equal(p, 95); return loopMs * 1e6; },
    }));
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

    const { runtimeTelemetry: metrics } = await isolatedMetrics('minute');
    metrics.setActivePlaybackProbe(() => active);
    function interval(cpuPercent: number, rssMb: number, delay: number, playbacks: number) {
        now += 15_000_000_000n;
        cpu = cpuPercent * 150_000;
        rss = rssMb;
        loopMs = delay;
        active = playbacks;
        t.mock.timers.tick(15_000);
    }

    metrics.recordSearch(0);
    metrics.recordSourceRetry();
    metrics.recordPlaybackStart(345, 200, 300);
    metrics.recordCommandStart(456);
    metrics.recordCacheResult(false);
    metrics.recordCacheResult(true);
    interval(132, 70, 10, 4);
    assert.equal(metrics.getSnapshot().mediaKbps, 0);
    assert.equal(metrics.getSnapshot().activePlaybacks, 4);
    interval(23, 150, 25, 2);
    metrics.recordMediaBytes(240_000);
    interval(8, 80, 52, 1);
    assert.equal(output.length, 0);
    interval(3, 85, 11, 0);
    assert.equal(output.length, 1);
    assert.match(output[0], /INFO.*\[Telemetry\].*runtime_metrics /);
    assert.doesNotMatch(output[0], /[\r\n\u2028\u2029]/);
    const first = JSON.parse(output[0].split('runtime_metrics ')[1]);
    assert.equal(first.version, botVersion);
    assert.equal(first.intervals, 4);
    assert.equal(first.eventLoopSamples, 40);
    assert.equal(first.activePlaybacks, 0);
    assert.deepEqual(first.peaks, {
        cpuPercent: 132, rssMb: 150, mediaKbps: 128, eventLoopP95Ms: 52, activePlaybacks: 4,
    });
    assert.deepEqual(first.totals, {
        mediaBytes: 240_000, cacheHits: 1, cacheMisses: 1,
        sourceRetries: 1, playbackRetries: 0, reconnectAttempts: 0, droppedIncidents: 0,
    });
    assert.deepEqual(first.latency, {
        search: { samples: 1, p95Ms: 0 },
        resource: { samples: 1, p95Ms: 300 },
        join: { samples: 1, p95Ms: 200 },
        internalStart: { samples: 1, p95Ms: 345 },
        immediatePlay: { samples: 1, p95Ms: 456 },
    });

    metrics.recordPlaybackRetry();
    metrics.recordReconnectAttempt();
    metrics.setActivePlaybackProbe(() => { throw new Error('unavailable'); });
    for (let i = 0; i < 4; i++) interval(2, 60, 0, 0);
    assert.equal(output.length, 2);
    const next = JSON.parse(output[1].split('runtime_metrics ')[1]);
    assert.deepEqual(next.peaks, {
        cpuPercent: 2, rssMb: 60, mediaKbps: 0, eventLoopP95Ms: null, activePlaybacks: null,
    });
    assert.equal(next.totals.sourceRetries, 1);
    assert.equal(next.totals.playbackRetries, 1);
    assert.equal(next.totals.reconnectAttempts, 1);
    assert.deepEqual(Object.keys(next.latency).sort(), Object.keys(first.latency).sort());
    for (const stage of Object.values(next.latency)) assert.deepEqual(stage, { samples: 0, p95Ms: null });
    assert.equal(metrics.getSnapshot().startLatencyP95Ms, 345);

    metrics.recordPlaybackStart(1, null, null);
    for (let i = 1; i <= 201; i++) metrics.recordSearch(i);
    for (let i = 0; i < 4; i++) interval(2, 60, 10, 0);
    const third = JSON.parse(output[2].split('runtime_metrics ')[1]);
    assert.deepEqual(third.latency.internalStart, { samples: 1, p95Ms: 1 });
    assert.deepEqual(third.latency.search, { samples: 200, total: 201, p95Ms: 191 });
    assert.equal(metrics.getSnapshot().startSamples, 2);
});

test('each stage has its own bounded p95, omitting invalid and missing durations but keeping zero', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { runtimeTelemetry: metrics } = await isolatedMetrics('window');
    assert.equal(metrics.getSnapshot().activePlaybacks, null);
    metrics.setActivePlaybackProbe(() => -1);
    metrics.recordPlaybackStart(Number.NaN, null, -1);
    metrics.recordSearch(Infinity);
    metrics.recordCommandStart(-10);
    const empty = metrics.getSnapshot();
    assert.equal(empty.activePlaybacks, null);
    assert.equal(empty.startLatencyP95Ms, null);
    assert.equal(empty.commandStartSamples, 0);
    assert.equal(empty.searchLatencyP95Ms, null);

    for (let i = 1; i <= 201; i++) metrics.recordSearch(i);
    for (let i = 20; i > 0; i--) metrics.recordPlaybackStart(i, null, i === 1 ? 0 : null);
    const snapshot = metrics.getSnapshot();
    assert.equal(snapshot.searchSamples, 200);
    assert.equal(snapshot.searchLatencyP95Ms, 191);
    assert.equal(snapshot.startSamples, 20);
    assert.equal(snapshot.startLatencyP95Ms, 19);
    assert.equal(snapshot.joinSamples, 0);
    assert.equal(snapshot.joinLatencyP95Ms, null);
    assert.equal(snapshot.resolutionSamples, 1);
    assert.equal(snapshot.resolutionLatencyP95Ms, 0);
    assert.equal(snapshot.commandStartLatencyP95Ms, null);
});

test('/stats presents all five stages in French and English within Discord embed limits', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    t.mock.method(console, 'log', () => {});
    t.mock.method(childProcess, 'spawn', () => {
        const child = new EventEmitter();
        queueMicrotask(() => child.emit('close', 0));
        return child;
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const { execute } = await import('../src/commands/stats.js');
    const { guildSettingsManager } = await import('../src/services/GuildSettingsManager.js');
    t.mock.method(guildSettingsManager, 'getSettings', async () => ({ rolePermissionMode: 'allow_all' }));
    t.mock.method(guildSettingsManager, 'isLocaleConfigured', async () => false);
    const { runtimeTelemetry: metrics } = await import('../src/services/RuntimeTelemetry.js');
    metrics.setActivePlaybackProbe(() => 2);
    metrics.recordSearch(0);
    metrics.recordPlaybackStart(123, null, 98);
    metrics.recordCommandStart(234);

    for (const locale of ['fr', 'en']) {
        let embed: EmbedBuilder | undefined;
        await execute({
            inGuild: () => true, guildId: 'offline', locale,
            member: { user: { id: 'member' }, permissions: { has: () => true } },
            deferReply: async () => {},
            editReply: async (body: { embeds: EmbedBuilder[] }) => { embed = body.embeds[0]; },
        } as unknown as ChatInputCommandInteraction);
        assert.ok(embed);
        const fields = embed.toJSON().fields!;
        assert.ok(embed.length <= 6000 && fields.length <= 25);
        assert.ok(fields.every(f => f.value.length <= 1024 && f.name.length <= 256));
        const fr = locale === 'fr';
        const latency = fields.find(f => f.name.includes('p95'))!.value;
        assert.deepEqual(latency.split('\n'), [
            (fr ? 'Recherche' : 'Search') + ': 0 ms (n=1)',
            (fr ? 'Préparation de la ressource' : 'Resource preparation') + ': 98 ms (n=1)',
            fr ? 'Connexion vocale: aucune mesure (n=0)' : 'Voice connection: no samples (n=0)',
            (fr ? 'Démarrage interne' : 'Internal start') + ': 123 ms (n=1)',
            (fr ? '/play complet (lecture immédiate)' : 'End-to-end /play (immediate playback)') + ': 234 ms (n=1)',
        ]);
        assert.ok(fields.find(f => f.name === 'Runtime')!.value.includes(fr ? 'Lectures actives: 2' : 'Active playbacks: 2'));
    }
});
