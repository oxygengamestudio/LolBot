import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { Readable, Transform } from 'stream';
import type { ChildProcess } from 'child_process';
import { createReadStream, existsSync, mkdirSync } from 'fs';
import { mkdir, unlink, readdir, rm, stat } from 'fs/promises';
import { join } from 'path';
import { createAudioResource, StreamType, AudioResource } from '@discordjs/voice';
import type { Track } from '../types/index.js';
import { config } from '../config.js';
import { logger } from '../utils/Logger.js';
import { sanitizeUrlForLogs } from '../utils/networkSafety.js';
import { mediaCacheManager } from './MediaCacheManager.js';
import { sponsorBlockService } from './SponsorBlockService.js';
import { BoundedTtlCache } from '../utils/BoundedTtlCache.js';
import { CrossfadeMixer, PcmDeck, PCM_BYTES_PER_SECOND } from './CrossfadeMixer.js';
import { runtimeTelemetry } from '../services/RuntimeTelemetry.js';
import {
    PROCESS_KILL_GRACE_MS,
    getSafeChildEnv,
    getYtdlpRuntimeArgs,
    hasYtdlpCookieConfig,
    resolveFfmpegPath,
    resolveYtdlpPath,
    terminateChildProcess,
} from '../utils/mediaProcess.js';

const log = logger.createModuleLogger('AudioWrapper');

const REDACTED_YTDLP_FLAGS = new Set([
    '--add-header',
    '--ap-password',
    '--ap-username',
    '--cookies',
    '--cookies-from-browser',
    '--http-header',
    '--netrc-cmd',
    '--password',
    '--proxy',
    '--username',
    '--video-password',
]);

interface CacheEntry {
    guildId: string;
    trackId: string;
    resource: AudioResource | null;
    streamUrl: string | null;
    streamError?: string;
    streamErrorAt?: number;
    timestamp: number;
}

interface ResourceMetadata {
    trackId: string;
    teardown: () => void;
    fullyClosed?: Promise<void>;
    createdAt: number;
    startSeconds: number;
    sourceMode?: 'direct-ffmpeg' | 'native-opus' | 'ytdlp';
    outputBytes?: number;
    pipelineCloseReason?: string;
    processExitCode?: number | null;
    failureCategory?: string;
    /** Présent quand la ressource peut enchaîner la piste suivante en fondu. */
    mixer?: CrossfadeMixer;
}

interface WarmResourceEntry {
    warmedAt: number;
    expiresAt: number;
}

interface WarmupSlotWaiter {
    resolve: (acquired: boolean) => void;
    signal: AbortSignal;
    onAbort: () => void;
}

interface SponsorSegment {
    start: number;
    end: number;
}

export class AudioWrapper extends EventEmitter {
    private cache: Map<string, CacheEntry> = new Map();
    private bitrateCache = new BoundedTtlCache<string, number | null>(500, 60 * 60 * 1000);
    private bitratePending = new Map<string, Promise<number | null>>();
    private preloadingGuilds: Set<string> = new Set();
    private readonly activeRunDirectories = new Map<string, string>();
    private ffmpegPath: string = 'ffmpeg';
    private ytdlpPath: string = 'yt-dlp';
    private ffmpegAvailable: boolean = false;
    private ytdlpAvailable: boolean = false;
    private dependenciesReady: Promise<boolean> | null = null;
    private warmTracks: Map<string, WarmResourceEntry> = new Map();
    private warmupInFlight: Map<string, Promise<void>> = new Map();
    private warmupAbortControllers: Map<string, AbortController> = new Map();
    private warmupSlotWaiters: WarmupSlotWaiter[] = [];
    private activeWarmupSlots = 0;
    private readonly maxConcurrentWarmups = Math.max(1, Math.min(2, config.audio.cacheDownloadConcurrency));
    private lastSourceModeByGuild: Map<string, 'direct' | 'ytdlp' | 'unknown'> = new Map();
    private readonly discordOpusBitrateKbps = 96;
    private readonly streamReadyWaitMs = 1_000;
    private readonly directStreamReadyWaitMs = 1_000;
    /** Durée du fondu demandée par guilde ; 0 = pipeline habituel sans mixeur. */
    private crossfadeSecondsByGuild: Map<string, number> = new Map();
    /** Pistes dont l'URL directe s'est fermée en cours de lecture : à lire via yt-dlp. */
    private unreliableDirectStreams: Set<string> = new Set();
    /** Avance lue en plus du fondu : le temps de lancer la source de la piste suivante. */
    private readonly crossfadePrepareSeconds = 4;
    /**
     * Attente maximale d'une résolution d'URL déjà en vol avant de basculer sur le
     * streaming yt-dlp. Ce repli relance la même extraction depuis zéro : tant que
     * le préchauffage aboutit, l'attendre est toujours plus rapide que l'abandonner.
     */
    private readonly warmUrlWaitMs = 5_000;
    private readonly preferredWarmUrlWaitMs = 8_000;
    private readonly maxProcessOutputBytes = 64 * 1024;
    private readonly maxMetadataOutputBytes = 2 * 1024 * 1024;
    private readonly processKillGraceMs = PROCESS_KILL_GRACE_MS;
    private readonly warmResourceTtlMs = 90_000;

    constructor() {
        super();
        log.info('AudioWrapper initialisé');
        mkdirSync(config.paths.cache, { recursive: true });
        this.dependenciesReady = this.checkDependencies();
        this.startCacheCleanup();
        void this.cleanupAllStaleTemp(0);
    }

    /**
     * Vérifie que FFmpeg et yt-dlp sont disponibles
     */
    private async checkDependencies(): Promise<boolean> {
        this.ffmpegPath = resolveFfmpegPath();
        this.ytdlpPath = resolveYtdlpPath();

        this.ffmpegAvailable = await this.checkBinary('FFmpeg', this.ffmpegPath, ['-version']);
        this.ytdlpAvailable = await this.checkBinary('yt-dlp', this.ytdlpPath, ['--version']);

        if (!this.ffmpegAvailable) {
            log.error('FFmpeg not found. Install it or set FFMPEG_PATH.');
        }

        if (!this.ytdlpAvailable) {
            log.error('yt-dlp not found. Install a pinned version or set YTDLP_PATH.');
        }

        return this.ffmpegAvailable && this.ytdlpAvailable;
    }

    private async checkBinary(label: string, binaryPath: string, args: string[]): Promise<boolean> {
        return new Promise((resolve) => {
            let output = '';
            let settled = false;
            let timer: NodeJS.Timeout | undefined;

            const finish = (ok: boolean) => {
                if (!settled) {
                    settled = true;
                    if (timer) clearTimeout(timer);
                    resolve(ok);
                }
            };

            const child = spawn(binaryPath, args, {
                windowsHide: true,
                env: this.getSpawnEnv(),
            });

            child.stdout?.on('data', (data) => {
                output = this.appendBoundedOutput(output, data);
            });

            child.stderr?.on('data', (data) => {
                output = this.appendBoundedOutput(output, data);
            });

            child.on('error', (error) => {
                log.error(`${label} not found at ${binaryPath}`, error);
                finish(false);
            });

            child.on('close', (code) => {
                const success = code === 0;
                if (success) {
                    const trimmed = output.trim();
                    if (trimmed) {
                        const firstLine = trimmed.split(/\r?\n/)[0];
                        if (label.toLowerCase() === 'ffmpeg') {
                            const versionMatch = trimmed.match(/ffmpeg version ([^\s]+)/);
                            if (versionMatch) {
                                log.info(`FFmpeg found: version ${versionMatch[1]}`);
                            } else {
                                log.debug(`FFmpeg output: ${firstLine}`);
                            }
                        } else {
                            log.info(`${label} found: version ${firstLine}`);
                        }
                    }
                }
                finish(success);
            });
            timer = setTimeout(() => {
                this.terminateProcess(child);
                finish(false);
            }, config.audio.ffmpegTimeoutMs);
            timer.unref?.();
        });
    }

    private getScopedTrackKey(guildId: string, trackId: string): string {
        return `${guildId}:${trackId}`;
    }

    private getGuildCacheDir(guildId: string): string {
        return join(config.paths.cache, guildId);
    }

    private async createRunDirectory(guildId: string): Promise<string> {
        const runDir = join(this.getGuildCacheDir(guildId), `run-${randomUUID()}`);
        // Réserver le chemin avant le premier await, y compris face au balayage du démarrage.
        this.activeRunDirectories.set(runDir, guildId);
        try {
            await mkdir(runDir, { recursive: true });
        } catch (error) {
            this.activeRunDirectories.delete(runDir);
            throw error;
        }
        if (!this.activeRunDirectories.has(runDir)) {
            await this.cleanupRunDirectory(runDir);
            throw new Error('Session audio terminée pendant la création du répertoire');
        }
        return runDir;
    }

    private getSpawnEnv(tempDir: string = config.paths.cache): NodeJS.ProcessEnv {
        return getSafeChildEnv(tempDir);
    }

    private terminateProcess(child: ChildProcess, drainAfterAudioEnd = false): void {
        if (child.exitCode !== null || child.signalCode !== null) {
            return;
        }
        if (drainAfterAudioEnd) {
            // stdout and stderr are independent pipes: audio EOF can precede the
            // final error. Give the child a short, bounded chance to flush/exit.
            const drainTimer = setTimeout(() => {
                child.removeListener('close', onClose);
                this.terminateProcess(child);
            }, 250);
            const onClose = () => clearTimeout(drainTimer);
            drainTimer.unref?.();
            child.once('close', onClose);
            return;
        }
        terminateChildProcess(child, this.processKillGraceMs);
    }

    private appendBoundedOutput(current: string, chunk: Buffer | string): string {
        const next = current + chunk.toString();
        if (Buffer.byteLength(next) <= this.maxProcessOutputBytes) {
            return next;
        }
        return Buffer.from(next).subarray(-this.maxProcessOutputBytes).toString();
    }

    private async cleanupRunDirectory(runDir: string): Promise<void> {
        this.activeRunDirectories.delete(runDir);
        try {
            await rm(runDir, { recursive: true, force: true });
        } catch {
            // Ignore
        }
    }

    async cleanupGuildTemp(guildId: string): Promise<void> {
        // Détacher tout l'état de la session avant de rendre la main au lecteur.
        const prefix = `${guildId}:`;
        for (const key of this.cache.keys()) {
            if (key.startsWith(prefix)) {
                this.cache.delete(key);
            }
        }
        this.lastSourceModeByGuild.delete(guildId);
        this.crossfadeSecondsByGuild.delete(guildId);
        for (const key of this.unreliableDirectStreams) {
            if (key.startsWith(prefix)) {
                this.unreliableDirectStreams.delete(key);
            }
        }
        for (const [runDir, owner] of this.activeRunDirectories) {
            if (owner === guildId) this.activeRunDirectories.delete(runDir);
        }
        const guildCacheDir = this.getGuildCacheDir(guildId);
        const closing = this.cancelGuildWarmups(guildId);
        const entries = await readdir(guildCacheDir).catch(() => []);
        await closing;

        // Le dossier parent est partagé avec la session suivante. Ne retirer que
        // les anciens chemins, même si une nouvelle lecture a devancé readdir.
        for (const entry of entries) {
            const path = join(guildCacheDir, entry);
            if (!this.activeRunDirectories.has(path)) await this.cleanupRunDirectory(path);
        }
        await mkdir(guildCacheDir, { recursive: true }).catch(() => undefined);
        log.debug(`Cache temporaire nettoyé pour guild: ${guildId}`);
    }

