import { monitorEventLoopDelay } from 'node:perf_hooks';
import { logger } from '../utils/Logger.js';
import { botVersion } from '../utils/version.js';
import { incidentJournal } from './IncidentJournal.js';

const log = logger.createModuleLogger('Telemetry');
const build = /^[a-f0-9]{7,40}$/i.test(process.env.BOT_BUILD_SHA ?? '') ? process.env.BOT_BUILD_SHA!.slice(0, 8) : 'local';
export const LATENCY_WINDOW_SIZE = 200;

interface IntervalSample {
    cpuPercent: number;
    rssMb: number;
    eventLoopP95Ms: number | null;
    eventLoopSamples: number;
    mediaKbps: number;
    activePlaybacks: number | null;
}

export interface RuntimeTelemetrySnapshot extends IntervalSample {
    version: string;
    build: string;
    mediaBytes: number;
    cacheHits: number;
    cacheMisses: number;
    sourceRetries: number;
    playbackRetries: number;
    reconnectAttempts: number;
    droppedIncidents: number;
    searchLatencyP95Ms: number | null;
    searchSamples: number;
    startLatencyP95Ms: number | null;
    startSamples: number;
    joinLatencyP95Ms: number | null;
    joinSamples: number;
    resolutionLatencyP95Ms: number | null;
    resolutionSamples: number;
    commandStartLatencyP95Ms: number | null;
    commandStartSamples: number;
}

function round(value: number): number {
    return Math.round(value * 10) / 10;
}

function percentile95(values: number[]): number | null {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return round(sorted[Math.ceil(sorted.length * 0.95) - 1]);
}

class LatencyWindow {
    private readonly values: number[] = [];
    private sinceLog = 0;

    record(ms: number | null): void {
        if (ms === null || !Number.isFinite(ms) || ms < 0) return;
        this.values.push(ms);
        if (this.values.length > LATENCY_WINDOW_SIZE) this.values.shift();
        this.sinceLog++;
    }

    get samples(): number { return this.values.length; }
    get p95Ms(): number | null { return percentile95(this.values); }

    // Only the new tail belongs to this minute. Keep the rolling window for /stats.
    takeMinute() {
        const total = this.sinceLog;
        this.sinceLog = 0;
        const values = this.values.slice(Math.max(0, this.values.length - total));
        return {
            samples: values.length,
            p95Ms: percentile95(values),
            ...(total > values.length ? { total } : {}),
        };
    }
}

function peak(values: (number | null)[]): number | null {
    const measured = values.filter((value): value is number => value !== null);
    return measured.length ? Math.max(...measured) : null;
}

class RuntimeTelemetry {
    private readonly eventLoop = monitorEventLoopDelay({ resolution: 20 });
    private readonly intervals: IntervalSample[] = [];
    private readonly search = new LatencyWindow();
    private readonly start = new LatencyWindow();
    private readonly join = new LatencyWindow();
    private readonly resource = new LatencyWindow();
    private readonly commandStart = new LatencyWindow();
    private activePlaybackProbe?: () => number;
    private mediaBytes = 0;
    private cacheHits = 0;
    private cacheMisses = 0;
    private sourceRetries = 0;
    private playbackRetries = 0;
    private reconnectAttempts = 0;
    private previousCpu = process.cpuUsage();
    private previousSampleAt = process.hrtime.bigint();
    private previousMediaBytes = 0;
    private latest: IntervalSample;

    constructor() {
        this.eventLoop.enable();
        this.latest = this.sample();
        const timer = setInterval(() => {
            this.latest = this.sample();
            this.intervals.push(this.latest);
            if (this.intervals.length === 4) this.logMinute();
        }, 15_000);
        timer.unref?.();
    }

    setActivePlaybackProbe(probe: () => number): void {
        this.activePlaybackProbe = probe;
    }

    private activePlaybacks(): number | null {
        try {
            const count = this.activePlaybackProbe?.();
            return count !== undefined && Number.isSafeInteger(count) && count >= 0 ? count : null;
        } catch {
            return null;
        }
    }

    recordMediaBytes(bytes: number): void {
        if (Number.isFinite(bytes) && bytes > 0) this.mediaBytes += bytes;
    }

