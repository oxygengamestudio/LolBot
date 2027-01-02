import { BoundedTtlCache } from '../utils/BoundedTtlCache.js';
import { httpRequest } from '../utils/httpClient.js';
import { logger } from '../utils/Logger.js';

const log = logger.createModuleLogger('SponsorBlock');

interface Segment {
    start: number;
    end: number;
}

interface SponsorEntry {
    segment?: [number, number];
    category?: string;
    videoDuration?: number;
}

interface PendingRequest {
    controller: AbortController;
    promise: Promise<Segment[]>;
    readers: number;
}

export class SponsorBlockService {
    private readonly endpoints = [
        'https://api.sponsor.ajay.app/api/skipSegments',
        'https://sponsor.ajay.app/api/skipSegments',
    ];
    private cache = new BoundedTtlCache<string, Segment[]>(500, 30 * 60 * 1000);
    private pending = new Map<string, PendingRequest>();
    private readonly maxPending = 8;
    private readonly requestTimeoutMs = 10_000;

    async getSegments(
        videoId: string, enabled: boolean, { signal, waitMs }: { signal?: AbortSignal; waitMs?: number } = {}
    ): Promise<Segment[]> {
        if (!enabled || signal?.aborted || !/^[\w-]{11}$/.test(videoId)) {
            return [];
        }

        const cached = this.cache.get(videoId);
        if (cached) return cached;
        const request = this.pending.get(videoId) ?? this.startRequest(videoId);
        if (!request) return [];

        request.readers++;
        if (!signal && waitMs === undefined) return request.promise;

        let stopWaiting!: () => void;
        const interrupted = new Promise<Segment[]>(resolve => {
            let stopped = false;
            stopWaiting = () => {
                if (stopped) return;
                stopped = true;
                if (--request.readers === 0) {
                    // Laisser la transition suivante reprendre la même vidéo après /skip.
                    setImmediate(() => this.cancelIfUnused(videoId, request));
                }
                resolve([]);
            };
        });
        const timer = waitMs === undefined ? undefined : setTimeout(stopWaiting, waitMs);
        timer?.unref?.();
        signal?.addEventListener('abort', stopWaiting, { once: true });
        try {
            return await Promise.race([request.promise, interrupted]);
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', stopWaiting);
        }
    }

    private cancelIfUnused(videoId: string, request: PendingRequest): void {
        if (request.readers || this.pending.get(videoId) !== request) return;
        this.pending.delete(videoId);
        request.controller.abort();
    }

    private startRequest(videoId: string): PendingRequest | undefined {
        // À saturation, récupérer tout de suite la place d'une attente abandonnée.
        if (this.pending.size >= this.maxPending) {
            for (const [id, request] of this.pending) {
                if (!request.readers) {
                    this.cancelIfUnused(id, request);
                    break;
                }
            }
            if (this.pending.size >= this.maxPending) return;
        }
        const controller = new AbortController();
        const promise = this.fetchSegments(videoId, controller.signal).then(segments => {
            if (!controller.signal.aborted && (request.readers > 0 || segments.length > 0)) {
                this.cache.set(videoId, segments);
            }
            return segments;
        }).finally(() => {
            if (this.pending.get(videoId) === request) this.pending.delete(videoId);
        });
        const request = { controller, promise, readers: 0 };
        this.pending.set(videoId, request);
        return request;
    }

    private async fetchSegments(videoId: string, signal: AbortSignal): Promise<Segment[]> {
        const categories = ['sponsor', 'music_offtopic', 'selfpromo', 'interaction', 'intro', 'outro'];
        const query = new URLSearchParams({
            videoID: videoId,
            categories: JSON.stringify(categories),
        }).toString();

        for (const endpoint of this.endpoints) {
            const url = `${endpoint}?${query}`;
            try {
                const response = await this.requestText(url, signal);
                if (signal.aborted) return [];
                if (!response) {
                    continue;
                }

                const payload = JSON.parse(response) as unknown;
                if (!Array.isArray(payload)) {
                    continue;
                }

                const segments = payload
                    .map((entry): Segment | null => {
                        if (!this.isSponsorEntry(entry)) {
                            return null;
                        }

                        const segment = entry.segment;
                        if (!segment || segment.length < 2) {
                            return null;
                        }

                        const start = Number(segment[0]);
                        const end = Number(segment[1]);
                        if (start >= 0 && start < end && Number.isFinite(start) && Number.isFinite(end)) {
                            return { start, end };
                        }

                        return null;
                    })
                    .filter((segment): segment is Segment => segment !== null);

                if (segments.length > 0) {
                    log.debug(`Segments SponsorBlock récupérés pour ${videoId}: ${segments.length}`);
                }

                return segments;
            } catch (error) {
                if (signal.aborted) return [];
                // 404 est la réponse normale de SponsorBlock pour une vidéo sans passage signalé.
                if (error instanceof Error && /^HTTP 404\b/.test(error.message)) {
                    log.debug(`Aucun segment SponsorBlock pour ${videoId}`);
                    return [];
                }
                log.warn(`SponsorBlock indisponible via ${endpoint} pour ${videoId}`, error);
            }
        }

        return [];
    }

    private isSponsorEntry(entry: unknown): entry is SponsorEntry {
        if (!entry || typeof entry !== 'object') {
            return false;
        }

        const candidate = entry as SponsorEntry;
        if (!Array.isArray(candidate.segment) || candidate.segment.length < 2) {
            return false;
        }
        if (
            typeof candidate.segment[0] !== 'number' ||
            typeof candidate.segment[1] !== 'number'
        ) {
            return false;
        }

        return true;
    }

    private async requestText(url: string, signal: AbortSignal): Promise<string | null> {
        const response = await httpRequest({ url, signal, allowedDomains: ['api.sponsor.ajay.app', 'sponsor.ajay.app'],
            timeoutMs: this.requestTimeoutMs, maxBytes: 512 * 1024, maxRedirects: 1,
            headers: { 'User-Agent': 'LolBot SponsorBlockClient' } });
        return String(response.body);
    }
}

export const sponsorBlockService = new SponsorBlockService();