    async cleanupAllStaleTemp(maxAgeMs: number = 6 * 60 * 60 * 1000): Promise<void> {
        try {
            await this.cleanupTempDir(config.paths.cache, maxAgeMs);
        } catch {
            // Ignore
        }
    }

    private async cleanupTempDir(dirPath: string, maxAgeMs: number): Promise<void> {
        const entries = await readdir(dirPath, { withFileTypes: true });
        const now = Date.now();

        for (const entry of entries) {
            const fullPath = join(dirPath, entry.name);

            if (entry.isDirectory()) {
                if (entry.name.startsWith('run-')) {
                    try {
                        const info = await stat(fullPath);
                        if (!this.activeRunDirectories.has(fullPath) && now - info.mtimeMs > maxAgeMs) {
                            await rm(fullPath, { recursive: true, force: true });
                        }
                    } catch {
                        // Ignore
                    }
                    continue;
                }

                await this.cleanupTempDir(fullPath, maxAgeMs).catch(() => undefined);
                continue;
            }

            if (/^--Frag\d+$/i.test(entry.name)) {
                await unlink(fullPath).catch(() => undefined);
            }
        }
    }

    private hasCookieEnv(): boolean {
        return hasYtdlpCookieConfig();
    }

    private getYtdlpExtraArgs(includeCookies: boolean = true): string[] {
        return getYtdlpRuntimeArgs(includeCookies);
    }

    private sanitizeYtdlpArgsForLogs(args: string[]): string {
        const sanitized: string[] = [];

        for (let index = 0; index < args.length; index += 1) {
            const arg = args[index];
            const equalsIndex = arg.indexOf('=');
            const flag = equalsIndex >= 0 ? arg.slice(0, equalsIndex) : arg;

            if (REDACTED_YTDLP_FLAGS.has(flag)) {
                if (equalsIndex >= 0) {
                    sanitized.push(`${flag}=[redacted]`);
                } else {
                    sanitized.push(flag);
                    if (index + 1 < args.length) {
                        sanitized.push('[redacted]');
                        index += 1;
                    }
                }
                continue;
            }

            // Signed media URLs and arbitrary extra-argument URLs may carry credentials.
            sanitized.push(arg.replace(/https?:\/\/\S+/gi, '[url redacted]'));
        }

        return sanitized.join(' ');
    }

    private isCookieCopyError(stderr: string): boolean {
        const lower = stderr.toLowerCase();
        return lower.includes('could not copy') && lower.includes('cookie');
    }

    private classifyMediaFailure(stderr: string): string {
        const lower = stderr.toLowerCase();
        if (this.isCookieCopyError(stderr)) return 'cookie_access_failed';
        if (this.isAuthenticationRequiredError(stderr)) return 'authentication_required';
        const httpStatus = lower.match(/(?:http(?: error)?|server returned|status(?: code)?)\s*[:=]?\s*(4\d\d|5\d\d)\b/);
        if (httpStatus) return `http_${httpStatus[1]}`;
        if (lower.includes('forbidden')) return 'http_403';
        if (/timed? out|timeout/.test(lower)) return 'timeout';
        if (/connection reset|connection refused|network is unreachable|name or service not known|resolve host/.test(lower)) return 'network_failed';
        if (/certificate|tls|ssl/.test(lower)) return 'tls_failed';
        if (/invalid data|invalid media|could not find codec|moov atom|end of file|no audio|does not contain any stream/.test(lower)) return 'invalid_media';
        if (/unavailable|not available|has been removed|private video|geo.restrict/.test(lower)) return 'media_unavailable';
        return stderr.trim() ? 'unclassified_error' : 'no_error_detail';
    }

    private isAuthenticationRequiredError(stderr: string): boolean {
        const lower = stderr.toLowerCase();
        return lower.includes('sign in')
            || lower.includes('confirm your age')
            || lower.includes('confirm you are not a bot')
            || lower.includes('inappropriate for some users');
    }

    private shouldSkipYtdlpFallback(cacheKey: string): boolean {
        const cached = this.cache.get(cacheKey);
        if (!cached?.streamError || this.hasCookieEnv() || !this.isAuthenticationRequiredError(cached.streamError)) {
            return false;
        }

        log.warn(this.getYtdlpHint(cached.streamError) ?? 'YouTube demande une authentification pour cette vidéo.');
        return true;
    }

    private getYtdlpHint(stderr: string): string | null {
        const lower = stderr.toLowerCase();
        if (this.isCookieCopyError(stderr)) {
            return 'Impossible de copier la base de cookies du navigateur. Fermez Chrome/Edge ou utilisez YTDLP_COOKIES=chemin\\cookies.txt.';
        }
        if (lower.includes('http error 403') || lower.includes('forbidden')) {
            return 'yt-dlp recoit un 403. Essayez YTDLP_COOKIES_FROM_BROWSER=chrome (ou edge) ou YTDLP_COOKIES=chemin\\cookies.txt.';
        }
        if (this.isAuthenticationRequiredError(stderr)) {
            return 'YouTube demande une verification. Utilise des cookies via YTDLP_COOKIES_FROM_BROWSER ou YTDLP_COOKIES.';
        }
        return null;
    }

    private async waitForStreamReady(
        stream: NodeJS.ReadableStream | null | undefined,
        ytdlp: ChildProcess,
        ffmpeg: ChildProcess,
        timeoutMs: number
    ): Promise<'ready' | 'timeout' | 'ytdlp-close' | 'ffmpeg-close'> {
        return new Promise((resolve) => {
            let settled = false;
            let timer: NodeJS.Timeout;

            const finish = (result: 'ready' | 'timeout' | 'ytdlp-close' | 'ffmpeg-close') => {
                if (settled) return;
                settled = true;
                resolve(result);
            };

            const cleanup = () => {
                if (stream) {
                    stream.removeListener('readable', onReady);
                    stream.removeListener('end', onFfmpegClose);
                    stream.removeListener('close', onFfmpegClose);
                    stream.removeListener('error', onFfmpegClose);
                }
                ytdlp.removeListener('close', onYtdlpClose);
                ffmpeg.removeListener('close', onFfmpegClose);
            };

            const onReady = () => {
                if ((stream as Readable | undefined)?.destroyed) {
                    onFfmpegClose();
                    return;
                }
                if (!(stream as Readable | undefined)?.readableLength) {
                    (stream as Readable | undefined)?.read?.(0); // Let EOF emit 'end' without consuming audio.
                    return;
                }
                clearTimeout(timer);
                cleanup();
                finish('ready');
            };
            const onYtdlpClose = (code: number | null) => {
                // A successful producer can finish while FFmpeg still drains its input.
                if (code === 0) return;
                clearTimeout(timer);
                cleanup();
                finish('ytdlp-close');
            };
            const onFfmpegClose = () => {
                if ((stream as Readable | undefined)?.readableLength && !(stream as Readable).destroyed) {
                    onReady();
                    return;
                }
                clearTimeout(timer);
                cleanup();
                finish('ffmpeg-close');
            };

            timer = setTimeout(() => {
                cleanup();
                finish('timeout');
            }, timeoutMs);

            if (stream && !(stream as Readable).destroyed && typeof (stream as Readable).readableLength === 'number' && (stream as Readable).readableLength > 0) {
                queueMicrotask(onReady);
                return;
            }

            if (stream) {
                stream.on('readable', onReady);
                stream.once('end', onFfmpegClose);
                stream.once('close', onFfmpegClose);
                stream.once('error', onFfmpegClose);
                if ((stream as Readable).readableEnded || (stream as Readable).destroyed) queueMicrotask(onFfmpegClose);
                else (stream as Readable).read?.(0);
            }
            ytdlp.once('close', onYtdlpClose);
            ffmpeg.once('close', onFfmpegClose);
        });
    }

    /**
     * Crée une ressource audio à partir d'une piste
     * Utilise yt-dlp pour obtenir le stream audio
     */
    async createResource(
        guildId: string,
        track: Track,
        startSeconds: number = 0,
        sponsorBlockEnabled = false,
        targetVolume = 100,
        crossfadeSeconds = 0,
        signal?: AbortSignal
    ): Promise<AudioResource | null> {
        if (signal?.aborted) return null;
        log.debug(`Création de ressource pour: ${track.title}`);
        this.crossfadeSecondsByGuild.set(guildId, Math.max(0, crossfadeSeconds));
        log.trace('Track ID:', track.id);

        const dependenciesOk = await (this.dependenciesReady ?? this.checkDependencies());
        if (signal?.aborted) return null;
        if (!dependenciesOk) {
            log.error('Audio dependencies not available, cannot create resource.');
            return null;
        }

        try {
            const sponsorSegments = await this.getSponsorSegmentsFast(
                track.id,
                this.shouldUseSponsorBlock(track, sponsorBlockEnabled),
                signal
            );
            if (signal?.aborted) return null;
            this.applySponsorAdjustedDuration(track, sponsorSegments);
            // `startSeconds` est une position affichée (sans les passages retirés) : la convertir
            // en position dans le fichier source avant de demander le saut à FFmpeg.
            const effectiveStartSeconds = this.getSponsorAdjustedStart(
                this.toSourcePosition(startSeconds, sponsorSegments),
                sponsorSegments
            );
            if (effectiveStartSeconds > startSeconds + 0.25) {
                log.info(`SponsorBlock: saut du debut non musical jusqu'a ${effectiveStartSeconds.toFixed(1)}s`);
            }

            // Le même couple guilde/piste peut déjà appartenir à une nouvelle session.
            // Seule la tentative qui a construit la ressource peut l'abandonner.
            const publish = (resource: AudioResource | null, mode: 'direct' | 'ytdlp') => {
                if (signal?.aborted) {
                    if (resource) {
                        this.teardownResource(resource);
                        resource.playStream?.destroy();
                    }
                    return null;
                }
                this.lastSourceModeByGuild.set(guildId, resource ? mode : 'unknown');
                return resource;
            };
            const attempted = new Set<string>();
            const tryDirect = (url: string | null | undefined) => {
                if (!url || signal?.aborted || attempted.has(url)) return null;
                attempted.add(url);
                return this.createResourceWithDirectUrl(
                    guildId, track, url, effectiveStartSeconds, sponsorSegments, targetVolume, signal
                );
            };

            const cachedLease = await mediaCacheManager.acquireTrackPath(track);
            if (cachedLease) {
                let leaseTransferred = false;
                try {
                    const resource = await tryDirect(cachedLease.path);
                    if (resource) {
                        this.releaseCacheLeaseWhenClosed(resource, cachedLease.release);
                        leaseTransferred = true;
                        return publish(resource, 'direct');
                    }
                } finally {
                    if (!leaseTransferred) cachedLease.release();
                }
            }
            if (signal?.aborted) return null;

            const cacheKey = this.getScopedTrackKey(guildId, track.id);
            if (this.unreliableDirectStreams.has(cacheKey)) {
                log.info('Flux direct écarté, lecture via yt-dlp');
            } else {
                const cachedUrl = this.cache.get(cacheKey)?.streamUrl;
                if (cachedUrl && this.isLikelyDirectStreamUrl(cachedUrl)) {
                    const resource = await tryDirect(cachedUrl);
                    if (resource || signal?.aborted) return publish(resource, 'direct');
                }

                const preferDirect = track.sourceType === 'url' || effectiveStartSeconds > startSeconds + 3;
                const warmUrl = await this.waitForWarmDirectUrl(
                    guildId, track, preferDirect ? this.preferredWarmUrlWaitMs : this.warmUrlWaitMs, signal
                );
                if (signal?.aborted) return null;
                if (warmUrl) {
                    const resource = await tryDirect(warmUrl);
                    if (resource || signal?.aborted) return publish(resource, 'direct');
                }
                if (preferDirect && this.warmupInFlight.has(cacheKey)) {
                    const warmed = await this.waitForWarmDirectUrl(guildId, track, undefined, signal);
                    const resource = await tryDirect(warmed);
                    if (resource || signal?.aborted) return publish(resource, 'direct');
                    if (this.shouldSkipYtdlpFallback(cacheKey)) return null;
                }
                if (preferDirect && !this.warmupInFlight.has(cacheKey)) {
                    const seekableUrl = await this.resolveDirectStreamUrlQuick(
                        guildId, track, track.sourceType === 'url' ? 10_000 : 6_000, signal
                    );
                    const resource = await tryDirect(seekableUrl);
                    if (resource || signal?.aborted) return publish(resource, 'direct');
                    if (this.shouldSkipYtdlpFallback(cacheKey)) return null;
                }
                if (track.sourceType === 'url') {
                    log.warn(`URL directe indisponible pour ${track.id}, fallback streaming yt-dlp`);
                }
            }

            const fallback = await this.createResourceWithYtdlp(
                guildId, track, effectiveStartSeconds, sponsorSegments, targetVolume, signal
            );
            return publish(fallback, 'ytdlp');
        } catch (error) {
            if (signal?.aborted) return null;
            log.error(`Erreur lors de la création de la ressource:`, error);
            return null;
        }
    }