    recordCacheResult(hit: boolean): void {
        if (hit) this.cacheHits += 1;
        else this.cacheMisses += 1;
    }

    recordSourceRetry(): void {
        this.sourceRetries += 1;
    }

    recordPlaybackRetry(): void {
        this.playbackRetries += 1;
    }

    recordReconnectAttempt(): void {
        this.reconnectAttempts += 1;
    }

    recordSearch(durationMs: number): void {
        this.search.record(durationMs);
    }

    recordCommandStart(durationMs: number): void {
        this.commandStart.record(durationMs);
    }

    recordPlaybackStart(totalMs: number | null, joinMs: number | null, resolutionMs: number | null): void {
        this.start.record(totalMs);
        this.join.record(joinMs);
        this.resource.record(resolutionMs);
    }

    private counters() {
        return {
            mediaBytes: this.mediaBytes,
            cacheHits: this.cacheHits,
            cacheMisses: this.cacheMisses,
            sourceRetries: this.sourceRetries,
            playbackRetries: this.playbackRetries,
            reconnectAttempts: this.reconnectAttempts,
            droppedIncidents: incidentJournal.droppedCount,
        };
    }

    getSnapshot(): RuntimeTelemetrySnapshot {
        return {
            version: botVersion,
            build,
            ...this.latest,
            activePlaybacks: this.activePlaybacks(),
            ...this.counters(),
            searchLatencyP95Ms: this.search.p95Ms,
            searchSamples: this.search.samples,
            startLatencyP95Ms: this.start.p95Ms,
            startSamples: this.start.samples,
            joinLatencyP95Ms: this.join.p95Ms,
            joinSamples: this.join.samples,
            resolutionLatencyP95Ms: this.resource.p95Ms,
            resolutionSamples: this.resource.samples,
            commandStartLatencyP95Ms: this.commandStart.p95Ms,
            commandStartSamples: this.commandStart.samples,
        };
    }

    private logMinute(): void {
        const intervals = this.intervals.splice(0);
        const summary = {
            version: botVersion,
            build,
            intervals: intervals.length,
            activePlaybacks: this.latest.activePlaybacks,
            eventLoopSamples: intervals.reduce((sum, sample) => sum + sample.eventLoopSamples, 0),
            peaks: {
                cpuPercent: peak(intervals.map(s => s.cpuPercent)),
                rssMb: peak(intervals.map(s => s.rssMb)),
                mediaKbps: peak(intervals.map(s => s.mediaKbps)),
                eventLoopP95Ms: peak(intervals.map(s => s.eventLoopP95Ms)),
                activePlaybacks: peak(intervals.map(s => s.activePlaybacks)),
            },
            totals: this.counters(),
            latency: {
                search: this.search.takeMinute(),
                resource: this.resource.takeMinute(),
                join: this.join.takeMinute(),
                internalStart: this.start.takeMinute(),
                immediatePlay: this.commandStart.takeMinute(),
            },
        };
        log.info('runtime_metrics', JSON.stringify(summary));
    }

    private sample(): IntervalSample {
        const now = process.hrtime.bigint();
        const elapsedMicros = Math.max(1, Number(now - this.previousSampleAt) / 1_000);
        const cpu = process.cpuUsage(this.previousCpu);
        const cpuPercent = ((cpu.user + cpu.system) / elapsedMicros) * 100;
        const elapsedSeconds = elapsedMicros / 1_000_000;
        const mediaDelta = Math.max(0, this.mediaBytes - this.previousMediaBytes);
        const eventLoopSamples = this.eventLoop.count;
        const eventLoopP95Ms = eventLoopSamples ? round(this.eventLoop.percentile(95) / 1_000_000) : null;

        this.previousCpu = process.cpuUsage();
        this.previousSampleAt = now;
        this.previousMediaBytes = this.mediaBytes;
        this.eventLoop.reset();

        return {
            cpuPercent: round(cpuPercent),
            rssMb: round(process.memoryUsage().rss / 1024 / 1024),
            eventLoopP95Ms,
            eventLoopSamples,
            mediaKbps: round((mediaDelta * 8) / Math.max(0.001, elapsedSeconds) / 1000),
            activePlaybacks: this.activePlaybacks(),
        };
    }
}

export const runtimeTelemetry = new RuntimeTelemetry();
