import { appendFile, mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.js';

const STAGES = ['source', 'voice', 'playback', 'reconnect', 'search'] as const;
const OUTCOMES = ['retry', 'recovered', 'failed', 'cancelled'] as const;
const REASONS = ['resource_failed', 'voice_join_failed', 'start_timeout', 'stream_ended_early', 'buffering_timeout',
    'player_unavailable', 'unexpected', 'no_result', 'disconnected'] as const;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_PENDING = 256;
const SEGMENT_STAT_CONCURRENCY = 2; // Leave room for other I/O in libuv's default pool.
const SEGMENT_BYTES = 1024 * 1024;
const MAX_BYTES = 20 * 1024 * 1024;
const HOUR = 60 * 60 * 1000;
const MAX_AGE = 7 * 24 * HOUR;

type Entry = { at: number; line: string };

export class IncidentJournal {
    private readonly pending: Entry[] = [];
    private writing?: Promise<void>;
    private expiry?: NodeJS.Timeout;
    private storageFailed = false;
    private active?: string;
    private dropped = 0;

    constructor(private readonly directory = join(config.paths.data, 'incidents')) {}

    /** Valid events lost to queue saturation or failed writes since construction. */
    get droppedCount(): number {
        return this.dropped;
    }

    record(operationId: string, stage: typeof STAGES[number], outcome: typeof OUTCOMES[number],
        reason: typeof REASONS[number]): void {
        if (typeof operationId !== 'string' || !UUID_V4.test(operationId)
            || !STAGES.includes(stage) || !OUTCOMES.includes(outcome) || !REASONS.includes(reason)) return;
        if (this.pending.length >= MAX_PENDING) {
            this.dropped++;
            return;
        }

        const at = Date.now();
        const sha = process.env.BOT_BUILD_SHA ?? '';
        const buildSha = /^[a-f0-9]{40}$/i.test(sha) ? sha.toLowerCase() : 'local';
        const line = JSON.stringify({ timestamp: new Date(at).toISOString(), buildSha, operationId, stage, outcome, reason });
        this.pending.push({ at, line });
        void this.flush();
    }

    flush(): Promise<void> {
        return this.writing ??= this.drain();
    }

    private async drain(): Promise<void> {
        clearTimeout(this.expiry);
        await Promise.resolve(); // Batch synchronous bursts behind a single writer.
        try {
            let expiresAt: number | undefined;
            do {
                // One append per batch. Arrivals during I/O belong to the next batch
                // and must finish under the same flush promise, even during shutdown.
                const batch = this.pending.splice(0);
                try {
                    expiresAt = await this.persist(batch);
                    this.storageFailed = false;
                } catch {
                    this.active = undefined;
                    this.dropped += batch.length;
                    // Never replay a possibly torn append. Retry cleanup only once
                    // while idle, including after a transient startup or expiry failure.
                    expiresAt = !this.storageFailed || batch.length > 0 ? Date.now() + 60_000 : undefined;
                    this.storageFailed = true;
                }
            } while (this.pending.length);
            if (expiresAt !== undefined) this.schedule(expiresAt - Date.now());
        } finally {
            this.writing = undefined;
        }
    }

    private schedule(delay: number): void {
        // A clock rollback must not overflow Node's timeout and cause a tight I/O loop.
        this.expiry = setTimeout(() => void this.flush(), Math.min(MAX_AGE, Math.max(1, delay))).unref();
    }

    private async persist(batch: Entry[]): Promise<number | undefined> {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const files = [];
        for (const file of await readdir(this.directory, { withFileTypes: true })) {
            const match = /^(\d{1,13})-(\d{1,6})\.jsonl$/.exec(file.name);
            if (!file.isFile() || !match) continue;
            files.push({ path: join(this.directory, file.name), size: 0, at: Number(match[1]), part: Number(match[2]) });
        }
        let total = 0;
        for (let offset = 0; offset < files.length; offset += SEGMENT_STAT_CONCURRENCY) {
            const group = files.slice(offset, offset + SEGMENT_STAT_CONCURRENCY);
            // Drain the group even on failure before the writer can start another scan.
            const sizes = await Promise.allSettled(group.map(file => stat(file.path)));
            for (const [index, result] of sizes.entries()) {
                if (result.status === 'rejected') throw result.reason;
                group[index].size = result.value.size;
                total += result.value.size;
            }
        }
        files.sort((a, b) => a.at - b.at || a.part - b.part);

        // Expire whole segments from their first event, even after a restart or a change of mtime.
        const cutoff = Date.now() - MAX_AGE;
        const entries = batch.filter(entry => entry.at > cutoff);
        const data = entries.map(entry => entry.line + '\n').join('');
        const bytes = Buffer.byteLength(data);
        while (files.length && (files[0].at <= cutoff || total + bytes > MAX_BYTES)) {
            const oldest = files.shift()!;
            await unlink(oldest.path);
            total -= oldest.size;
        }

        if (entries.length) {
            const at = entries[0].at;
            const last = files.at(-1);
            // Start a fresh file after a crash so a torn last line cannot swallow the next event.
            const append = last && last.path === this.active && at >= last.at
                && at - last.at < HOUR && last.size + bytes <= SEGMENT_BYTES;
            const part = last?.at === at ? last.part + 1 : 0;
            const path = append ? last.path : join(this.directory, `${at}-${part}.jsonl`);
            await appendFile(path, data, { mode: 0o600, flag: append ? 'a' : 'ax' });
            this.active = path;
            return Math.min(files[0]?.at ?? at, at) + MAX_AGE;
        }
        return files.length ? files[0].at + MAX_AGE : undefined;
    }
}

export const incidentJournal = new IncidentJournal();