    private releaseCacheLeaseWhenClosed(resource: AudioResource, release: () => void): void {
        const fullyClosed = (resource.metadata as Partial<ResourceMetadata> | undefined)?.fullyClosed;
        if (fullyClosed) {
            void fullyClosed.then(release, release);
            return;
        }
        const stream = resource.playStream as Readable;
        if (stream.closed) {
            release();
            return;
        }
        stream.once('close', release);
    }

    private async getSponsorSegmentsFast(
        videoId: string, enabled: boolean, signal?: AbortSignal
    ): Promise<SponsorSegment[]> {
        if (!enabled || signal?.aborted) return [];

        // La requête est partagée par vidéo. Seule l'attente de cette session est annulable.
        let stopWaiting!: () => void;
        const interrupted = new Promise<SponsorSegment[]>(resolve => { stopWaiting = () => resolve([]); });
        const timer = setTimeout(stopWaiting, 2_500);
        timer.unref?.();
        signal?.addEventListener('abort', stopWaiting, { once: true });
        try {
            return await Promise.race([sponsorBlockService.getSegments(videoId, enabled), interrupted]);
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', stopWaiting);
        }
    }

    private async waitForWarmDirectUrl(
        guildId: string, track: Track, timeoutMs?: number, signal?: AbortSignal
    ): Promise<string | null> {
        const cacheKey = this.getScopedTrackKey(guildId, track.id);
        const pending = this.warmupInFlight.get(cacheKey);
        if (!pending || signal?.aborted) return null;

        // Le préchauffage peut être partagé. Annuler uniquement l'attente de ce lecteur.
        await new Promise<void>((resolve) => {
            const finish = () => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', finish);
                resolve();
            };
            const timer = timeoutMs === undefined ? undefined : setTimeout(finish, timeoutMs);
            timer?.unref();
            signal?.addEventListener('abort', finish, { once: true });
            void pending.then(finish, finish);
        });
        if (signal?.aborted) return null;
        const warmed = this.cache.get(cacheKey);
        return warmed?.streamUrl && this.isLikelyDirectStreamUrl(warmed.streamUrl) ? warmed.streamUrl : null;
    }

    /**
     * Convertit une position affichée à l'utilisateur en position dans la source.
     * La durée et la progression affichées excluent les passages retirés par
     * SponsorBlock : chaque passage situé avant la position la décale d'autant.
     */
    private toSourcePosition(displaySeconds: number, sponsorSegments: SponsorSegment[]): number {
        let sourceSeconds = Math.max(0, displaySeconds);
        if (sourceSeconds <= 0) {
            return 0;
        }
        for (const segment of this.normalizeSponsorSegments(sponsorSegments)) {
            if (segment.start > sourceSeconds) {
                break;
            }
            sourceSeconds += Math.max(0, segment.end - segment.start);
        }
        return sourceSeconds;
    }

    private getSponsorAdjustedStart(startSeconds: number, sponsorSegments: SponsorSegment[]): number {
        let adjustedStart = Math.max(0, startSeconds);
        const segments = this.normalizeSponsorSegments(sponsorSegments);

        for (const segment of segments) {
            if (segment.start <= adjustedStart + 1 && segment.end > adjustedStart + 0.3) {
                adjustedStart = segment.end;
                continue;
            }

            if (segment.start > adjustedStart + 1) {
                break;
            }
        }

        return adjustedStart;
    }

    private applySponsorAdjustedDuration(track: Track, sponsorSegments: SponsorSegment[]): void {
        if (sponsorSegments.length === 0 || !Number.isFinite(track.duration) || track.duration <= 0) {
            return;
        }

        const originalDuration = track.originalDuration ?? track.duration;
        if (!Number.isFinite(originalDuration) || originalDuration <= 0) {
            return;
        }

        const skippedDuration = this.getSponsorSkippedDuration(originalDuration, sponsorSegments);
        if (skippedDuration <= 0.3) {
            return;
        }

        track.originalDuration = originalDuration;
        track.duration = Math.max(1, Math.round(originalDuration - skippedDuration));
        log.debug(`SponsorBlock: duree ajustee ${Math.round(originalDuration)}s -> ${track.duration}s`);
    }

    private getSponsorSkippedDuration(durationSeconds: number, sponsorSegments: SponsorSegment[]): number {
        const clipped = this.normalizeSponsorSegments(sponsorSegments)
            .map((segment) => ({
                start: Math.max(0, Math.min(durationSeconds, segment.start)),
                end: Math.max(0, Math.min(durationSeconds, segment.end)),
            }))
            .filter((segment) => segment.end > segment.start + 0.3);

        return clipped.reduce((total, segment) => total + (segment.end - segment.start), 0);
    }

    getDiscordOutputBitrateKbps(): number {
        return this.discordOpusBitrateKbps;
    }

    getLastSourceMode(guildId: string): 'direct' | 'ytdlp' | 'unknown' {
        return this.lastSourceModeByGuild.get(guildId) ?? 'unknown';
    }

    getEstimatedAudioBitrateKbps(guildId: string, track: Track): number | null {
        const cached = this.cache.get(this.getScopedTrackKey(guildId, track.id));
        const directEstimate = cached?.streamUrl ? this.estimateBitrateFromDirectUrl(cached.streamUrl) : null;
        if (directEstimate) {
            return directEstimate;
        }

        const infoEstimate = this.bitrateCache.get(track.url);
        return infoEstimate ?? null;
    }

    getDiagnostics() {
        return { ffmpeg: this.ffmpegAvailable, ytdlp: this.ytdlpAvailable,
            bitrateEntries: this.bitrateCache.size, warmups: this.warmupInFlight.size };
    }

    async getBestAudioBitrateKbps(url: string, guildId: string = 'global'): Promise<number | null> {
        const cached = this.bitrateCache.get(url);
        if (cached !== undefined) return cached;
        if (this.bitratePending.has(url)) return this.bitratePending.get(url)!;
        if (this.bitratePending.size >= 4) return null;
        const pending = this.lookupAudioBitrate(url, guildId).finally(() => this.bitratePending.delete(url));
        this.bitratePending.set(url, pending);
        return pending;
    }

    private async lookupAudioBitrate(url: string, guildId: string): Promise<number | null> {

        const dependenciesOk = await (this.dependenciesReady ?? this.checkDependencies());
        if (!dependenciesOk) {
            return null;
        }

        const includeCookies = this.hasCookieEnv();
        const primary = await this.fetchYtdlpInfo(guildId, url, includeCookies);
        if (primary.info) {
            const bitrate = this.extractAudioBitrateKbps(primary.info);
            this.bitrateCache.set(url, bitrate);
            return bitrate;
        }

        if (includeCookies && this.isCookieCopyError(primary.ytdlpErrors)) {
            const fallback = await this.fetchYtdlpInfo(guildId, url, false);
            if (fallback.info) {
                const bitrate = this.extractAudioBitrateKbps(fallback.info);
                this.bitrateCache.set(url, bitrate);
                return bitrate;
            }
        }

        this.bitrateCache.set(url, null);
        return null;
    }

    private estimateBitrateFromDirectUrl(url: string): number | null {
        try {
            const parsed = new URL(url);
            const itag = parsed.searchParams.get('itag');
            switch (itag) {
                case '251':
                    return 160;
                case '250':
                    return 70;
                case '249':
                    return 50;
                case '140':
                    return 128;
                case '141':
                    return 256;
                case '139':
                    return 48;
                case '171':
                    return 128;
                case '172':
                    return 256;
                default:
                    return null;
            }
        } catch {
            return null;
        }
    }

    private async resolveDirectStreamUrl(guildId: string, track: Track): Promise<string | null> {
        const cacheKey = this.getScopedTrackKey(guildId, track.id);
        const cached = this.cache.get(cacheKey);
        if (cached?.streamUrl && this.isLikelyDirectStreamUrl(cached.streamUrl)) {
            return cached.streamUrl;
        }

        await this.warmTrack(guildId, track).catch(() => undefined);
        const afterWarm = this.cache.get(cacheKey);
        if (afterWarm?.streamUrl && this.isLikelyDirectStreamUrl(afterWarm.streamUrl)) {
            return afterWarm.streamUrl;
        }

        const quickUrl = await this.resolveDirectStreamUrlQuick(guildId, track, 8_000);
        if (quickUrl) {
            return quickUrl;
        }

        const includeCookies = this.hasCookieEnv();
        let infoResult = await this.fetchYtdlpInfo(guildId, track.url, includeCookies).catch(() => ({ info: null, ytdlpErrors: '' }));
        if (!infoResult.info && includeCookies && this.isCookieCopyError(infoResult.ytdlpErrors)) {
            infoResult = await this.fetchYtdlpInfo(guildId, track.url, false).catch(() => ({ info: null, ytdlpErrors: '' }));
        }

        const directUrl = infoResult.info ? this.extractBestAudioUrl(infoResult.info) : null;
        if (!directUrl) {
            return null;
        }

        this.cache.set(cacheKey, {
            guildId,
            trackId: track.id,
            resource: null,
            streamUrl: directUrl,
            streamError: undefined,
            streamErrorAt: undefined,
            timestamp: Date.now(),
        });
        return directUrl;
    }

    private async resolveDirectStreamUrlQuick(
        guildId: string, track: Track, timeoutMs: number, signal?: AbortSignal
    ): Promise<string | null> {
        if (signal?.aborted) return null;
        const cacheKey = this.getScopedTrackKey(guildId, track.id);
        const cached = this.cache.get(cacheKey);
        if (cached?.streamUrl && this.isLikelyDirectStreamUrl(cached.streamUrl)) {
            return cached.streamUrl;
        }

        if (this.warmupInFlight.has(cacheKey)) {
            const warmed = await this.waitForWarmDirectUrl(guildId, track, timeoutMs, signal);
            if (signal?.aborted) return null;
            if (warmed || this.warmupInFlight.has(cacheKey)) return warmed;
        }

        const includeCookies = this.hasCookieEnv();
        const attempts = includeCookies ? [true, false] : [false];
        for (const attemptCookies of attempts) {
            const result = await this.fetchDirectStreamUrl(guildId, track.url, attemptCookies, timeoutMs, signal);
            if (signal?.aborted) return null;
            if (result.url) {
                this.cache.set(cacheKey, {
                    guildId,
                    trackId: track.id,
                    resource: null,
                    streamUrl: result.url,
                    streamError: undefined,
                    streamErrorAt: undefined,
                    timestamp: Date.now(),
                });
                return result.url;
            }

            this.cache.set(cacheKey, {
                guildId,
                trackId: track.id,
                resource: null,
                streamUrl: cached?.streamUrl ?? null,
                streamError: result.ytdlpErrors,
                streamErrorAt: Date.now(),
                timestamp: Date.now(),
            });

            if (!attemptCookies || !this.isCookieCopyError(result.ytdlpErrors)) {
                break;
            }
        }

        return null;
    }

    private isLikelyDirectStreamUrl(url: string): boolean {
        try {
            const parsed = new URL(url);
            if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
                return false;
            }

            const host = parsed.hostname.toLowerCase();
            if (host === 'googlevideo.com' || host.endsWith('.googlevideo.com')) {
                return true;
            }
            if (host === 'sndcdn.com' || host.endsWith('.sndcdn.com')) {
                return true;
            }

            return parsed.pathname.includes('.m4a') || parsed.pathname.includes('.webm');
        } catch {
            return false;
        }
    }

    private shouldUseSponsorBlock(track: Track, enabled: boolean): boolean {
        return enabled && (!track.provider || track.provider === 'youtube');
    }

    private async waitForProcessStreamReady(
        stream: NodeJS.ReadableStream | null | undefined,
        processRef: ChildProcess,
        timeoutMs: number
    ): Promise<'ready' | 'timeout' | 'close'> {
        return new Promise((resolve) => {
            let settled = false;
            let timer: NodeJS.Timeout;

            const finish = (result: 'ready' | 'timeout' | 'close') => {
                if (settled) return;
                settled = true;
                resolve(result);
            };

            const cleanup = () => {
                if (stream) {
                    stream.removeListener('readable', onReady);
                    stream.removeListener('end', onClose);
                    stream.removeListener('close', onClose);
                    stream.removeListener('error', onClose);
                }
                processRef.removeListener('close', onClose);
            };

            const onReady = () => {
                if ((stream as Readable | undefined)?.destroyed) {
                    onClose();
                    return;
                }
                if (!(stream as Readable | undefined)?.readableLength) {
                    (stream as Readable | undefined)?.read?.(0);
                    return;
                }
                clearTimeout(timer);
                cleanup();
                finish('ready');
            };
            const onClose = () => {
                if ((stream as Readable | undefined)?.readableLength && !(stream as Readable).destroyed) {
                    onReady();
                    return;
                }
                clearTimeout(timer);
                cleanup();
                finish('close');
            };

            timer = setTimeout(() => {
                cleanup();
                finish('timeout');
            }, timeoutMs);

            if (stream && !(stream as Readable).destroyed && typeof (stream as Readable).readableLength === 'number' && (stream as Readable).readableLength > 0) {
                queueMicrotask(onReady);
                return;
            }

            if (stream) {
                stream.on('readable', onReady);
                stream.once('end', onClose);
                stream.once('close', onClose);
                stream.once('error', onClose);
                if ((stream as Readable).readableEnded || (stream as Readable).destroyed) queueMicrotask(onClose);
                else (stream as Readable).read?.(0);
            }
            processRef.once('close', onClose);
        });
    }

    private async createResourceWithDirectUrl(
        guildId: string,
        track: Track,
        directUrl: string,
        startSeconds: number,
        sponsorSegments: SponsorSegment[] = [],
        targetVolume = 100,
        signal?: AbortSignal
    ): Promise<AudioResource | null> {
        const filters = this.buildAudioFilters(startSeconds, sponsorSegments);
        const crossfadeSeconds = this.crossfadeSecondsByGuild.get(guildId) ?? 0;
        // Un fondu se mixe en PCM : le passe-plat Opus est réservé au pipeline sans fondu.
        const nativeOpusType = crossfadeSeconds > 0
            ? null
            : this.getNativeOpusStreamType(directUrl, filters, startSeconds, targetVolume);
        if (nativeOpusType) {
            const nativeResource = await this.createNativeOpusResource(track, directUrl, nativeOpusType, startSeconds, signal);
            if (nativeResource) {
                return nativeResource;
            }
            if (signal?.aborted) return null;
            log.debug('Fallback FFmpeg: lecture native Opus impossible');
        }

        const useOpusCopy = crossfadeSeconds <= 0 && this.canCopyDirectOpus(directUrl, filters, startSeconds, targetVolume);
        const metadata: ResourceMetadata = {
            trackId: track.id,
            teardown: () => teardown('direct resource teardown requested'),
            createdAt: Date.now(),
            startSeconds,
            sourceMode: 'direct-ffmpeg',
            outputBytes: 0,
        };
        const ffmpegArgs = this.buildDirectFfmpegArgs(
            directUrl,
            startSeconds,
            useOpusCopy ? ['-map', '0:a:0', '-c:a', 'copy', '-f', 'ogg'] : this.buildPcmOutputArgs(filters)
        );

        const runDir = await this.createRunDirectory(guildId);
        if (signal?.aborted) {
            await this.cleanupRunDirectory(runDir);
            return null;
        }
        let ffmpeg: ChildProcess;
        try {
            ffmpeg = spawn(this.ffmpegPath, ffmpegArgs, {
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
                env: this.getSpawnEnv(runDir),
                cwd: runDir,
            });
        } catch (error) {
            await this.cleanupRunDirectory(runDir);
            throw error;
        }

        let markFullyClosed!: () => void;
        const fullyClosed = new Promise<void>((resolve) => { markFullyClosed = resolve; });

        let tornDown = false;
        const teardown = (reason: string, drainAfterAudioEnd = false) => {
            if (tornDown) {
                return;
            }
            tornDown = true;
            metadata.pipelineCloseReason = reason;
            log.debug('Fermeture pipeline FFmpeg direct', {
                trackId: track.id,
                reason,
                elapsedMs: Date.now() - metadata.createdAt,
                outputBytes: metadata.outputBytes,
            });

            try {
                ffmpeg.stdout?.destroy();
            } catch {
                // Ignore
            }

            // Keep the bounded stderr reader alive until process close. Destroying
            // it here loses diagnostics when Linux delivers stdout EOF first.
            this.terminateProcess(ffmpeg, drainAfterAudioEnd);
            void this.cleanupRunDirectory(runDir);
        };

        let ffmpegErrors = '';
        ffmpeg.stderr?.on('data', (data) => {
            ffmpegErrors = this.appendBoundedOutput(ffmpegErrors, data);
        });

        ffmpeg.on('error', (error: NodeJS.ErrnoException) => {
            markFullyClosed();
            metadata.failureCategory = 'process_start_failed';
            log.warn('Echec du processus FFmpeg direct', {
                trackId: track.id,
                category: metadata.failureCategory,
                code: /^[A-Z0-9_]+$/.test(error.code ?? '') ? error.code : 'unknown',
            });
            teardown('ffmpeg process error (direct)');
        });

        ffmpeg.on('close', (code, signal) => {
            markFullyClosed();
            metadata.processExitCode = code;
            if (code !== 0 && code !== null && metadata.pipelineCloseReason !== 'direct resource teardown requested') {
                metadata.failureCategory = this.classifyMediaFailure(ffmpegErrors);
                log.warn('FFmpeg direct termine en erreur', {
                    trackId: track.id,
                    code,
                    signal,
                    category: metadata.failureCategory,
                    outputBytes: metadata.outputBytes,
                    closeReason: metadata.pipelineCloseReason ?? 'process_exit',
                });
            }
            teardown(`ffmpeg direct closed (${code ?? 'null'})`);
        });

        if (!ffmpeg.stdout) {
            teardown('ffmpeg direct stdout unavailable');
            return null;
        }

        const stdout = ffmpeg.stdout as Readable;
        stdout.on('data', (data: Buffer) => {
            // These are PCM/Ogg output bytes, not network traffic: do not inflate mediaKbps.
            metadata.outputBytes! += data.length;
        });
        stdout.once('close', () => teardown('direct audio stream closed'));
        stdout.once('end', () => teardown('direct audio stream ended', true));
        stdout.once('error', () => teardown('direct audio stream error'));

        metadata.fullyClosed = fullyClosed;
        const resource = useOpusCopy
            ? createAudioResource<ResourceMetadata>(stdout, { inputType: StreamType.OggOpus, metadata })
            : this.createPcmResource(stdout, metadata, crossfadeSeconds, targetVolume);

        const onAbort = () => this.teardownResource(resource);
        signal?.addEventListener('abort', onAbort, { once: true });
        const ready = await this.waitForProcessStreamReady(resource.playStream, ffmpeg, this.directStreamReadyWaitMs)
            .finally(() => signal?.removeEventListener('abort', onAbort));
        if (ready === 'close') {
            await fullyClosed;
            return null;
        }
        if (ready === 'timeout') {
            log.trace('FFmpeg direct readiness timeout, fallback possible');
        }

        return resource;
    }

    private createPcmResource(
        stream: Readable,
        metadata: ResourceMetadata,
        crossfadeSeconds: number,
        targetVolume: number
    ): AudioResource<ResourceMetadata> {
        const resource = createAudioResource<ResourceMetadata>(this.withCrossfade(stream, metadata, crossfadeSeconds), {
            inputType: StreamType.Raw,
            inlineVolume: true,
            metadata,
        });
        // L'attente du premier paquet laisse déjà l'encodeur remplir son tampon Opus.
        const volume = Number.isNaN(targetVolume) ? 100 : Math.max(0, Math.min(200, targetVolume));
        resource.volume?.setVolume(volume / 100);
        if (resource.encoder && typeof resource.encoder.setBitrate === 'function') {
            resource.encoder.setBitrate(this.discordOpusBitrateKbps * 1000);
        }
        return resource;
    }

    private buildPcmOutputArgs(filters: string[]): string[] {
        return [
            ...(filters.length > 0 ? ['-af', filters.join(',')] : []),
            '-f', 's16le',
            '-ar', '48000',
            '-ac', '2',
        ];
    }

    private buildDirectFfmpegArgs(input: string, startSeconds: number, outputArgs: string[]): string[] {
        const inputReconnectArgs = /^https?:\/\//i.test(input)
            ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '2']
            : [];
        return [
            '-loglevel', 'warning',
            ...inputReconnectArgs,
            ...(startSeconds > 0 ? ['-ss', startSeconds.toString()] : []),
            '-i', input,
            '-vn',
            ...outputArgs,
            'pipe:1',
        ];
    }

    /**
     * En mode fondu, place un mixeur entre FFmpeg et l'encodeur. Il se comporte
     * comme un simple passe-plat tant qu'aucune piste suivante ne lui est attachée.
     */
    private withCrossfade(stream: Readable, metadata: ResourceMetadata, crossfadeSeconds: number): Readable {
        if (crossfadeSeconds <= 0) {
            return stream;
        }
        const mixer = new CrossfadeMixer(stream, crossfadeSeconds + this.crossfadePrepareSeconds);
        const teardownSource = metadata.teardown;
        metadata.mixer = mixer;
        // Après un fondu, la source d'origine est déjà fermée : c'est le mixeur qui
        // détient la source en cours, donc c'est lui qu'il faut détruire.
        metadata.teardown = () => {
            mixer.destroy();
            teardownSource();
        };
        return mixer;
    }

    private getMixer(resource: AudioResource | null | undefined): CrossfadeMixer | null {
        return (resource?.metadata as Partial<ResourceMetadata> | undefined)?.mixer ?? null;
    }

    /**
     * Appelle `onWindow` chaque fois que la fin de la piste en cours devient connue.
     * Renvoie `false` si cette ressource ne peut pas enchaîner en fondu.
     */
    watchCrossfadeWindow(resource: AudioResource, onWindow: () => void): boolean {
        const mixer = this.getMixer(resource);
        if (!mixer) {
            return false;
        }
        mixer.on('tail', onWindow);
        return true;
    }

    /** La piste en cours approche de sa fin et aucune suite n'est encore attachée. */
    isCrossfadeWindowOpen(resource: AudioResource): boolean {
        return this.getMixer(resource)?.awaitingNext ?? false;
    }

    /** Abandonne une suite préparée dont le fondu n'a pas commencé. */
    cancelCrossfade(resource: AudioResource): void {
        this.getMixer(resource)?.detachNext();
    }

    /**
     * Prépare la piste suivante et l'attache au mixeur de la ressource en cours.
     * `accept` est appelé à l'instant où le fondu commence ; à partir de là, la
     * ressource porte `track`. Renvoie `false` si aucun fondu n'est possible :
     * la transition habituelle s'applique alors à la fin de la piste.
     */
    async crossfadeInto(
        guildId: string,
        resource: AudioResource,
        track: Track,
        sponsorBlockEnabled: boolean,
        fadeSeconds: number,
        accept: () => boolean
    ): Promise<boolean> {
        const mixer = this.getMixer(resource);
        if (!mixer || fadeSeconds <= 0 || track.isLive) {
            return false;
        }

        const next = await this.createNextDeck(guildId, track, sponsorBlockEnabled).catch((error) => {
            log.debug('Préparation du fondu impossible', error);
            return null;
        });
        if (!next) {
            return false;
        }

        const metadata = resource.metadata as ResourceMetadata;
        return mixer.attachNext(next.deck, fadeSeconds, () => {
            if (!accept()) {
                return false;
            }
            metadata.trackId = track.id;
            metadata.startSeconds = next.startSeconds;
            this.lastSourceModeByGuild.set(guildId, 'direct');
            return true;
        });
    }

    /**
     * Lance le décodage de la piste suivante vers un tampon PCM, depuis son fichier
     * du cache local. Sans fichier en cache, pas de fondu : transition habituelle.
     */
    private async createNextDeck(
        guildId: string,
        track: Track,
        sponsorBlockEnabled: boolean
    ): Promise<{ deck: PcmDeck; startSeconds: number } | null> {
        const sponsorSegments = await this.getSponsorSegmentsFast(
            track.id,
            this.shouldUseSponsorBlock(track, sponsorBlockEnabled)
        );
        this.applySponsorAdjustedDuration(track, sponsorSegments);
        const startSeconds = this.getSponsorAdjustedStart(0, sponsorSegments);

        // Uniquement un fichier complet du cache local : une URL distante peut être coupée
        // par le serveur en cours de route, ce qui tronquerait la piste après le fondu.
        const lease = await mediaCacheManager.acquireTrackPath(track);
        if (!lease) {
            return null;
        }
        let runDir: string | undefined;
        let ffmpeg: ChildProcess | undefined;
        let deck: PcmDeck | undefined;
        let cleanup: Promise<void> | undefined;
        const release = (): Promise<void> => {
            if (!cleanup) {
                cleanup = runDir ? this.cleanupRunDirectory(runDir) : Promise.resolve();
                lease.release();
                if (ffmpeg) this.terminateProcess(ffmpeg);
            }
            return cleanup;
        };

        // Tant que le tampon n'est pas prêt, une erreur peut précéder les
        // événements de fermeture du processus, voire son lancement.
        let ready = false;
        try {
            runDir = await this.createRunDirectory(guildId);
            ffmpeg = spawn(
                this.ffmpegPath,
                this.buildDirectFfmpegArgs(
                    lease.path,
                    startSeconds,
                    this.buildPcmOutputArgs(this.buildAudioFilters(startSeconds, sponsorSegments))
                ),
                { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: this.getSpawnEnv(runDir), cwd: runDir }
            );
            ffmpeg.once('error', release);
            let ffmpegErrors = '';
            let outputBytes = 0;
            let reachedEnd = false;
            const startedAt = Date.now();
            ffmpeg.stderr?.on('data', (data) => {
                ffmpegErrors = this.appendBoundedOutput(ffmpegErrors, data);
            });
            ffmpeg.once('close', (code, signal) => {
                const secondsDecoded = outputBytes / PCM_BYTES_PER_SECOND;
                const expectedSeconds = Number.isFinite(track.duration) ? track.duration - startSeconds : 0;
                // Une source qui se ferme bien avant la fin de la piste explique un fondu écourté.
                // Ne signaler que si FFmpeg a fermé sa sortie de lui-même : quand c'est nous qui
                // l'arrêtons (seek, skip, stop), il sort aussi avec un code non nul.
                const endedShort = expectedSeconds > 0 && secondsDecoded < expectedSeconds - 10;
                if (reachedEnd && (code !== 0 || endedShort)) {
                    log.warn('Source du fondu fermée avant la fin de la piste', {
                        trackId: track.id,
                        code,
                        signal,
                        secondsDecoded: Math.round(secondsDecoded),
                        expectedSeconds: Math.round(expectedSeconds),
                        elapsedMs: Date.now() - startedAt,
                        category: this.classifyMediaFailure(ffmpegErrors),
                    });
                }
                release();
            });

            const stdout = ffmpeg.stdout;
            if (!stdout) {
                return null;
            }
            stdout.on('data', (data: Buffer) => { outputBytes += data.length; });
            // `end` n'arrive que si FFmpeg a fermé sa sortie de lui-même, pas quand on l'arrête.
            stdout.once('end', () => { reachedEnd = true; });
            stdout.once('close', release);
            stdout.once('error', release);

            // Le tampon est branché dans le même tour de boucle que le lancement : aucun octet n'est perdu.
            deck = new PcmDeck(stdout, PCM_BYTES_PER_SECOND * 2);
            if (!(await deck.waitForData(this.directStreamReadyWaitMs * 3))) {
                return null;
            }
            ready = true;
            return { deck, startSeconds };
        } finally {
            if (!ready) {
                deck?.destroy();
                ffmpeg?.stdout?.destroy();
                await release();
            }
        }
    }

    private async createNativeOpusResource(
        track: Track,
        directUrl: string,
        inputType: StreamType.WebmOpus | StreamType.OggOpus,
        startSeconds: number,
        signal?: AbortSignal
    ): Promise<AudioResource | null> {
        const controller = new AbortController();
        const metadata: ResourceMetadata = {
            trackId: track.id,
            teardown: () => teardown('native opus resource teardown requested'),
            createdAt: Date.now(),
            startSeconds,
            sourceMode: 'native-opus',
            outputBytes: 0,
        };
        let stream: Readable | null = null;
        let responseStream: Readable | null = null;
        let tornDown = false;
        const teardown = (reason: string) => {
            if (tornDown) {
                return;
            }
            tornDown = true;
            metadata.pipelineCloseReason = reason;
            log.debug('Fermeture pipeline Opus natif', {
                trackId: track.id,
                reason,
                elapsedMs: Date.now() - metadata.createdAt,
                outputBytes: metadata.outputBytes,
                category: metadata.failureCategory ?? 'none',
            });
            controller.abort();
            responseStream?.unpipe();
            responseStream?.destroy();
            stream?.destroy();
        };

        signal?.addEventListener('abort', metadata.teardown, { once: true });
        try {
            if (/^https?:\/\//i.test(directUrl)) {
                const connectionTimeout = setTimeout(() => controller.abort(), 15_000);
                connectionTimeout.unref?.();
                const response = await fetch(directUrl, {
                    signal: controller.signal,
                    headers: {
                        'User-Agent': 'Mozilla/5.0',
                        Accept: '*/*',
                    },
                }).finally(() => clearTimeout(connectionTimeout));
                if (signal?.aborted) {
                    await response.body?.cancel();
                    return null;
                }
                if (!response.ok || !response.body) {
                    metadata.failureCategory = `http_${response.status}`;
                    log.warn('Lecture Opus native refusee', { trackId: track.id, category: metadata.failureCategory });
                    teardown(`native opus http ${response.status}`);
                    return null;
                }
                responseStream = Readable.fromWeb(response.body as any, {
                    highWaterMark: 4 * 1024 * 1024,
                });
                const byteCounter = new Transform({
                    transform(chunk: Buffer, _encoding, callback) {
                        runtimeTelemetry.recordMediaBytes(chunk.length);
                        callback(null, chunk);
                    },
                });
                stream = byteCounter;
                // pipe() does not forward source errors. Keep this listener even
                // during abort/destroy so a network failure cannot escape to the bot.
                responseStream.on('error', (error) => {
                    if (!tornDown) byteCounter.destroy(error);
                });
                responseStream.once('close', () => {
                    if (!tornDown && !responseStream?.readableEnded) {
                        byteCounter.destroy(new Error('Network stream closed prematurely'));
                    }
                });
                responseStream.pipe(byteCounter);
            } else {
                stream = createReadStream(directUrl);
            }

            stream.on('data', (data: Buffer) => { metadata.outputBytes! += data.length; });
            stream.once('close', () => teardown('native opus stream closed'));
            stream.once('end', () => teardown('native opus stream ended'));
            stream.once('error', (error) => {
                metadata.failureCategory = this.classifyMediaFailure(error.message);
                log.warn('Erreur du flux Opus natif', { trackId: track.id, category: metadata.failureCategory });
                teardown('native opus stream error');
            });

            const resource = createAudioResource<ResourceMetadata>(stream, {
                inputType,
                inlineVolume: false,
                metadata,
            });

            const ready = await this.waitForReadableStreamReady(resource.playStream, this.directStreamReadyWaitMs);
            if (ready === 'close') {
                return null;
            }
            if (ready === 'timeout') {
                log.trace('Native opus readiness timeout, continuing');
            }

            return resource;
        } catch (error) {
            if (signal?.aborted) return null;
            metadata.failureCategory = this.classifyMediaFailure((error as Error)?.message ?? 'setup failed');
            teardown('native opus setup failed');
            log.debug('Lecture native Opus indisponible', { trackId: track.id, category: metadata.failureCategory });
            return null;
        } finally {
            signal?.removeEventListener('abort', metadata.teardown);
        }
    }

    private async waitForReadableStreamReady(stream: Readable, timeoutMs: number): Promise<'ready' | 'timeout' | 'close'> {
        return new Promise((resolve) => {
            let settled = false;
            let timer: NodeJS.Timeout;

            const finish = (result: 'ready' | 'timeout' | 'close') => {
                if (settled) return;
                settled = true;
                resolve(result);
            };

            const cleanup = () => {
                stream.removeListener('readable', onReady);
                stream.removeListener('close', onClose);
                stream.removeListener('end', onClose);
                stream.removeListener('error', onClose);
            };

            const onReady = () => {
                if (stream.destroyed) {
                    onClose();
                    return;
                }
                if (stream.readableLength === 0) {
                    stream.read(0);
                    return;
                }
                clearTimeout(timer);
                cleanup();
                finish('ready');
            };
            const onClose = () => {
                if (stream.readableLength > 0 && !stream.destroyed) {
                    onReady();
                    return;
                }
                clearTimeout(timer);
                cleanup();
                finish('close');
            };

            timer = setTimeout(() => {
                cleanup();
                finish('timeout');
            }, timeoutMs);
            timer.unref?.();

            if (stream.readableLength > 0 && !stream.destroyed) {
                queueMicrotask(onReady);
                return;
            }

            stream.on('readable', onReady);
            stream.once('close', onClose);
            stream.once('end', onClose);
            stream.once('error', onClose);
            if (stream.readableEnded || stream.destroyed) queueMicrotask(onClose);
            else stream.read(0);
        });
    }

    private getNativeOpusStreamType(
        directUrl: string,
        filters: string[],
        startSeconds: number,
        targetVolume: number
    ): StreamType.WebmOpus | StreamType.OggOpus | null {
        if (filters.length > 0 || startSeconds > 0 || targetVolume !== 100) {
            return null;
        }

        const decoded = this.safeDecodeUrl(directUrl);
        if (/mime=audio\/webm/i.test(decoded) || /\.webm(?:$|[?#])/i.test(decoded)) {
            return StreamType.WebmOpus;
        }
        if (/mime=audio\/ogg/i.test(decoded) || /\.ogg(?:$|[?#])/i.test(decoded)) {
            return StreamType.OggOpus;
        }

        return null;
    }

    private canCopyDirectOpus(
        directUrl: string,
        filters: string[],
        startSeconds: number,
        targetVolume: number
    ): boolean {
        if (filters.length > 0 || startSeconds > 0 || targetVolume !== 100) {
            return false;
        }

        const decoded = this.safeDecodeUrl(directUrl);
        return /mime=audio\/(?:webm|ogg)/i.test(decoded);
    }

    private safeDecodeUrl(value: string): string {
        try {
            return decodeURIComponent(value);
        } catch {
            return value;
        }
    }

    private buildAudioFilters(startSeconds: number, sponsorSegments: SponsorSegment[]): string[] {
        const filters: string[] = [];
        const normalizedStart = Math.max(0, startSeconds);
        const shiftedSegments = this.shiftSponsorSegments(sponsorSegments, normalizedStart);
        const sponsorFilter = this.buildSponsorFilter(shiftedSegments);
        if (sponsorFilter) {
            filters.push(`aselect='${sponsorFilter}'`);
        }

        if (filters.length > 0) {
            filters.push('asetpts=N/SR/TB');
        }

        return filters;
    }

    private buildSponsorFilter(segments: SponsorSegment[]): string | null {
        const normalized = this.normalizeSponsorSegments(segments);
        if (normalized.length === 0) {
            return null;
        }

        return `not((${normalized.map((segment) => `between(t,${segment.start},${segment.end})`).join('+')}))`;
    }

    private shiftSponsorSegments(segments: SponsorSegment[], startSeconds: number): SponsorSegment[] {
        if (startSeconds <= 0) {
            return segments;
        }

        return segments
            .map((segment) => ({
                start: Math.max(0, segment.start - startSeconds),
                end: segment.end - startSeconds,
            }))
            .filter((segment) => segment.end > segment.start + 0.3);
    }

    private normalizeSponsorSegments(segments: SponsorSegment[]): SponsorSegment[] {
        const cleaned = segments
            .filter((segment) => Number.isFinite(segment.start) && Number.isFinite(segment.end))
            .map((segment) => ({
                start: Math.max(0, Number.parseFloat(segment.start.toFixed(3))),
                end: Math.max(0, Number.parseFloat(segment.end.toFixed(3))),
            }))
            .filter((segment) => segment.end > segment.start + 0.3)
            .sort((a, b) => a.start - b.start);

        const merged: SponsorSegment[] = [];
        for (const segment of cleaned) {
            const last = merged[merged.length - 1];
            if (!last || segment.start > last.end + 0.3) {
                merged.push({ ...segment });
            } else {
                last.end = Math.max(last.end, segment.end);
            }
        }

        return merged;
    }

    /**
     * Crée une ressource audio en utilisant yt-dlp + FFmpeg
     */
    private async createResourceWithYtdlp(
        guildId: string,
        track: Track,
        startSeconds: number,
        sponsorSegments: SponsorSegment[],
        targetVolume: number,
        signal?: AbortSignal
    ): Promise<AudioResource | null> {
        try {
            const includeCookies = this.hasCookieEnv();
            const primary = await this.createResourceWithYtdlpArgs(
                guildId, track, includeCookies, startSeconds, sponsorSegments, targetVolume, signal
            );
            if (primary.resource) {
                return primary.resource;
            }

            if (signal?.aborted) return null;
            if (includeCookies && this.isCookieCopyError(primary.ytdlpErrors)) {
                log.warn('yt-dlp cookies from browser failed, retrying without cookies');
                const fallback = await this.createResourceWithYtdlpArgs(
                    guildId, track, false, startSeconds, sponsorSegments, targetVolume, signal
                );
                return fallback.resource;
            }

            if (primary.ytdlpErrors) {
                log.error('Echec yt-dlp', { trackId: track.id, category: this.classifyMediaFailure(primary.ytdlpErrors) });
            }
            return null;
        } catch (error) {
            if (signal?.aborted) return null;
            log.error('Erreur lors de la creation de la ressource avec yt-dlp:', error);
            return null;
        }
    }

    private async createResourceWithYtdlpArgs(
        guildId: string,
        track: Track,
        includeCookies: boolean,
        startSeconds: number,
        sponsorSegments: SponsorSegment[],
        targetVolume = 100,
        signal?: AbortSignal
    ): Promise<{ resource: AudioResource | null; ytdlpErrors: string }> {
        log.debug(`Creation du stream avec yt-dlp (${includeCookies ? 'cookies' : 'no-cookies'})...`);
        log.trace('URL:', sanitizeUrlForLogs(track.url));

        const extraArgs = this.getYtdlpExtraArgs(includeCookies);
        const runDir = await this.createRunDirectory(guildId);
        if (signal?.aborted) {
            await this.cleanupRunDirectory(runDir);
            return { resource: null, ytdlpErrors: '' };
        }
        // Arguments yt-dlp pour extraire l'audio et l'envoyer vers stdout
        const ytdlpArgs = [
            ...extraArgs,
            '--no-warnings',
            '--no-playlist',
            '--paths', `temp:${runDir}`,
            '-f', 'bestaudio[ext=webm][acodec=opus]/bestaudio[acodec=opus]/bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio/best',
            '-o', '-', // Output vers stdout
            '--quiet',
            track.url,
        ];

        log.trace('yt-dlp args:', this.sanitizeYtdlpArgsForLogs(ytdlpArgs));

        const filteredSponsorSegments = sponsorSegments.filter((segment) => segment.end > startSeconds + 0.3);
        const filters = this.buildAudioFilters(0, filteredSponsorSegments);
        // Arguments FFmpeg pour transcoder en PCM
        const ffmpegArgs = [
            '-loglevel', 'warning',
            '-i', 'pipe:0', // Input depuis stdin (yt-dlp)
            '-vn', // Pas de video
            ...(filters.length > 0 ? ['-af', filters.join(',')] : []),
            '-f', 's16le', // Format PCM
            '-ar', '48000', // Sample rate 48kHz
            '-ac', '2', // Stereo
            'pipe:1', // Output vers stdout
        ];

        log.trace('FFmpeg args:', ffmpegArgs.join(' '));

        let producer: ChildProcess | undefined;
        let ffmpeg: ChildProcess;
        try {
            const options = { windowsHide: true, env: this.getSpawnEnv(runDir), cwd: runDir };
            producer = spawn(this.ytdlpPath, ytdlpArgs, options);
            ffmpeg = spawn(this.ffmpegPath, ffmpegArgs, options);
        } catch (error) {
            if (producer) {
                // Le second spawn peut lever avant l'événement error du premier.
                const child = producer;
                child.on('error', () => undefined);
                const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
                this.terminateProcess(child);
                await closed;
            }
            await this.cleanupRunDirectory(runDir);
            throw error;
        }
        const ytdlp = producer;

        const metadata: ResourceMetadata = {
            trackId: track.id,
            teardown: () => teardown('resource teardown requested'),
            createdAt: Date.now(),
            startSeconds,
            sourceMode: 'ytdlp',
            outputBytes: 0,
        };
        let tornDown = false;
        const teardown = (reason: string, drainAfterAudioEnd = false) => {
            if (tornDown) {
                return;
            }
            tornDown = true;
            metadata.pipelineCloseReason = reason;
            log.debug('Fermeture pipeline yt-dlp/FFmpeg', {
                trackId: track.id,
                reason,
                elapsedMs: Date.now() - metadata.createdAt,
                outputBytes: metadata.outputBytes,
            });

            try {
                ytdlp.stdout?.unpipe(ffmpeg.stdin!);
            } catch {
                // Ignore
            }

            try {
                ffmpeg.stdin?.destroy();
            } catch {
                // Ignore
            }

            try {
                ffmpeg.stdout?.destroy();
            } catch {
                // Ignore
            }

            // Both stderr readers remain flowing and bounded until child close.
            this.terminateProcess(ffmpeg, drainAfterAudioEnd);
            this.terminateProcess(ytdlp, drainAfterAudioEnd);
            void this.cleanupRunDirectory(runDir);
        };

        let pipeClosed = false;
        const handlePipeError = (label: string, error: NodeJS.ErrnoException) => {
            if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED' || error.code === 'ERR_STREAM_PREMATURE_CLOSE') {
                pipeClosed = true;
                log.trace(`${label} closed`);
                return;
            }
            log.error(`${label} error:`, error);
        };

        ytdlp.stdout?.on('error', (error) => handlePipeError('yt-dlp stdout', error as NodeJS.ErrnoException));
        ytdlp.stdout?.on('data', (data: Buffer) => runtimeTelemetry.recordMediaBytes(data.length));
        ffmpeg.stdin?.on('error', (error) => handlePipeError('FFmpeg stdin', error as NodeJS.ErrnoException));
        ffmpeg.stdout?.on('error', (error) => handlePipeError('FFmpeg stdout', error as NodeJS.ErrnoException));

        // Pipe yt-dlp stdout vers FFmpeg stdin
        ytdlp.stdout?.pipe(ffmpeg.stdin!);

        // Gérer les erreurs yt-dlp
        let ytdlpErrors = '';
        ytdlp.stderr?.on('data', (data) => {
            ytdlpErrors = this.appendBoundedOutput(ytdlpErrors, data);
        });

        ytdlp.on('error', (error) => {
            log.error('Erreur de processus yt-dlp:', error);
            teardown('yt-dlp process error');
        });

        ytdlp.on('spawn', () => {
            log.debug('yt-dlp démarré avec succès, PID:', ytdlp.pid);
        });

        ytdlp.on('close', (code) => {
            if (code === 0) {
                log.debug('yt-dlp terminé normalement');
            } else if (code !== null) {
                log.warn(`yt-dlp terminé avec code: ${code}`);
                if (ytdlpErrors) {
                    metadata.failureCategory = this.classifyMediaFailure(ytdlpErrors);
                    log.error('Echec du flux yt-dlp', { trackId: track.id, category: metadata.failureCategory });
                    const hint = this.getYtdlpHint(ytdlpErrors);
                    if (hint) {
                        log.warn(hint);
                    }
                }
                teardown(`yt-dlp exited with code ${code}`);
            }
        });

        // Gérer les erreurs FFmpeg
        let ffmpegErrors = '';
        ffmpeg.stderr?.on('data', (data) => {
            const message = data.toString();
            ffmpegErrors = this.appendBoundedOutput(ffmpegErrors, message);

            const lower = message.toLowerCase();
            const suppressed =
                lower.includes('error writing trailer') ||
                lower.includes('error muxing a packet') ||
                lower.includes('error closing file') ||
                lower.includes('error submitting a packet to the muxer') ||
                (pipeClosed && lower.includes('invalid argument'));

            if (suppressed) {
                log.trace('[FFmpeg] Erreur de fermeture du pipe', { category: this.classifyMediaFailure(message) });
                return;
            }

            if (message.includes('Stream') || message.includes('Output')) {
                log.trace('[FFmpeg] Diagnostic de flux', { category: this.classifyMediaFailure(message) });
            }

            if (lower.includes('error') || lower.includes('failed')) {
                log.error('[FFmpeg Error]', { trackId: track.id, category: this.classifyMediaFailure(message) });
            }
        });

        ffmpeg.on('error', (error) => {
            log.error('Erreur de processus FFmpeg:', error);
            teardown('ffmpeg process error');
        });

        ffmpeg.on('spawn', () => {
            log.debug('FFmpeg démarré avec succès, PID:', ffmpeg.pid);
        });
        ffmpeg.on('close', (code) => {
            metadata.processExitCode = code;
            if (code === 0) {
                log.debug('FFmpeg termine normalement');
            } else if (code !== null) {
                if (pipeClosed) {
                    log.trace(`FFmpeg termine apres fermeture du pipe: ${code}`);
                } else {
                    log.warn(`FFmpeg termine avec code: ${code}`);
                    if (ffmpegErrors) {
                        metadata.failureCategory = this.classifyMediaFailure(ffmpegErrors);
                        log.warn('Echec du transcodage FFmpeg', {
                            trackId: track.id,
                            category: metadata.failureCategory,
                            outputBytes: metadata.outputBytes,
                            closeReason: metadata.pipelineCloseReason ?? 'process_exit',
                        });
                    }
                }
            }
            teardown(`ffmpeg closed (${code ?? 'null'})`);
        });

        // Créer la ressource audio à partir du stdout de FFmpeg
        if (!ffmpeg.stdout) {
            log.error('FFmpeg stdout non disponible');
            teardown('ffmpeg stdout unavailable');
            return { resource: null, ytdlpErrors };
        }

        const stdout = ffmpeg.stdout as Readable;
        stdout.on('data', (data: Buffer) => { metadata.outputBytes! += data.length; });
        const stream = startSeconds > 0 ? this.createSkipStream(stdout, startSeconds) : stdout;
        stdout.once('close', () => teardown('audio stream closed'));
        stdout.once('end', () => teardown('audio stream ended', true));
        stdout.once('error', () => teardown('audio stream error'));
        if (stream !== stdout) {
            stream.once('close', () => teardown('audio stream closed'));
            stream.once('end', () => teardown('audio stream ended', true));
            stream.once('error', () => teardown('audio stream error'));
        }

        const resource = this.createPcmResource(stream, metadata, this.crossfadeSecondsByGuild.get(guildId) ?? 0, targetVolume);

        const onAbort = () => this.teardownResource(resource);
        signal?.addEventListener('abort', onAbort, { once: true });
        const readyState = await this.waitForStreamReady(resource.playStream, ytdlp, ffmpeg, this.streamReadyWaitMs)
            .finally(() => signal?.removeEventListener('abort', onAbort));
        if (readyState === 'ytdlp-close' || readyState === 'ffmpeg-close') {
            log.warn(`yt-dlp stream ended before start (${readyState})`);
            teardown(`stream ended before ready (${readyState})`);
            return { resource: null, ytdlpErrors };
        }
        if (readyState === 'timeout') {
            log.debug('yt-dlp stream readiness timeout, continuing');
        }

        log.debug('AudioResource créée avec succès');
        return { resource, ytdlpErrors };
    }

    private createSkipStream(source: Readable, startSeconds: number): Readable {
        const bytesPerSecond = 48000 * 2 * 2;
        let remaining = Math.max(0, Math.floor(startSeconds * bytesPerSecond));

        const dropper = new Transform({
            transform(chunk, _encoding, callback) {
                if (remaining <= 0) {
                    this.push(chunk);
                    callback();
                    return;
                }

                if (chunk.length <= remaining) {
                    remaining -= chunk.length;
                    callback();
                    return;
                }

                const slice = chunk.subarray(remaining);
                remaining = 0;
                this.push(slice);
                callback();
            },
        });

        source.pipe(dropper);
        return dropper;
    }

    async warmTrack(guildId: string, track: Pick<Track, 'id' | 'url' | 'title'>): Promise<void> {
        const cacheKey = this.getScopedTrackKey(guildId, track.id);
        const existing = this.warmTracks.get(cacheKey);
        if (existing) {
            if (this.isWarmEntryExpired(existing)) {
                this.warmTracks.delete(cacheKey);
            } else {
                return;
            }
        }

        const pending = this.warmupInFlight.get(cacheKey);
        if (pending && !this.warmupAbortControllers.get(cacheKey)?.signal.aborted) {
            await pending;
            return;
        }

        const superseded = this.abortGuildWarmups(guildId);

        // Enregistrer aussi une préparation en attente de fermeture de la précédente.
        // Une annulation ou une demande identique doit pouvoir la trouver immédiatement.
        const controller = new AbortController();
        this.warmupAbortControllers.set(cacheKey, controller);
        const isCurrent = (): boolean =>
            !controller.signal.aborted &&
            this.warmupAbortControllers.get(cacheKey) === controller;

        let warmup!: Promise<void>;
        warmup = (async () => {
            if (superseded.length > 0) await Promise.allSettled(superseded);
            if (!isCurrent()) return;
            const startedAt = Date.now();
            await this.withWarmupSlot(controller.signal, async () => {
                if (!isCurrent()) return;
                const includeCookies = this.hasCookieEnv();
                let streamResult = await this.fetchDirectStreamUrl(
                    guildId,
                    track.url,
                    includeCookies,
                    15_000,
                    controller.signal
                )
                    .catch(() => ({ url: null, ytdlpErrors: '' }));
                if (
                    isCurrent() &&
                    !streamResult.url &&
                    includeCookies &&
                    this.isCookieCopyError(streamResult.ytdlpErrors)
                ) {
                    streamResult = await this.fetchDirectStreamUrl(
                        guildId,
                        track.url,
                        false,
                        15_000,
                        controller.signal
                    ).catch(() => ({ url: null, ytdlpErrors: '' }));
                }
                if (!isCurrent()) return;

                const directUrl = streamResult.url;
                const existingCache = this.cache.get(cacheKey);
                this.cache.set(cacheKey, {
                    guildId,
                    trackId: track.id,
                    resource: null,
                    streamUrl: directUrl ?? existingCache?.streamUrl ?? track.url,
                    streamError: directUrl ? undefined : streamResult.ytdlpErrors || existingCache?.streamError,
                    streamErrorAt: directUrl ? undefined : streamResult.ytdlpErrors ? Date.now() : existingCache?.streamErrorAt,
                    timestamp: Date.now(),
                });

                const now = Date.now();
                this.warmTracks.set(cacheKey, {
                    warmedAt: now,
                    expiresAt: now + this.warmResourceTtlMs,
                });
                log.debug(
                    `Warmup metadata prêt pour ${track.title} (${Date.now() - startedAt}ms, directUrl=${directUrl ? 'yes' : 'no'})`
                );
            });
        })()
            .catch((error) => {
                log.trace(`Warmup échoué pour ${track.title}`, error);
            })
            .finally(() => {
                if (this.warmupInFlight.get(cacheKey) === warmup) {
                    this.warmupInFlight.delete(cacheKey);
                }
                if (this.warmupAbortControllers.get(cacheKey) === controller) {
                    this.warmupAbortControllers.delete(cacheKey);
                }
            });

        this.warmupInFlight.set(cacheKey, warmup);
        await warmup;
    }

    private async fetchDirectStreamUrl(
        guildId: string,
        url: string,
        includeCookies: boolean,
        timeoutMs: number,
        signal?: AbortSignal
    ): Promise<{ url: string | null; ytdlpErrors: string }> {
        if (signal?.aborted) {
            return { url: null, ytdlpErrors: 'Warmup annulé' };
        }
        const runDir = await this.createRunDirectory(guildId);
        if (signal?.aborted) {
            await this.cleanupRunDirectory(runDir);
            return { url: null, ytdlpErrors: 'Warmup annulé' };
        }
        const extraArgs = this.getYtdlpExtraArgs(includeCookies);
        const ytdlpArgs = [
            ...extraArgs,
            '--no-warnings',
            '--no-playlist',
            '--paths', `temp:${runDir}`,
            '-f', 'bestaudio[ext=webm][acodec=opus]/bestaudio[acodec=opus]/bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio/best',
            '--get-url',
            url,
        ];

        return new Promise<{ url: string | null; ytdlpErrors: string }>((resolve) => {
            let stdout = '';
            let stderr = '';
            let settled = false;
            let requestedResult: { url: string | null; errors: string } | null = null;
            let timer: NodeJS.Timeout | undefined;

            const ytdlp = spawn(this.ytdlpPath, ytdlpArgs, {
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
                env: this.getSpawnEnv(runDir),
                cwd: runDir,
            });

            const finish = (resultUrl: string | null, errors: string = stderr) => {
                if (settled) {
                    return;
                }
                settled = true;
                if (timer) clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                resolve({ url: resultUrl, ytdlpErrors: errors });
            };

            const terminateWith = (resultUrl: string | null, errors: string): void => {
                if (requestedResult || settled) return;
                requestedResult = { url: resultUrl, errors };
                this.terminateProcess(ytdlp);
                ytdlp.stdout?.resume();
                ytdlp.stderr?.resume();
            };

            timer = setTimeout(() => {
                terminateWith(null, stderr || `yt-dlp get-url timeout after ${timeoutMs}ms`);
            }, timeoutMs);
            timer.unref?.();

            const onAbort = (): void => {
                terminateWith(null, 'Warmup annulé');
            };
            signal?.addEventListener('abort', onAbort, { once: true });

            ytdlp.stdout?.on('data', (data) => {
                if (settled || requestedResult) return;
                if (Buffer.byteLength(stdout, 'utf8') + Buffer.byteLength(data) > this.maxProcessOutputBytes) {
                    terminateWith(null, 'yt-dlp get-url output exceeded limit');
                    return;
                }
                stdout += data.toString();
                const directUrl = this.findDirectStreamUrl(stdout);
                if (directUrl) {
                    terminateWith(directUrl, stderr);
                }
            });

            ytdlp.stderr?.on('data', (data) => {
                stderr = this.appendBoundedOutput(stderr, data);
            });

            ytdlp.on('error', (error) => {
                finish(null, `${stderr}\n${error.message}`.trim());
            });

            ytdlp.on('close', (code) => {
                if (requestedResult) {
                    finish(requestedResult.url, requestedResult.errors);
                    return;
                }
                if (code !== 0) {
                    finish(null, stderr);
                    return;
                }

                const directUrl = this.findDirectStreamUrl(stdout, true);
                finish(directUrl ?? null, stderr);
            });
        }).finally(() => this.cleanupRunDirectory(runDir));
    }

    private findDirectStreamUrl(output: string, processEnded = false): string | null {
        // A pipe chunk is not a line. Signed URLs can span chunks, including after
        // a syntactically valid host/path: never terminate yt-dlp with a partial URL.
        const lines = output.split(/\r?\n/);
        if (!processEnded) lines.pop();
        return lines
            .map((line) => line.trim())
            .find((line) => this.isLikelyDirectStreamUrl(line)) ?? null;
    }

    isTrackWarm(guildId: string, trackId: string): boolean {
        const cacheKey = this.getScopedTrackKey(guildId, trackId);
        const entry = this.warmTracks.get(cacheKey);
        if (!entry) {
            return false;
        }

        if (this.isWarmEntryExpired(entry)) {
            this.warmTracks.delete(cacheKey);
            return false;
        }

        return true;
    }

    clearWarmResource(guildId: string, trackId: string): void {
        const cacheKey = this.getScopedTrackKey(guildId, trackId);
        this.warmupAbortControllers.get(cacheKey)?.abort();
        this.warmTracks.delete(cacheKey);
    }

    private abortGuildWarmups(guildId: string): Promise<void>[] {
        const prefix = `${guildId}:`;
        const pending: Promise<void>[] = [];
        for (const [key, controller] of this.warmupAbortControllers) {
            if (!key.startsWith(prefix)) continue;
            const operation = this.warmupInFlight.get(key);
            if (operation) pending.push(operation);
            controller.abort();
        }
        return pending;
    }

    async cancelGuildWarmups(guildId: string): Promise<void> {
        const prefix = `${guildId}:`;
        for (const key of this.warmTracks.keys()) {
            if (key.startsWith(prefix)) this.warmTracks.delete(key);
        }
        // Dès le premier await, ces clés peuvent appartenir à une autre session.
        await Promise.allSettled(this.abortGuildWarmups(guildId));
    }

    private async withWarmupSlot(signal: AbortSignal, operation: () => Promise<void>): Promise<void> {
        const acquired = await this.acquireWarmupSlot(signal);
        if (!acquired) return;
        try {
            await operation();
        } finally {
            this.releaseWarmupSlot();
        }
    }

    private acquireWarmupSlot(signal: AbortSignal): Promise<boolean> {
        if (signal.aborted) return Promise.resolve(false);
        if (this.activeWarmupSlots < this.maxConcurrentWarmups) {
            this.activeWarmupSlots += 1;
            return Promise.resolve(true);
        }
        return new Promise<boolean>((resolve) => {
            const waiter: WarmupSlotWaiter = {
                resolve,
                signal,
                onAbort: () => {
                    const index = this.warmupSlotWaiters.indexOf(waiter);
                    if (index >= 0) this.warmupSlotWaiters.splice(index, 1);
                    resolve(false);
                },
            };
            signal.addEventListener('abort', waiter.onAbort, { once: true });
            this.warmupSlotWaiters.push(waiter);
        });
    }

    private releaseWarmupSlot(): void {
        this.activeWarmupSlots = Math.max(0, this.activeWarmupSlots - 1);
        while (this.warmupSlotWaiters.length > 0) {
            const waiter = this.warmupSlotWaiters.shift()!;
            waiter.signal.removeEventListener('abort', waiter.onAbort);
            if (waiter.signal.aborted) {
                waiter.resolve(false);
                continue;
            }
            this.activeWarmupSlots += 1;
            waiter.resolve(true);
            break;
        }
    }

    teardownResource(resource: AudioResource | null | undefined): void {
        if (!resource) {
            return;
        }

        const metadata = resource.metadata as Partial<ResourceMetadata> | undefined;
        if (metadata && typeof metadata.teardown === 'function') {
            try {
                metadata.teardown();
            } catch (error) {
                log.trace('Erreur lors du teardown explicite de la ressource', error);
            }
        }
    }

    private isWarmEntryExpired(entry: WarmResourceEntry): boolean {
        return Date.now() > entry.expiresAt;
    }

    private async fetchYtdlpInfo(
        guildId: string,
        url: string,
        includeCookies: boolean
    ): Promise<{ info: any | null; ytdlpErrors: string }> {
        const runDir = await this.createRunDirectory(guildId);
        const extraArgs = this.getYtdlpExtraArgs(includeCookies);
        const ytdlpArgs = [
            ...extraArgs,
            '--no-warnings',
            '--no-playlist',
            '--paths', `temp:${runDir}`,
            '--skip-download',
            '-f', 'bestaudio[ext=webm][acodec=opus]/bestaudio[acodec=opus]/bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio/best',
            '--dump-single-json',
            url,
        ];

        return new Promise<{ info: any | null; ytdlpErrors: string }>((resolve) => {
            let stdout = '';
            let stderr = '';
            let settled = false;

            const ytdlp = spawn(this.ytdlpPath, ytdlpArgs, {
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
                env: this.getSpawnEnv(runDir),
                cwd: runDir,
            });

            const finish = (info: any | null, errors = stderr) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve({ info, ytdlpErrors: errors });
            };

            const timer = setTimeout(() => {
                this.terminateProcess(ytdlp);
                finish(null, stderr || `yt-dlp info timeout after ${config.audio.ytDlpTimeoutMs}ms`);
            }, config.audio.ytDlpTimeoutMs);
            timer.unref?.();

            ytdlp.stdout?.on('data', (data) => {
                if (Buffer.byteLength(stdout) + data.length > this.maxMetadataOutputBytes) {
                    this.terminateProcess(ytdlp);
                    finish(null, 'yt-dlp metadata output exceeded limit');
                    return;
                }
                stdout += data.toString();
            });

            ytdlp.stderr?.on('data', (data) => {
                stderr = this.appendBoundedOutput(stderr, data);
            });

            ytdlp.on('error', (error) => {
                log.error('yt-dlp info error:', error);
                finish(null, `${stderr}\n${error.message}`.trim());
            });

            ytdlp.on('close', (code) => {
                if (code !== 0) {
                    if (stderr) {
                        log.trace('yt-dlp info errors:', { category: this.classifyMediaFailure(stderr) });
                    }
                    finish(null);
                    return;
                }

                const payload = stdout.trim();
                if (!payload) {
                    finish(null);
                    return;
                }

                try {
                    const info = JSON.parse(payload);
                    finish(info);
                } catch (error) {
                    log.warn('Impossible de parser les infos yt-dlp');
                    finish(null);
                }
            });
        }).finally(() => this.cleanupRunDirectory(runDir));
    }

    private extractAudioBitrateKbps(info: any): number | null {
        const direct = this.normalizeBitrate(info?.abr ?? info?.tbr ?? info?.audio_bitrate);
        if (direct) {
            return direct;
        }

        const formats = Array.isArray(info?.formats) ? info.formats : [];
        const audioFormats = formats.filter((format: any) =>
            format &&
            format.acodec &&
            format.acodec !== 'none' &&
            (format.vcodec === 'none' || !format.vcodec)
        );

        let best: number | null = null;
        for (const format of audioFormats) {
            const value = this.normalizeBitrate(format.abr ?? format.tbr ?? format.audio_bitrate);
            if (value && (best === null || value > best)) {
                best = value;
            }
        }

        return best;
    }

    private extractBestAudioUrl(info: any): string | null {
        const topLevel = typeof info?.url === 'string' ? info.url : null;
        if (topLevel && this.isLikelyDirectStreamUrl(topLevel)) {
            return topLevel;
        }

        const requested = Array.isArray(info?.requested_downloads) ? info.requested_downloads : [];
        for (const item of requested) {
            if (typeof item?.url === 'string' && this.isLikelyDirectStreamUrl(item.url)) {
                return item.url;
            }
        }

        const formats = Array.isArray(info?.formats) ? info.formats : [];
        const audioFormats = formats
            .filter((format: any) =>
                format &&
                typeof format.url === 'string' &&
                format.acodec &&
                format.acodec !== 'none' &&
                (format.vcodec === 'none' || !format.vcodec)
            )
            .sort((a: any, b: any) => {
                const aBitrate = this.normalizeBitrate(a.abr ?? a.tbr ?? a.audio_bitrate) ?? 0;
                const bBitrate = this.normalizeBitrate(b.abr ?? b.tbr ?? b.audio_bitrate) ?? 0;
                return bBitrate - aBitrate;
            });

        const best = audioFormats.find((format: any) => this.isLikelyDirectStreamUrl(format.url));
        return best?.url ?? null;
    }

    private normalizeBitrate(value: unknown): number | null {
        if (typeof value === 'number' && Number.isFinite(value)) {
            return Math.round(value);
        }
        if (typeof value === 'string') {
            const parsed = Number.parseFloat(value);
            if (Number.isFinite(parsed)) {
                return Math.round(parsed);
            }
        }
        return null;
    }


    /**
     * Pré-charge les prochaines pistes (avec yt-dlp, on vérifie juste que les URLs sont valides)
     */
    async preloadTracks(guildId: string, tracks: Track[]): Promise<void> {
        if (this.preloadingGuilds.has(guildId)) {
            log.trace(`Pré-chargement déjà en cours (${guildId}), ignoré`);
            return;
        }

        this.preloadingGuilds.add(guildId);
        try {
            const toPreload = tracks.slice(0, config.audio.cacheAhead);
            log.debug(`Pré-vérification de ${toPreload.length} piste(s)...`);
            mediaCacheManager.preloadTracks(toPreload, guildId);

            for (const track of toPreload) {
                const cacheKey = this.getScopedTrackKey(guildId, track.id);
                if (this.cache.has(cacheKey)) {
                    log.trace(`Déjà vérifié: ${track.title}`);
                    continue;
                }

                try {
                    log.trace(`Pré-vérification: ${track.title}`);

                    // Avec yt-dlp, on met juste en cache l'ID pour savoir qu'on l'a vérifié
                    this.cache.set(cacheKey, {
                        guildId,
                        trackId: track.id,
                        resource: null,
                        streamUrl: track.url,
                        timestamp: Date.now(),
                    });
                } catch (error) {
                    log.error('Erreur de pré-vérification audio');
                }
            }
        } finally {
            this.preloadingGuilds.delete(guildId);
        }
        log.debug('Pré-vérification terminée');
    }

    /**
     * Nettoie le cache périodiquement
     */
    private startCacheCleanup(): void {
        const timer = setInterval(() => {
            const now = Date.now();
            const maxAge = 30 * 60 * 1000; // 30 minutes
            let cleaned = 0;
            let warmCleaned = 0;

            for (const [trackId, entry] of this.cache.entries()) {
                if (now - entry.timestamp > maxAge) {
                    this.cache.delete(trackId);
                    cleaned++;
                }
            }

            for (const [trackId, entry] of this.warmTracks.entries()) {
                if (now > entry.expiresAt) {
                    this.warmTracks.delete(trackId);
                    warmCleaned++;
                }
            }

            if (cleaned > 0) {
                log.debug(`Nettoyage du cache: ${cleaned} entrée(s) supprimée(s)`);
            }
            if (warmCleaned > 0) {
                log.debug(`Nettoyage warmup: ${warmCleaned} entrée(s) supprimée(s)`);
            }
            void this.cleanupAllStaleTemp();
        }, 5 * 60 * 1000); // Vérifier toutes les 5 minutes
        timer.unref();
    }

    /**
     * Supprime une entrée du cache
     */
    /** Écarte l'URL directe d'une piste pour ses prochaines lectures dans cette guilde. */
    markDirectStreamUnreliable(guildId: string, trackId: string): void {
        this.unreliableDirectStreams.add(this.getScopedTrackKey(guildId, trackId));
    }

    clearFromCache(guildId: string, trackId: string): void {
        const cacheKey = this.getScopedTrackKey(guildId, trackId);
        this.unreliableDirectStreams.delete(cacheKey);
        if (this.cache.delete(cacheKey)) {
            log.trace(`Supprimé du cache: ${cacheKey}`);
        }
        this.clearWarmResource(guildId, trackId);
    }

    /**
     * Vide tout le cache
     */
    clearCache(): void {
        const size = this.cache.size;
        const warmSize = this.warmTracks.size;
        const inFlightSize = this.warmupInFlight.size;
        this.cache.clear();
        this.warmTracks.clear();
        for (const controller of this.warmupAbortControllers.values()) controller.abort();
        this.warmupInFlight.clear();
        this.warmupAbortControllers.clear();
        this.preloadingGuilds.clear();
        this.lastSourceModeByGuild.clear();
        mediaCacheManager.clearAll();
        log.info(`Cache vidé: ${size} entrée(s) supprimée(s), warmup vidé: ${warmSize}, warmup in-flight: ${inFlightSize}`);
    }

    /**
     * Obtient la taille du cache
     */
    getCacheSize(): number {
        return this.cache.size;
    }
}

export const audioWrapper = new AudioWrapper();
