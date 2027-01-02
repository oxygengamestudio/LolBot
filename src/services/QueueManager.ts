import {
    joinVoiceChannel,
    createAudioPlayer,
    AudioPlayerStatus,
    VoiceConnectionStatus,
    entersState,
    VoiceConnection,
    NoSubscriberBehavior,
    VoiceConnectionState,
    AudioPlayerState,
    AudioPlayerPlayingState,
    AudioResource,
} from '@discordjs/voice';
import type { VoiceChannel, StageChannel, TextChannel, VoiceState } from 'discord.js';
import { EventEmitter } from 'events';
import { randomUUID } from 'node:crypto';
import type { GuildQueue, PauseReason, PlaybackStatus, Track } from '../types/index.js';
import { audioWrapper } from '../audio/AudioWrapper.js';
import { mediaCacheManager } from '../audio/MediaCacheManager.js';
import { guildSettingsManager } from './GuildSettingsManager.js';
import { config } from '../config.js';
import { logger } from '../utils/Logger.js';
import { runtimeTelemetry } from './RuntimeTelemetry.js';
import { incidentJournal } from './IncidentJournal.js';
import { applyPlaybackTransition, canBeginPlayback, createGuildRuntime, isPlaybackActive, type GuildRuntime } from './GuildPlayback.js';

const log = logger.createModuleLogger('QueueManager');

export type PlaybackStartFailureCode =
    | 'queue_missing'
    | 'voice_join_failed'
    | 'resource_failed'
    | 'player_unavailable'
    | 'start_timeout'
    | 'cancelled';

export type PlaybackStartResult =
    | { status: 'started'; track: Track }
    | { status: 'queue_empty' }
    | {
        status: 'failed';
        code: PlaybackStartFailureCode;
        retryable: boolean;
        track?: Track;
        /** La piste demandée a échoué, une autre a atteint Playing dans la même transition. */
        continuedWith?: Track;
    };

type PlaybackRecoveryContext = {
    signal: AbortSignal;
    transitionNonce: number;
    track: Track | null;
};

class QueueManager extends EventEmitter {
    private queues: Map<string, GuildQueue> = new Map();
    /** Tout l'état d'exécution d'une guilde au même endroit (voir GuildPlayback.ts). */
    private runtimes: Map<string, GuildRuntime> = new Map();
    private commandSequence = 0;
    private readonly voiceMoves = new WeakMap<GuildQueue, {
        target: GuildQueue['voiceChannel']; connection: VoiceConnection; confirm: (accepted: boolean) => void;
    }>();
    private readonly voiceMoveTimeoutMs = 10_000;
    // /stop et /skip renouvellent la session de lecture mais conservent la connexion.
    private readonly voiceLifetimes = new WeakMap<GuildQueue, AbortController>();
    private cacheSweepPending = false;
    private readonly playbackStartTimeoutMs = 15_000;
    private readonly voiceRecoveryWaitMs = 5_000;
    private readonly bufferingTimeoutMs = 10_000;
    private readonly crossfadePrepareAttempts = 4;
    private readonly crossfadeRetryDelayMs = 1_500;
    private readonly voiceDebugLogs = ['1', 'true', 'yes', 'on'].includes(
        (process.env.VOICE_DEBUG_LOGS ?? '').toLowerCase()
    );

    constructor() {
        super();
        log.info('QueueManager initialisé');
    }

    private runtime(guildId: string): GuildRuntime {
        let runtime = this.runtimes.get(guildId);
        if (!runtime) {
            runtime = createGuildRuntime();
            this.runtimes.set(guildId, runtime);
        }
        return runtime;
    }

    /** Seul point d'écriture de `queue.playback`. */
    private setPlayback(queue: GuildQueue, next: PlaybackStatus, pauseReason: PauseReason = 'user'): void {
        const { previous, expected } = applyPlaybackTransition(queue, next, pauseReason);
        if (!expected) {
            log.warn(`Transition de lecture inattendue: ${previous} -> ${next}`, { guildId: queue.guildId });
        } else if (previous !== next) {
            log.debug(`Lecture: ${previous} -> ${next}`);
        }
        if (next !== 'starting' && this.queues.get(queue.guildId) === queue) {
            this.runtime(queue.guildId).startingTrack = null;
        }
    }

    private markStarting(queue: GuildQueue, track: Track): void {
        this.setPlayback(queue, 'starting');
        this.runtime(queue.guildId).startingTrack = track;
    }

    /**
     * Repasse en `idle` si ce démarrage est encore celui en cours. S'il a été
     * annulé (stop, skip, reconnexion), l'annuleur a déjà fixé l'état.
     */
    private abandonStart(queue: GuildQueue, track: Track): void {
        if (
            this.queues.get(queue.guildId) === queue &&
            queue.playback === 'starting' &&
            this.runtime(queue.guildId).startingTrack === track
        ) {
            this.setPlayback(queue, 'idle');
        }
    }

    /**
     * Obtient ou crée une file d'attente pour un serveur
     */
    getQueue(guildId: string): GuildQueue | undefined {
        return this.queues.get(guildId);
    }

    getCommandEpoch(guildId: string): number {
        return this.runtimes.get(guildId)?.commandEpoch ?? 0;
    }

    /** Ordre d'arrivée, indépendant des délais de réponse de Discord et de l'horloge. */
    nextCommandOrder(): number {
        return ++this.commandSequence;
    }

    /**
     * Crée une nouvelle file d'attente pour un serveur
     */
    createQueue(
        guildId: string,
        textChannel: TextChannel,
        voiceChannel: VoiceChannel | StageChannel
    ): GuildQueue {
        log.debug(`Création de queue pour guild: ${guildId}`);
        log.trace(`TextChannel: ${textChannel.name} (${textChannel.id})`);
        log.trace(`VoiceChannel: ${voiceChannel.name} (${voiceChannel.id})`);

        const existingQueue = this.queues.get(guildId);
        if (existingQueue) {
            log.debug('Queue existante trouvée, réutilisation');
            return existingQueue;
        }

        const queue: GuildQueue = {
            guildId,
            textChannel,
            voiceChannel,
            connection: null,
            player: null,
            tracks: [],
            currentTrack: null,
            playback: 'idle',
            pauseReason: null,
            volume: 100,
            nowPlayingMessage: null,
            lyricsMessages: [],
            lyricsTrackId: null,
            startedAt: null,
            pausedAt: null,
            totalPausedTime: 0,
            isReconnecting: false,
            reconnectAttempts: 0,
            shouldKeepConnection: false,
            isManualDisconnect: false,
            lastStartMetrics: null,
        };

        this.beginQueueSession(guildId);
        this.queues.set(guildId, queue);
        log.debug('File créée');
        return queue;
    }

    /**
     * Supprime la file d'attente d'un serveur
     */
    deleteQueue(guildId: string, manualDisconnect = false, options: { preserveRecovery?: boolean; order?: number } = {}): void {
        log.debug(`Suppression de queue pour guild: ${guildId}`);
        const queue = this.queues.get(guildId);
        this.stopVoiceChannelMonitor(guildId);
        this.clearBufferingWatchdog(guildId);
        this.invalidateQueueSession(guildId);
        if (queue) {
            // L'adaptateur peut échouer avant d'émettre Destroyed.
            this.voiceLifetimes.get(queue)?.abort();
            // Une fin naturelle ne doit pas annuler un /play encore en recherche.
            if (manualDisconnect) this.runtime(guildId).commandEpoch = options.order ?? this.nextCommandOrder();
            this.emit('queueDisconnecting', queue, manualDisconnect, options.preserveRecovery === true);
            queue.isManualDisconnect = manualDisconnect;
            queue.isReconnecting = false;
            queue.reconnectAttempts = 0;
            this.teardownActiveResource(guildId);
            this.clearTrackRecovery(guildId);
            this.runtime(guildId).pendingStart = null;
            this.clearGuildWarmup(guildId);

            // Nettoyer les ressources
            if (queue.player) {
                log.trace('Arrêt du player');
                this.setPlayback(queue, 'stopping');
                queue.player.stop(true);
            }
            if (queue.connection && queue.connection.state.status !== 'destroyed') {
                log.trace('Destruction de la connexion vocale');
                try {
                    this.markIntentionalConnectionDestroy(guildId, queue.connection);
                    queue.connection.destroy();
                } catch (error) {
                    log.trace('Connexion déjà détruite');
                }
            }
            this.clearLyrics(queue);
            this.queues.delete(guildId);
            this.emit('queueDeleted', guildId, queue);
            log.debug('File supprimée');
            this.runtime(guildId).intentionalConnectionDestroy.clear();
            this.runtime(guildId).lastTrackEnd = null;
            this.runtime(guildId).transitionLock = null;
            this.runtime(guildId).connectionAttempt = null;
            this.runtime(guildId).reconnectAttempt = null;
            void audioWrapper.cleanupGuildTemp(guildId);
            this.pruneCache();
        } else {
            log.warn(`Tentative de suppression d'une queue inexistante: ${guildId}`);
        }
    }

    /**
     * Rejoint un canal vocal et configure le lecteur audio
     */
    async joinChannel(queue: GuildQueue): Promise<VoiceConnection | null> {
        if (this.queues.get(queue.guildId) !== queue || queue.isManualDisconnect) return null;
        const existingAttempt = this.runtime(queue.guildId).connectionAttempt;
        if (existingAttempt) {
            log.debug(`Connexion vocale déjà en cours pour guild: ${queue.guildId}`);
            return existingAttempt;
        }

        const attempt = this.joinChannelInternal(queue);
        this.runtime(queue.guildId).connectionAttempt = attempt;
        try {
            return await attempt;
        } finally {
            if (this.runtime(queue.guildId).connectionAttempt === attempt) {
                this.runtime(queue.guildId).connectionAttempt = null;
            }
        }
    }

    private async joinChannelInternal(queue: GuildQueue): Promise<VoiceConnection | null> {
        log.info('Tentative de connexion au canal vocal');
        log.debug('Paramètres de connexion:', {
            channelId: queue.voiceChannel.id,
            guildId: queue.guildId,
            selfDeaf: true,
        });

        this.ensurePlayer(queue);

        const maxAttempts = queue.isReconnecting ? 1 : 3;
        const readyTimeoutMs = queue.isReconnecting ? 5_000 : 10_000;
        let lastError: unknown = null;

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            if (this.queues.get(queue.guildId) !== queue) {
                log.trace('Connexion vocale abandonnée: queue remplacée ou supprimée');
                return null;
            }

            if (queue.connection && queue.connection.state.status !== VoiceConnectionStatus.Destroyed) {
                this.destroyConnection(queue.guildId, queue.connection);
                queue.connection = null;
            }

            let connection: VoiceConnection | null = null;
            let lifetime: AbortSignal | undefined;
            const isCurrent = () => !lifetime?.aborted && this.queues.get(queue.guildId) === queue &&
                !queue.isManualDisconnect && queue.connection === connection;
            try {
                log.trace(`Appel de joinVoiceChannel (tentative ${attempt}/${maxAttempts})...`);
                const joinOptions: Parameters<typeof joinVoiceChannel>[0] & { daveEncryption?: boolean } = {
                    channelId: queue.voiceChannel.id,
                    guildId: queue.guildId,
                    adapterCreator: queue.voiceChannel.guild.voiceAdapterCreator,
                    debug: true,
                    daveEncryption: true,
                    selfDeaf: true,
                };
                connection = joinVoiceChannel(joinOptions);

                queue.connection = connection;
                if (connection.state.status === VoiceConnectionStatus.Destroyed) {
                    throw new Error('Connexion détruite pendant la création');
                }
                lifetime = this.attachConnectionListeners(queue, connection);
                log.debug(`Connexion créée, état actuel: ${connection.state.status}`);
                log.trace(`Attente de l'état Ready (timeout: ${readyTimeoutMs}ms)...`);

                if (isCurrent()) await this.waitForVoiceReady(connection, lifetime, readyTimeoutMs);

                if (!isCurrent()) {
                    // La bibliothèque peut avoir réutilisé la connexion pour une autre file.
                    if (this.queues.get(queue.guildId)?.connection !== connection) this.destroyConnection(queue.guildId, connection);
                    return null;
                }

                if (queue.player) {
                    const subscription = connection.subscribe(queue.player);
                    if (subscription) {
                        log.debug('Subscription créée avec succès');
                    } else {
                        throw new Error('Échec de la création de la subscription audio');
                    }
                }

                this.startVoiceChannelMonitor(queue);
                queue.shouldKeepConnection = true;
                queue.isManualDisconnect = false;
                queue.isReconnecting = false;
                queue.reconnectAttempts = 0;
                log.info(`Connexion vocale établie avec succès en ${attempt} tentative(s)!`);
                return connection;
            } catch (error) {
                lastError = error;
                const activeConnection = queue.connection;
                if (!isCurrent()) {
                    return null;
                }
                log.warn(`Echec de connexion vocale (tentative ${attempt}/${maxAttempts})`, {
                    status: activeConnection?.state.status ?? 'none',
                    message: (error as Error)?.message ?? String(error),
                });
                if (activeConnection) {
                    this.destroyConnection(queue.guildId, activeConnection);
                }
                queue.connection = null;

                if (attempt < maxAttempts) {
                    await new Promise((resolve) => setTimeout(resolve, 750));
                }
            }
        }

        log.error('Impossible de rejoindre le canal vocal apres retries', lastError);
        return null;
    }

    /**
     * Surveille le canal vocal pour détecter quand il est vide
     */
    private startVoiceChannelMonitor(queue: GuildQueue): void {
        this.stopVoiceChannelMonitor(queue.guildId);
        const timer = setTimeout(() => {
            void this.evaluateVoiceChannel(queue.guildId).catch((error) => {
                log.warn('Impossible de vérifier les membres du canal vocal', error);
            });
        }, 3_000);
        this.runtime(queue.guildId).voiceChannelMonitor = timer;
    }

    handleVoiceStateChange(oldState: VoiceState, newState: VoiceState): void {
        const guildId = newState.guild.id;
        const queue = this.queues.get(guildId);
        if (!queue) {
            return;
        }

        const botUserId = newState.client.user?.id ?? oldState.client.user?.id;
        const isBotVoiceState = !!botUserId && (oldState.id === botUserId || newState.id === botUserId);
        const move = this.voiceMoves.get(queue);
        if (isBotVoiceState && move && queue.connection === move.connection && newState.channelId === move.target.id) {
            queue.voiceChannel = move.target;
            this.startVoiceChannelMonitor(queue);
            move.confirm(true);
            return;
        }
        if (isBotVoiceState && oldState.channelId === queue.voiceChannel.id) {
            if (newState.channelId !== oldState.channelId) move?.confirm(false);
            if (newState.channelId && newState.channelId !== queue.voiceChannel.id && newState.channel?.isVoiceBased()) {
                queue.voiceChannel = newState.channel as VoiceChannel | StageChannel;
                this.startVoiceChannelMonitor(queue);
                log.info('Bot déplacé vers un autre canal vocal');
                return;
            }

            if (!newState.channelId && !queue.isManualDisconnect) {
                if (queue.isReconnecting || !!this.runtime(guildId).connectionAttempt) {
                    log.trace('Déconnexion vocale déjà en cours de récupération, événement ignoré');
                    return;
                }

                const resumeOffset = queue.currentTrack ? this.getCurrentTime(guildId) : 0;
                log.warn('Bot retiré du canal vocal, tentative de reconnexion...');
                void this.reconnectOrRelease(queue, resumeOffset);
                return;
            }
        }

        if (oldState.channelId !== queue.voiceChannel.id && newState.channelId !== queue.voiceChannel.id) {
            return;
        }

        this.startVoiceChannelMonitor(queue);
    }

    private async evaluateVoiceChannel(guildId: string): Promise<void> {
        const queue = this.queues.get(guildId);
        if (!queue) {
            this.stopVoiceChannelMonitor(guildId);
            return;
        }

        const voiceChannel = queue.voiceChannel;
        const settings = await guildSettingsManager.getSettings(guildId);
        if (this.queues.get(guildId) !== queue || queue.voiceChannel !== voiceChannel) {
            return;
        }
        const members = voiceChannel.members.filter((member) => !member.user.bot);

        if (members.size === 0) {
            if (settings.stayConnectedAlways) {
                if (
                    settings.pauseOnEmptyChannelWhenAlwaysConnected &&
                    queue.playback === 'playing'
                ) {
                    const paused = this.pause(guildId);
                    if (paused) {
                        queue.pauseReason = 'empty_channel';
                        log.info('Canal vide, pause automatique activée');
                    }
                }
                return;
            }

            log.info('Canal vocal vide, déconnexion');
            this.deleteQueue(guildId);
            return;
        }

        if (
            settings.stayConnectedAlways &&
            settings.pauseOnEmptyChannelWhenAlwaysConnected &&
            queue.playback === 'paused' &&
            queue.pauseReason === 'empty_channel'
        ) {
            const resumed = await this.resume(guildId);
            if (resumed) {
                log.info('Membre revenu, reprise automatique');
            }
        }
    }

    private ensurePlayer(queue: GuildQueue): void {
        if (queue.player) {
            return;
        }

        const player = createAudioPlayer({
            behaviors: {
                noSubscriber: NoSubscriberBehavior.Play,
            },
        });

        player.on('stateChange', (oldState: AudioPlayerState, newState: AudioPlayerState) => {
            log.debug(`Player audio: ${oldState.status} -> ${newState.status}`);
        });

        player.on(AudioPlayerStatus.Idle, (oldState: AudioPlayerState) => {
            if (this.queues.get(queue.guildId) !== queue) {
                return;
            }
            const retiredResource = 'resource' in oldState ? oldState.resource : null;
            if (this.shouldIgnorePlayerResourceError(queue.guildId, retiredResource)) {
                log.trace('Player idle ignoré (ancienne ressource)');
                return;
            }
            this.clearBufferingWatchdog(queue.guildId);
            if (this.failUnconfirmedResource(queue, retiredResource)) return;
            log.debug('Player passé en Idle');
            this.handleTrackEnd(queue, retiredResource);
        });

        player.on(AudioPlayerStatus.Playing, (_oldState: AudioPlayerState, newState: AudioPlayerPlayingState) => {
            if (this.queues.get(queue.guildId) !== queue || this.runtime(queue.guildId).activeResource !== newState.resource) {
                log.trace('Événement Playing ignoré pour une ancienne ressource');
                return;
            }
            this.clearBufferingWatchdog(queue.guildId);
            const runtime = this.runtime(queue.guildId);
            if (runtime.confirmation?.resource === newState.resource) {
                if (runtime.confirmation.controller.signal.aborted) return;
                runtime.confirmation = null;
            }
            if (!this.promotePendingStart(queue, newState.resource)) {
                const pending = this.runtime(queue.guildId).pendingStart;
                if (pending?.resource === newState.resource) {
                    log.trace('Événement Playing ignoré pour une ressource obsolète');
                    return;
                }
            }
            log.info('Lecture démarrée');
            this.setPlayback(queue, 'playing');
            if (!queue.startedAt) {
                queue.startedAt = Date.now();
            }
            queue.pausedAt = null;
            this.emit('trackStart', queue);
        });

        player.on(AudioPlayerStatus.Paused, (_oldState, newState) => {
            if (this.queues.get(queue.guildId) !== queue || this.shouldIgnorePlayerResourceError(queue.guildId, newState.resource)) return;
            if (this.runtime(queue.guildId).volumePause?.resource === newState.resource) return;
            log.debug('Player mis en pause');
            this.setPlayback(queue, 'paused');
            queue.pausedAt = Date.now();
            this.emit('trackPaused', queue);
        });

        player.on(AudioPlayerStatus.Buffering, (_oldState, newState) => {
            if (this.queues.get(queue.guildId) !== queue || this.shouldIgnorePlayerResourceError(queue.guildId, newState.resource)) return;
            log.debug('Player en buffering...');
            this.startBufferingWatchdog(queue);
        });

        player.on(AudioPlayerStatus.AutoPaused, () => {
            log.warn('Player auto-pause');
        });

        player.on('error', (error) => {
            if (this.queues.get(queue.guildId) !== queue || this.shouldIgnorePlayerResourceError(queue.guildId, error.resource)) {
                log.debug('Erreur du lecteur ignorée (ancienne ressource)');
                return;
            }

            if (this.failUnconfirmedResource(queue, error.resource)) return;
            log.error('Erreur du lecteur audio');
            incidentJournal.record(randomUUID(), 'playback', 'failed', 'unexpected');
            this.handleTrackEnd(queue);
        });

        queue.player = player;
    }

    private async waitForVoiceReady(connection: VoiceConnection, lifetime: AbortSignal, timeoutMs: number): Promise<void> {
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), timeoutMs);
        try {
            await entersState(connection, VoiceConnectionStatus.Ready, AbortSignal.any([lifetime, deadline.signal]));
        } finally {
            clearTimeout(timer);
        }
    }

    private attachConnectionListeners(queue: GuildQueue, connection: VoiceConnection): AbortSignal {
        this.voiceLifetimes.get(queue)?.abort();
        const lifetime = new AbortController();
        this.voiceLifetimes.set(queue, lifetime);
        connection.on('stateChange', (oldState: VoiceConnectionState, newState: VoiceConnectionState) => {
            log.debug(`Connexion vocale: ${oldState.status} -> ${newState.status}`, {
                rejoinAttempts: connection.rejoinAttempts,
                closeCode: 'closeCode' in newState ? newState.closeCode : undefined,
                reason: 'reason' in newState ? newState.reason : undefined,
            });
        });

        if (this.voiceDebugLogs) {
            connection.on('debug', (message) => {
                log.trace(`[voice] ${message}`);
            });
        }

        connection.on('error', (error) => {
            log.error('Erreur de connexion vocale:', error);
        });

        connection.on(VoiceConnectionStatus.Disconnected, async () => {
            const activeQueue = this.queues.get(queue.guildId);
            if (lifetime.signal.aborted || !activeQueue || activeQueue.connection !== connection) {
                return;
            }
            if (activeQueue.isReconnecting) {
                log.trace('Déconnexion ignorée, reconnexion déjà active');
                return;
            }
            if (activeQueue.isManualDisconnect) {
                log.trace('Déconnexion manuelle détectée, aucun reconnect');
                return;
            }

            log.warn('Connexion vocale déconnectée, tentative de récupération...');
            const resumeOffset = activeQueue.currentTrack ? this.getCurrentTime(queue.guildId) : 0;
            const recovery = this.captureRecoveryContext(activeQueue);
            const operationId = randomUUID();
            incidentJournal.record(operationId, 'voice', 'retry', 'disconnected');
            try {
                await this.waitForVoiceReady(connection, lifetime.signal, this.voiceRecoveryWaitMs);
                if (!this.isRecoveryCurrent(activeQueue, recovery) || activeQueue.connection !== connection) {
                    incidentJournal.record(operationId, 'voice', 'cancelled', 'disconnected');
                    log.trace('Récupération Discord ignorée: session remplacée');
                    return;
                }
                if (activeQueue.connection === connection && activeQueue.player) {
                    if (!connection.subscribe(activeQueue.player)) {
                        throw new Error('Subscription audio impossible après récupération Discord');
                    }
                }
                incidentJournal.record(operationId, 'voice', 'recovered', 'disconnected');
                log.info('Connexion vocale récupérée par Discord');
            } catch (error) {
                if (!this.isRecoveryCurrent(activeQueue, recovery) || activeQueue.connection !== connection) {
                    incidentJournal.record(operationId, 'voice', 'cancelled', 'disconnected');
                    log.trace('Échec de récupération Discord ignoré: session remplacée');
                    return;
                }
                incidentJournal.record(operationId, 'voice', 'failed', 'disconnected');
                log.warn('Récupération simple échouée, tentative de reconnexion complète', error);
                await this.reconnectOrRelease(activeQueue, resumeOffset);
            }
        });

        connection.on(VoiceConnectionStatus.Destroyed, () => {
            lifetime.abort();
            if (this.consumeIntentionalConnectionDestroy(queue.guildId, connection)) {
                log.trace('Connexion vocale détruite volontairement');
                return;
            }

            const activeQueue = this.queues.get(queue.guildId);
            if (!activeQueue || activeQueue.connection !== connection) {
                return;
            }

            if (activeQueue.isReconnecting) {
                log.trace('Connexion détruite pendant une reconnexion déjà active');
                return;
            }

            log.info('Connexion vocale détruite involontairement');
            void this.reconnectOrRelease(activeQueue, activeQueue.currentTrack ? this.getCurrentTime(queue.guildId) : 0);
        });
        return lifetime.signal;
    }

    /** Tous les événements Discord partagent la même protection contre une fin de reconnexion tardive. */
    private async reconnectOrRelease(queue: GuildQueue, resumeOffset: number): Promise<void> {
        try {
            const reconnect = this.reconnectWithBackoff(queue, resumeOffset);
            const attempt = this.runtime(queue.guildId).reconnectAttempt;
            if (!(await reconnect) && attempt && this.isRecoveryCurrent(queue, attempt)) {
                this.deleteQueue(queue.guildId, false);
            }
        } catch (error) {
            log.warn('Échec de récupération de la connexion vocale', error);
        }
    }

    private destroyConnection(guildId: string, connection: VoiceConnection): void {
        if (connection.state.status === VoiceConnectionStatus.Destroyed) {
            return;
        }

        try {
            this.markIntentionalConnectionDestroy(guildId, connection);
            connection.destroy();
        } catch {
            // Ignore.
        }
    }

    private async reconnectWithBackoff(queue: GuildQueue, resumeOffset: number): Promise<boolean> {
        const existing = this.runtime(queue.guildId).reconnectAttempt;
        if (existing && !existing.signal.aborted) {
            return existing.promise;
        }

        const signal = this.beginQueueSession(queue.guildId);
        const recovery: PlaybackRecoveryContext = {
            signal,
            transitionNonce: this.runtime(queue.guildId).transitionNonce,
            track: queue.currentTrack,
        };
        const attempt = this.reconnectWithBackoffInternal(queue, resumeOffset, recovery).catch((error) => {
            log.warn('Reconnexion vocale interrompue par une erreur', error);
            return false;
        });
        this.runtime(queue.guildId).reconnectAttempt = { promise: attempt, ...recovery };
        try {
            return await attempt;
        } finally {
            if (this.runtime(queue.guildId).reconnectAttempt?.promise === attempt) {
                queue.isReconnecting = false;
                queue.reconnectAttempts = 0;
                this.runtime(queue.guildId).reconnectAttempt = null;
            }
        }
    }

    private async reconnectWithBackoffInternal(
        queue: GuildQueue,
        resumeOffset: number,
        recovery: PlaybackRecoveryContext
    ): Promise<boolean> {
        const settings = await guildSettingsManager.getSettings(queue.guildId).catch(() => null);
        if (!settings || settings.queueRecoveryEnabled) return false;
        if (!this.isRecoveryCurrent(queue, recovery)) {
            return false;
        }

        const shouldKeepConnection = settings.stayConnected || settings.stayConnectedAlways || queue.shouldKeepConnection;
        const hasPlayableWork = !!queue.currentTrack || queue.tracks.length > 0 || shouldKeepConnection;
        if (!hasPlayableWork) {
            return false;
        }

        queue.shouldKeepConnection = shouldKeepConnection;
        queue.isReconnecting = true;
        if (queue.connection) {
            this.destroyConnection(queue.guildId, queue.connection);
            // La reprise ne doit pas partager la promesse de la connexion qu'elle remplace.
            this.runtime(queue.guildId).connectionAttempt = null;
        }
        queue.connection = null;

        const operationId = randomUUID();
        let voiceReady = false;
        incidentJournal.record(operationId, 'reconnect', 'retry', 'disconnected');
        try {
            for (let attempt = 1; attempt <= config.audio.voiceReconnectMaxAttempts; attempt += 1) {
                if (attempt > 1) {
                    const baseDelayMs = Math.min(
                        config.audio.voiceReconnectMaxDelayMs,
                        config.audio.voiceReconnectBaseDelayMs * 2 ** (attempt - 2)
                    );
                    const jitterMs = Math.floor(Math.random() * Math.max(1, Math.floor(baseDelayMs * 0.25)));
                    const delayMs = Math.min(config.audio.voiceReconnectMaxDelayMs, baseDelayMs + jitterMs);
                    await new Promise((resolve) => setTimeout(resolve, delayMs));
                }

                if (!this.isRecoveryCurrent(queue, recovery)) {
                    return false;
                }

                queue.reconnectAttempts = attempt;
                runtimeTelemetry.recordReconnectAttempt();
                const connection = await this.joinChannel(queue);
                if (!connection) {
                    if (!this.isRecoveryCurrent(queue, recovery)) return false;
                    log.warn(`Tentative de reconnexion échouée (#${attempt}/${config.audio.voiceReconnectMaxAttempts})`);
                    continue;
                }

                // La connexion peut déjà servir à la piste suivante. La fin de A
                // n'est pas un échec vocal et ne doit jamais supprimer B.
                voiceReady = queue.connection === connection && !recovery.signal.aborted;
                if (!this.isRecoveryCurrent(queue, recovery)) {
                    log.trace('Connexion récupérée mais session remplacée, reprise abandonnée');
                    return false;
                }

                queue.isReconnecting = false;
                queue.reconnectAttempts = 0;

                if (queue.currentTrack && this.reattachActivePlayback(queue, resumeOffset, recovery)) {
                    return true;
                }
                if (queue.currentTrack) {
                    return this.runWithTransitionLock(queue.guildId, () =>
                        this.retryInterruptedPlayback(queue, resumeOffset, recovery, 'disconnected'));
                }
                if (queue.tracks.length > 0) {
                    const result = await this.playNext(queue.guildId);
                    return result.status === 'started' || (result.status === 'failed' && !!result.continuedWith);
                }
                return true;
            }
        } finally {
            const outcome = voiceReady ? 'recovered' : this.isRecoveryCurrent(queue, recovery) ? 'failed' : 'cancelled';
            incidentJournal.record(operationId, 'reconnect', outcome, 'disconnected');
            if (this.isRecoveryCurrent(queue, recovery)) {
                queue.isReconnecting = false;
            }
        }

        return false;
    }

    /** Réutilisé par les reprises vocales, les déplacements et les changements de gain Opus. */
    private async resumeCurrentTrack(
        queue: GuildQueue,
        resumeOffset: number,
        recovery: PlaybackRecoveryContext = this.captureRecoveryContext(queue),
        resumePaused = false
    ): Promise<boolean> {
        const { guildId } = queue;
        const expectedTrack = recovery.track;
        if (!expectedTrack || !queue.player || !this.isRecoveryCurrent(queue, recovery)) return false;

        const settings = await guildSettingsManager.getSettings(guildId);
        const offset = Math.max(0, resumeOffset);
        while (this.isRecoveryCurrent(queue, recovery)) {
            const volume = queue.volume;
            const resource = await audioWrapper.createResource(
                guildId, expectedTrack, offset, settings.sponsorBlockEnabled, volume,
                settings.crossfadeSeconds, recovery.signal
            );
            if (!resource) return false;
            if (!this.isRecoveryCurrent(queue, recovery) || queue.volume !== volume) {
                audioWrapper.teardownResource(resource);
                continue;
            }

            // La pause a pu changer pendant la résolution. Un seek ne doit pas la lever.
            const pauseReason = !resumePaused && queue.playback === 'paused' ? queue.pauseReason ?? 'user' : null;
            resource.volume?.setVolume(volume / 100);
            queue.startedAt = Date.now() - offset * 1000;
            queue.pausedAt = null;
            queue.totalPausedTime = 0;
            let started = false;
            try {
                started = await this.playAndConfirm(queue, resource, recovery.signal);
            } catch {
                log.warn('Impossible de redémarrer la ressource audio');
            }
            if (!this.isRecoveryCurrent(queue, recovery)) return false;
            if (!started) {
                if (this.runtime(guildId).activeResource === resource) this.teardownActiveResource(guildId);
                if (queue.volume !== volume) continue;
                return false;
            }
            this.runtime(guildId).lastTrackEnd = null;
            this.setPlayback(queue, 'playing');
            if (pauseReason && this.pause(guildId)) queue.pauseReason = pauseReason;
            return true;
        }
        return false;
    }

    private reattachActivePlayback(
        queue: GuildQueue,
        resumeOffset: number,
        recovery: PlaybackRecoveryContext
    ): boolean {
        if (!this.isRecoveryCurrent(queue, recovery)) {
            return false;
        }
        if (!queue.currentTrack || !queue.player || !queue.connection) {
            return false;
        }
        if (queue.connection.state.status !== VoiceConnectionStatus.Ready) {
            return false;
        }
        if (this.getActiveResourceTrackId(queue.guildId) !== queue.currentTrack.id) {
            return false;
        }

        const status = queue.player.state.status;
        if (status === AudioPlayerStatus.Idle) {
            return false;
        }

        try {
            queue.connection.subscribe(queue.player);
        } catch (error) {
            log.trace('Ré-attache du player impossible', error);
            return false;
        }

        const currentOffset = this.getCurrentTime(queue.guildId);
        const safeOffset = Math.max(0, currentOffset, resumeOffset);
        queue.startedAt = Date.now() - safeOffset * 1000;
        queue.totalPausedTime = 0;
        queue.pausedAt = status === AudioPlayerStatus.Paused ? Date.now() : null;
        this.setPlayback(queue, status === AudioPlayerStatus.Paused ? 'paused' : 'playing');
        queue.isManualDisconnect = false;

        if (status === AudioPlayerStatus.AutoPaused) {
            queue.player.unpause();
            queue.pausedAt = null;
        }

        if (!this.isRecoveryCurrent(queue, recovery)) {
            return false;
        }

        this.emit('trackStart', queue);
        log.info('Lecture rétablie après reconnexion');
        return true;
    }

    /**
     * Lance la résolution du flux d'une piste qui va très probablement être ajoutée,
     * sans attendre ses métadonnées : les deux appels sont indépendants et les faire
     * l'un après l'autre double l'attente avant le premier son.
     */
    prewarmSource(guildId: string, source: { id: string; url: string }): void {
        const queue = this.queues.get(guildId);
        if (queue && queue.tracks.length > 0) {
            // Un seul préchauffage par guilde : celui de la piste suivante déjà en file prime.
            return;
        }
        void audioWrapper.warmTrack(guildId, { ...source, title: source.id }).catch(() => undefined);
    }

    /**
     * Ajoute une piste à la file d'attente
     */
    addTrack(guildId: string, track: Track): number {
        log.debug('Ajout de piste');
        const queue = this.queues.get(guildId);
        if (!queue) {
            log.warn(`Queue non trouvée pour guild: ${guildId}`);
            return -1;
        }
        if (queue.tracks.length >= config.audio.maxQueueTracks) {
            log.warn(`File pleine (${config.audio.maxQueueTracks} pistes)`);
            return 0;
        }


        queue.tracks.push(track);
        queue.isManualDisconnect = false;
        this.emit('trackAdded', queue, track);

        log.info(`Piste ajoutée à la queue (total: ${queue.tracks.length})`);

        this.refreshWarmup(queue);

        return 1;
    }

    /**
     * Ajoute plusieurs pistes à la file d'attente
     */
    addTracks(guildId: string, tracks: Track[]): number {
        log.debug(`Ajout de ${tracks.length} pistes`);
        const queue = this.queues.get(guildId);
        if (!queue) {
            log.warn(`Queue non trouvée pour guild: ${guildId}`);
            return -1;
        }
        const availableSlots = Math.max(0, config.audio.maxQueueTracks - queue.tracks.length);
        if (availableSlots == 0) {
            log.warn(`Queue pleine (${config.audio.maxQueueTracks}), aucune piste ajoutee`);
            return 0;
        }

        const tracksToAdd = tracks.slice(0, availableSlots);

        queue.tracks.push(...tracksToAdd);
        queue.isManualDisconnect = false;
        this.emit('tracksAdded', queue, tracksToAdd);

        log.info(`${tracksToAdd.length} pistes ajoutées à la queue (total: ${queue.tracks.length})`);

        this.refreshWarmup(queue);

        return tracksToAdd.length;
    }

    /**
     * Joue la prochaine piste de la file d'attente
     */
    async playNext(guildId: string): Promise<PlaybackStartResult> {
        const requestedQueue = this.queues.get(guildId);
        if (requestedQueue && !canBeginPlayback(requestedQueue)) {
            return { status: 'failed', code: 'cancelled', retryable: true };
        }
        // Réserver avant le premier await. Le morceau sera choisi sous le verrou,
        // selon la file telle qu'elle existe après la transition précédente.
        const reserved = !!requestedQueue?.tracks.length;
        if (reserved) this.setPlayback(requestedQueue, 'starting');
        const signal = this.runtimes.get(guildId)?.sessionAbort?.signal;
        const isCurrent = () => !signal?.aborted && this.queues.get(guildId) === requestedQueue;
        return this.runWithTransitionLock(guildId, async () => {
            if (!isCurrent()) return { status: 'failed', code: 'cancelled', retryable: true };
            if (requestedQueue?.currentTrack || (!reserved && requestedQueue?.playback === 'starting')) {
                return { status: 'failed', code: 'cancelled', retryable: true };
            }
            try {
                return await this.playNextInternal(guildId);
            } catch (error) {
                if (!isCurrent()) return { status: 'failed', code: 'cancelled', retryable: true };
                // Une exception ne doit ni bloquer le démarrage ni détruire une lecture de remplacement.
                if (requestedQueue?.playback === 'starting') {
                    this.teardownActiveResource(guildId);
                    this.setPlayback(requestedQueue, 'idle');
                }
                throw error;
            }
        });
    }

    private async playNextInternal(guildId: string): Promise<PlaybackStartResult> {
        const requestStartedAt = Date.now();
        log.debug(`playNext appele pour guild: ${guildId}`);
        const queue = this.queues.get(guildId);
        if (!queue) {
            log.warn('Queue non trouvee');
            return { status: 'failed', code: 'queue_missing', retryable: false };
        }
        const transitionNonce = this.bumpTransitionNonce(guildId);
        const sessionSignal = this.getQueueSessionSignal(guildId);

        if (queue.tracks.length === 0) {
            log.info('File d\'attente vide');
            queue.currentTrack = null;
            this.setPlayback(queue, 'idle');
            queue.shouldKeepConnection = false;
            this.clearLyrics(queue);
            this.clearGuildWarmup(guildId);
            void audioWrapper.cleanupGuildTemp(guildId);
            this.emit('queueEmpty', queue);

            const settings = await guildSettingsManager.getSettings(guildId);
            if (
                sessionSignal.aborted ||
                this.queues.get(guildId) !== queue ||
                !this.isTransitionCurrent(guildId, transitionNonce) ||
                queue.currentTrack ||
                queue.tracks.length > 0
            ) {
                return { status: 'queue_empty' };
            }
            queue.shouldKeepConnection = settings.stayConnected || settings.stayConnectedAlways;
            if (!settings.stayConnected && !settings.stayConnectedAlways) {
                log.info('Déconnexion (queue vide, stay-connected désactivé)');
                this.deleteQueue(guildId, false);
            }

            return { status: 'queue_empty' };
        }

        if (queue.currentTrack) {
            this.clearLyrics(queue, queue.currentTrack.id);
        }

        const track = queue.tracks[0]!;
        this.markStarting(queue, track);

        const isCurrent = () => !sessionSignal.aborted && this.queues.get(guildId) === queue &&
            this.isTransitionCurrent(guildId, transitionNonce);
        let operationId: string | undefined;
        let retryStage: 'source' | 'playback' | undefined;
        const reportRetry = (outcome: 'retry' | 'cancelled' | 'recovered' | 'failed') => {
            if (!retryStage) return;
            incidentJournal.record(operationId ??= randomUUID(), retryStage, outcome,
                retryStage === 'source' ? 'resource_failed' : 'start_timeout');
            if (outcome !== 'retry') retryStage = undefined;
        };
        const cancelled = (unused?: AudioResource | null): PlaybackStartResult => {
            if (unused) audioWrapper.teardownResource(unused);
            reportRetry('cancelled');
            return { status: 'failed', code: 'cancelled', retryable: true, track };
        };

        let joinMs: number | null = null;
        let resourceMs = 0;
        let totalMs: number | null = null;
        let preparing = false;
        try {
            const revision = this.runtime(guildId).volumeRevision;
            const settings = await guildSettingsManager.getSettings(guildId);
            if (!isCurrent()) return cancelled();
            const warmHit = audioWrapper.isTrackWarm(guildId, track.id);
            if (revision === this.runtime(guildId).volumeRevision) queue.volume = Math.max(0, Math.min(200, settings.volume));
            let preparedVolume = queue.volume;
            const prepare = async () => {
                const startedAt = Date.now();
                preparedVolume = queue.volume;
                try {
                    return await audioWrapper.createResource(
                        guildId, track, 0, settings.sponsorBlockEnabled, preparedVolume, settings.crossfadeSeconds, sessionSignal
                    );
                } finally {
                    resourceMs += Date.now() - startedAt;
                }
            };
            const connect = async () => {
                if (queue.connection?.state.status === VoiceConnectionStatus.Ready) return queue.connection;
                const startedAt = Date.now();
                try {
                    return await this.joinChannel(queue);
                } finally {
                    joinMs = Date.now() - startedAt;
                }
            };
            const saveMetrics = () => {
                queue.lastStartMetrics = {
                    joinMs, resourceMs, warmHit, warmupMs: warmHit ? 0 : null,
                    sourceMode: audioWrapper.getLastSourceMode(guildId),
                };
            };

            // Les durées sont indépendantes. Récupérer aussi la ressource si la connexion lève.
            preparing = true;
            const [audio, voice] = await Promise.allSettled([prepare(), connect()]);
            let resource = audio.status === 'fulfilled' ? audio.value : null;
            if (!isCurrent()) return cancelled(resource);
            if (voice.status === 'rejected' || !voice.value) {
                if (resource) audioWrapper.teardownResource(resource);
                saveMetrics();
                this.abandonStart(queue, track);
                incidentJournal.record(randomUUID(), 'voice', 'failed', 'voice_join_failed');
                return { status: 'failed', code: 'voice_join_failed', retryable: true, track };
            }
            if (audio.status === 'rejected') throw audio.reason;
            if (!queue.player) {
                if (resource) audioWrapper.teardownResource(resource);
                saveMetrics();
                this.abandonStart(queue, track);
                incidentJournal.record(randomUUID(), 'playback', 'failed', 'player_unavailable');
                return { status: 'failed', code: 'player_unavailable', retryable: true, track };
            }

            const beginRetry = (stage: 'source' | 'playback') => {
                retryStage = stage;
                reportRetry('retry');
                if (stage === 'source') runtimeTelemetry.recordSourceRetry();
                else runtimeTelemetry.recordPlaybackRetry();
                audioWrapper.clearFromCache(guildId, track.id);
            };

            for (;;) {
                if (!isCurrent()) return cancelled(resource);
                // Certains paquets sont encodés avant même l'appel à play(). Repréparer
                // après un changement de volume ne consomme pas le droit de réessayer.
                if (resource && preparedVolume !== queue.volume) {
                    audioWrapper.teardownResource(resource);
                    resource = await prepare();
                    continue;
                }
                saveMetrics();
                if (!resource) {
                    if (!retryStage) {
                        beginRetry('source');
                        resource = await prepare();
                        continue;
                    }
                    const failure = retryStage === 'source' ? 'resource_failed' : 'start_timeout';
                    reportRetry('failed');
                    return this.advanceAfterFailure(queue, track, failure, isCurrent);
                }

                const started = await this.startTrackResource(queue, track, resource, preparedVolume, transitionNonce, sessionSignal);
                if (!isCurrent()) return cancelled();
                if (started) break;
                if (preparedVolume === queue.volume) {
                    if (retryStage === 'playback') {
                        reportRetry('failed');
                        return this.advanceAfterFailure(queue, track, 'start_timeout', isCurrent);
                    }
                    // La source est disponible, mais le lecteur n'a pas atteint Playing.
                    reportRetry('recovered');
                    beginRetry('playback');
                }
                resource = await prepare();
            }
            reportRetry('recovered');
            totalMs = Date.now() - requestStartedAt;
            this.refreshWarmup(queue);
            return { status: 'started', track };
        } catch (error) {
            if (retryStage) reportRetry(isCurrent() ? 'failed' : 'cancelled');
            else if (isCurrent()) incidentJournal.record(randomUUID(), 'playback', 'failed', 'unexpected');
            throw error;
        } finally {
            // Les mesures des étapes exécutées restent utiles en cas d'échec.
            // La latence totale est réservée à une lecture effectivement confirmée.
            if (preparing) runtimeTelemetry.recordPlaybackStart(totalMs, joinMs, resourceMs);
        }
    }

    private async advanceAfterFailure(
        queue: GuildQueue, track: Track, code: 'resource_failed' | 'start_timeout', isCurrent: () => boolean
    ): Promise<PlaybackStartResult> {
        if (queue.currentTrack === track) queue.currentTrack = null;
        // Deux ajouts du même titre sont deux éléments indépendants.
        const index = queue.tracks.indexOf(track);
        if (index >= 0) queue.tracks.splice(index, 1);
        this.emit('trackFailed', queue, track, code);
        if (!isCurrent()) return { status: 'failed', code: 'cancelled', retryable: true, track };
        const next = await this.playNextInternal(queue.guildId);
        if (next.status === 'failed' && next.code === 'cancelled') return next;
        const continuedWith = next.status === 'started' ? next.track :
            next.status === 'failed' ? next.continuedWith : undefined;
        return { status: 'failed', code, retryable: true, track, ...(continuedWith ? { continuedWith } : {}) };
    }

    private async startTrackResource(
        queue: GuildQueue,
        track: Track,
        resource: AudioResource,
        volume: number,
        transitionNonce: number,
        sessionSignal: AbortSignal
    ): Promise<boolean> {
        if (
            sessionSignal.aborted ||
            this.queues.get(queue.guildId) !== queue ||
            !this.isTransitionCurrent(queue.guildId, transitionNonce) ||
            !queue.player
        ) {
            audioWrapper.teardownResource(resource);
            return false;
        }

        if (resource.volume) {
            resource.volume.setVolume(volume / 100);
        }

        queue.totalPausedTime = 0;
        this.markStarting(queue, track);
        queue.isManualDisconnect = false;
        queue.shouldKeepConnection = true;
        queue.startedAt = null;
        queue.pausedAt = null;

        this.runtime(queue.guildId).pendingStart = { queue, track, resource };
        const started = await this.playAndConfirm(queue, resource, sessionSignal);
        if (started) {
            return this.promotePendingStart(queue, resource) || queue.currentTrack === track;
        }

        const pending = this.runtime(queue.guildId).pendingStart;
        if (pending?.resource === resource) {
            this.runtime(queue.guildId).pendingStart = null;
        }
        if (this.queues.get(queue.guildId) === queue && queue.currentTrack === track) {
            if (queue.playback === 'playing' || queue.playback === 'paused') {
                this.setPlayback(queue, 'idle');
            }
            queue.startedAt = null;
            queue.pausedAt = null;
        }
        if (this.runtime(queue.guildId).activeResource === resource) {
            this.teardownActiveResource(queue.guildId);
        }
        return false;
    }

    private failUnconfirmedResource(queue: GuildQueue, resource?: AudioResource | null): boolean {
        const confirmation = this.runtime(queue.guildId).confirmation;
        if (!confirmation || confirmation.resource !== resource) return false;
        // Une erreur peut être suivie d'Idle dans le même tour de la boucle.
        // Conserver l'identité jusqu'à la reprise du code qui attend Playing.
        confirmation.controller.abort();
        return true;
    }

    private async playAndConfirm(queue: GuildQueue, resource: AudioResource, signal: AbortSignal): Promise<boolean> {
        const runtime = this.runtime(queue.guildId);
        const confirmation = { resource, controller: new AbortController() };
        runtime.confirmation = confirmation;
        try {
            this.replaceActiveResource(queue, resource);
            return await this.waitForPlaybackStart(queue, resource, AbortSignal.any([signal, confirmation.controller.signal]));
        } finally {
            if (runtime.confirmation === confirmation) runtime.confirmation = null;
        }
    }

    private async waitForPlaybackStart(
        queue: GuildQueue,
        resource: AudioResource,
        sessionSignal: AbortSignal = this.getQueueSessionSignal(queue.guildId)
    ): Promise<boolean> {
        if (!queue.player || sessionSignal.aborted) {
            return false;
        }

        const startController = new AbortController();
        const abortHandler = () => startController.abort();
        const timeout = setTimeout(() => startController.abort(), this.playbackStartTimeoutMs);
        timeout.unref?.();
        sessionSignal.addEventListener('abort', abortHandler, { once: true });
        try {
            if (sessionSignal.aborted) {
                startController.abort();
            }
            await entersState(queue.player, AudioPlayerStatus.Playing, startController.signal);
            return (
                !sessionSignal.aborted &&
                this.queues.get(queue.guildId) === queue &&
                this.runtime(queue.guildId).activeResource === resource &&
                queue.player.state.status === AudioPlayerStatus.Playing
            );
        } catch (error) {
            if (!sessionSignal.aborted) log.warn('Démarrage audio non confirmé');
            return false;
        } finally {
            clearTimeout(timeout);
            sessionSignal.removeEventListener('abort', abortHandler);
        }
    }

    private promotePendingStart(queue: GuildQueue, resource: AudioResource): boolean {
        const pending = this.runtime(queue.guildId).pendingStart;
        if (!pending) {
            return false;
        }
        if (
            pending.queue !== queue ||
            queue.tracks[0] !== pending.track ||
            pending.resource !== resource ||
            this.runtime(queue.guildId).activeResource !== resource ||
            this.queues.get(queue.guildId) !== queue ||
            queue.player?.state.status !== AudioPlayerStatus.Playing
        ) {
            return false;
        }

        queue.tracks.shift();
        queue.currentTrack = pending.track;
        this.clearTrackRecovery(queue.guildId);
        this.runtime(queue.guildId).lastTrackEnd = null;
        this.runtime(queue.guildId).pendingStart = null;
        // Publier la piste et passer en `playing` sont un seul et même instant.
        this.setPlayback(queue, 'playing');
        return true;
    }

    isMoving(queue: GuildQueue): boolean {
        return this.voiceMoves.has(queue);
    }

    /** Le statut Ready peut rester inchangé pendant un rejoin. Attendre aussi
     * le changement de salon effectif du bot envoyé par la passerelle Discord. */
    async moveToChannel(queue: GuildQueue, voiceChannel: VoiceChannel | StageChannel): Promise<boolean> {
        const { guildId } = queue;
        if (this.getQueue(guildId) !== queue || queue.isManualDisconnect || this.isMoving(queue)) return false;
        const previous = queue.connection;
        const originalChannel = queue.voiceChannel;
        if (originalChannel.id === voiceChannel.id && previous?.state.status === VoiceConnectionStatus.Ready) return true;

        const epoch = this.getCommandEpoch(guildId);
        const current = () => this.getQueue(guildId) === queue && !queue.isManualDisconnect &&
            this.getCommandEpoch(guildId) === epoch;
        if (!previous || previous.state.status === VoiceConnectionStatus.Destroyed) {
            queue.voiceChannel = voiceChannel;
            const connection = await this.joinChannel(queue);
            if (!current() || queue.voiceChannel.id !== voiceChannel.id) return false;
            if (!connection && !queue.connection) queue.voiceChannel = originalChannel;
            return !!connection && queue.connection === connection;
        }

        let confirm!: (accepted: boolean) => void;
        const confirmed = new Promise<boolean>(resolve => { confirm = resolve; });
        const controller = new AbortController();
        const signal = this.getQueueSessionSignal(guildId);
        const cancel = () => { controller.abort(); confirm(false); };
        const timeout = setTimeout(cancel, this.voiceMoveTimeoutMs);
        signal.addEventListener('abort', cancel, { once: true });
        this.voiceMoves.set(queue, { connection: previous, target: voiceChannel, confirm });
        try {
            if (!previous.rejoin({ channelId: voiceChannel.id, selfDeaf: true, selfMute: false })) return false;
            await entersState(previous, VoiceConnectionStatus.Ready, controller.signal);
            if (!current() || queue.connection !== previous || !(await confirmed)) return false;
            await entersState(previous, VoiceConnectionStatus.Ready, controller.signal);
            if (!current() || queue.connection !== previous || queue.voiceChannel.id !== voiceChannel.id) return false;
            if (queue.player && !previous.subscribe(queue.player)) return false;
            log.info('Déplacement vocal confirmé');
            return true;
        } catch {
            if (current() && queue.connection === previous) log.warn('Déplacement vocal non confirmé');
            return false;
        } finally {
            clearTimeout(timeout);
            signal.removeEventListener('abort', cancel);
            this.voiceMoves.delete(queue);
        }
    }

    async setVolume(guildId: string, volume: number): Promise<boolean> {
        const queue = this.queues.get(guildId);
        if (!queue) {
            return false;
        }

        if (!Number.isFinite(volume)) return false;
        const clamped = Math.max(0, Math.min(200, volume));
        const runtime = this.runtime(guildId);
        runtime.volumeRevision++;
        const previous = queue.volume;
        queue.volume = clamped;
        const state = queue.player?.state;
        const resource = runtime.activeResource ?? (state && 'resource' in state ? state.resource : null);
        if (!resource) return true;

        // Des trames préparées au gain précédent peuvent déjà être en mémoire.
        if (previous !== clamped && state?.status === AudioPlayerStatus.Buffering &&
            this.failUnconfirmedResource(queue, resource)) {
            queue.player?.stop(true);
            return true;
        }
        if (resource.volume) {
            resource.volume.setVolume(clamped / 100);
            return true;
        }
        if (runtime.volumePause?.resource === resource && runtime.volumeTransition) return runtime.volumeTransition;
        const track = queue.currentTrack;
        if (!track || state?.status !== AudioPlayerStatus.Playing || clamped === 100) return true;

        // Un flux Opus sans mélangeur ne peut pas être atténué en place. S'il
        // continue pendant la préparation, les dernières secondes sont rejouées.
        const position = this.getCurrentTime(guildId);
        runtime.volumePause = { resource, position };
        if (!queue.player?.pause(false)) {
            runtime.volumePause = null;
            queue.volume = previous;
            return false;
        }
        const signal = this.getQueueSessionSignal(guildId);
        const change = this.runWithTransitionLock(guildId, async () => {
            if (signal.aborted || this.queues.get(guildId) !== queue || queue.currentTrack !== track ||
                runtime.activeResource !== resource || queue.playback !== 'playing') return true;
            if (queue.volume === 100) {
                runtime.volumePause = null;
                queue.startedAt = Date.now() - position * 1000;
                queue.totalPausedTime = 0;
                return queue.player?.unpause() ?? false;
            }
            const recovery = this.captureRecoveryContext(queue);
            const resumed = await this.resumeCurrentTrack(queue, this.getCurrentTime(guildId), recovery).catch(() => false);
            if (resumed || !this.isRecoveryCurrent(queue, recovery)) return true;
            incidentJournal.record(randomUUID(), 'playback', 'failed', 'resource_failed');
            if (!runtime.activeResource) {
                this.handleTrackEnd(queue);
            } else if (runtime.volumePause?.resource === resource) {
                // Le lecteur précédent reste en pause, même si le mute a échoué.
                // /resume tentera à nouveau d'appliquer le réglage enregistré.
                runtime.volumePause = null;
                queue.pausedAt = Date.now();
                queue.startedAt = queue.pausedAt - position * 1000;
                queue.totalPausedTime = 0;
                this.setPlayback(queue, 'paused');
                this.emit('trackPaused', queue);
            }
            return false;
        });
        runtime.volumeTransition = change;
        try {
            return await change;
        } finally {
            if (runtime.volumeTransition === change) runtime.volumeTransition = null;
        }
    }

    /**
     * Gere la fin d'une piste
     */
    private handleTrackEnd(queue: GuildQueue, endedResource: AudioResource | null = null): void {
        if (this.queues.get(queue.guildId) !== queue) {
            return;
        }
        const currentTrackId = queue.currentTrack?.id ?? null;
        const now = Date.now();
        if (!queue.currentTrack) {
            log.trace('Fin de piste ignoree (aucune piste active)');
            return;
        }

        const lastEvent = this.runtime(queue.guildId).lastTrackEnd;
        if (
            lastEvent &&
            lastEvent.trackId === currentTrackId &&
            now - lastEvent.at < 1_500
        ) {
            log.trace('Fin de piste dupliquee ignoree');
            return;
        }

        this.runtime(queue.guildId).lastTrackEnd = { trackId: currentTrackId, at: now };

        log.debug('Fin de piste detectee');
        if (queue.playback === 'stopping') {
            log.debug('Fin de piste ignoree (stop en cours)');
            this.setPlayback(queue, 'idle');
            this.teardownActiveResource(queue.guildId);
            return;
        }

        const endedEarly = endedResource !== null && this.isEarlyResourceEnd(queue, endedResource);
        // Seule une fin de flux signalée par le lecteur peut être une source qui a lâché :
        // un skip ou une erreur passent par ici sans ressource et terminent bien la piste.
        if (endedResource !== null && this.recoverInterruptedTrack(queue, endedEarly)) {
            return;
        }
        const recoveryId = this.runtime(queue.guildId).recoveryOperationId;
        this.clearTrackRecovery(queue.guildId);
        this.teardownActiveResource(queue.guildId);
        this.clearBufferingWatchdog(queue.guildId);
        this.setPlayback(queue, 'idle');
        queue.startedAt = null;
        queue.pausedAt = null;
        queue.totalPausedTime = 0;
        const previousTrack = queue.currentTrack;
        queue.currentTrack = null;

        if (previousTrack) {
            if (endedEarly) {
                incidentJournal.record(recoveryId ?? randomUUID(), 'playback', 'failed', 'stream_ended_early');
                log.warn('Flux audio terminé immédiatement après son démarrage', {
                    guildId: queue.guildId,
                    trackId: previousTrack.id,
                    playbackDurationMs: endedResource?.playbackDuration,
                    expectedDurationSeconds: previousTrack.duration,
                });
                this.emit('trackFailed', queue, previousTrack, 'stream_ended_early');
            } else {
                log.info('Piste terminée');
            }
            audioWrapper.clearFromCache(queue.guildId, previousTrack.id);
            this.clearLyrics(queue, previousTrack.id);
            this.pruneCache();
        }

        this.emit('trackEnd', queue, previousTrack);

        log.debug('Passage a la piste suivante...');
        this.scheduleNext(queue);
    }

    private isEarlyResourceEnd(queue: GuildQueue, resource: AudioResource): boolean {
        if (!isPlaybackActive(queue) || this.runtime(queue.guildId).activeResource !== resource || !queue.currentTrack) {
            return false;
        }
        const startSeconds = (resource.metadata as { startSeconds?: number } | undefined)?.startSeconds;
        if (typeof startSeconds !== 'number' || !Number.isFinite(startSeconds) || startSeconds < 0) {
            return false;
        }
        const playedMs = resource.playbackDuration;
        const durationSeconds = queue.currentTrack.duration;
        return (
            Number.isFinite(playedMs) &&
            playedMs >= 0 &&
            playedMs < 2_000 &&
            Number.isFinite(durationSeconds) &&
            durationSeconds - startSeconds > 10
        );
    }

    /**
     * Met en pause la lecture
     */
    pause(guildId: string): boolean {
        log.debug(`pause() appele pour guild: ${guildId}`);
        const queue = this.queues.get(guildId);
        if (!queue || !queue.player || queue.playback === 'paused') {
            log.trace('Pause impossible (queue/player absent ou deja en pause)');
            return false;
        }

        const currentTime = this.getCurrentTime(guildId);
        const runtime = this.runtime(guildId);
        const alreadyPaused = !!runtime.volumePause && queue.player.state.status === AudioPlayerStatus.Paused;
        const paused = alreadyPaused || queue.player.pause();
        if (!paused) {
            log.trace('Pause refusee par le player');
            return false;
        }

        queue.startedAt = Date.now() - currentTime * 1000;
        queue.totalPausedTime = 0;
        queue.pausedAt = Date.now();
        this.setPlayback(queue, 'paused');
        queue.pauseReason = 'user';
        if (alreadyPaused) {
            runtime.volumePause = null;
            this.emit('trackPaused', queue);
        }
        log.info('Lecture mise en pause');
        return true;
    }

    /**
     * Reprend la lecture
     */
    async resume(guildId: string): Promise<boolean> {
        log.debug(`resume() appele pour guild: ${guildId}`);
        const queue = this.queues.get(guildId);
        if (!queue || !queue.player || queue.playback !== 'paused') {
            log.trace('Resume impossible');
            return false;
        }

        const active = this.runtime(guildId).activeResource;
        if (active && !active.volume && queue.volume !== 100 && queue.currentTrack) {
            // Les paquets Opus déjà encodés ne peuvent pas être atténués en place.
            const recovery = this.captureRecoveryContext(queue);
            return this.runWithTransitionLock(guildId, async () => {
                if (!this.isRecoveryCurrent(queue, recovery) || queue.playback !== 'paused') return false;
                const resumed = await this.resumeCurrentTrack(queue, this.getCurrentTime(guildId), recovery, true);
                if (!resumed && this.isRecoveryCurrent(queue, recovery) && !this.runtime(guildId).activeResource) {
                    this.handleTrackEnd(queue);
                }
                return resumed;
            });
        }

        const pausedAt = queue.pausedAt;
        const startedAt = queue.startedAt;
        const position = startedAt ? 0 : this.getCurrentTime(guildId);
        if (!queue.player.unpause()) return false;
        if (pausedAt) queue.totalPausedTime += Date.now() - pausedAt;
        queue.pausedAt = null;
        if (!startedAt) {
            queue.startedAt = Date.now() - position * 1000;
            queue.totalPausedTime = 0;
        }
        this.setPlayback(queue, 'playing');
        log.info('Lecture reprise');
        return true;
    }

    /**
     * Avance ou recule la lecture vers un temps cible
     */
    async seekTo(guildId: string, targetSeconds: number, requestedTrack?: Track): Promise<boolean> {
        return (await this.seek(guildId, targetSeconds, false, requestedTrack)) !== null;
    }

    seekBy(guildId: string, deltaSeconds: number, requestedTrack: Track): Promise<number | null> {
        return this.seek(guildId, deltaSeconds, true, requestedTrack);
    }

    private async seek(
        guildId: string, seconds: number, relative: boolean, requestedTrack?: Track
    ): Promise<number | null> {
        const requestedQueue = this.queues.get(guildId);
        const expectedTrack = requestedTrack ?? requestedQueue?.currentTrack;
        const signal = this.runtimes.get(guildId)?.sessionAbort?.signal;
        return this.runWithTransitionLock(guildId, async () => {
            const queue = this.queues.get(guildId);
            if (
                !queue ||
                queue !== requestedQueue ||
                signal?.aborted ||
                !queue.player ||
                !expectedTrack ||
                queue.currentTrack !== expectedTrack ||
                queue.isReconnecting ||
                !queue.connection ||
                queue.connection.state.status !== VoiceConnectionStatus.Ready
            ) {
                log.warn(`Seek impossible pour guild: ${guildId}`);
                return null;
            }

            // Le déplacement est relatif à la dernière position confirmée, y compris si
            // une autre commande ou une reprise nous précédait sous le verrou.
            const previousPosition = this.getCurrentTime(guildId);
            const target = relative ? previousPosition + seconds : seconds;
            if (!Number.isFinite(target)) return null;
            const max = expectedTrack.duration > 0 ? Math.max(0, Math.floor(expectedTrack.duration) - 1) : Infinity;
            const clamped = Math.max(0, Math.min(Math.floor(target), max));
            const previousResource = this.runtime(guildId).activeResource;
            const recovery: PlaybackRecoveryContext = {
                signal: this.getQueueSessionSignal(guildId),
                transitionNonce: this.bumpTransitionNonce(guildId),
                track: expectedTrack,
            };
            if (await this.resumeCurrentTrack(queue, clamped, recovery)) return clamped;
            if (!this.isRecoveryCurrent(queue, recovery)) return null;
            if (previousResource && this.runtime(guildId).activeResource === previousResource) {
                // Une erreur de préparation a laissé le lecteur précédent intact.
                incidentJournal.record(randomUUID(), 'source', 'failed', 'resource_failed');
                return null;
            }

            // La ressource initiale a déjà été remplacée. Une seule tentative de
            // retour à la position antérieure, sans bloquer la file en cas d'échec.
            const recovered = previousResource &&
                await this.retryInterruptedPlayback(queue, previousPosition, recovery, 'start_timeout');
            if (!recovered && this.isRecoveryCurrent(queue, recovery)) this.handleTrackEnd(queue);
            return null;
        });
    }

    /** Un arrêt en attente de Discord ne doit pas effacer un ajout plus récent. */
    keepNewerRequests(queue: GuildQueue, keep: (track: Track) => boolean, order: number): void {
        const { guildId } = queue;
        if (this.getQueue(guildId) !== queue) return;
        const upcoming = queue.tracks.filter(keep);
        const target = this.getPlaybackTarget(guildId);
        if (target && keep(target)) {
            this.runtime(guildId).commandEpoch = order;
            queue.tracks = upcoming;
            this.queueEdited(queue);
            this.pruneCache();
            return;
        }
        this.stop(guildId, order);
        if (upcoming.length) {
            this.addTracks(guildId, upcoming);
            this.scheduleNext(queue);
        }
    }

    /** Arrete la lecture et vide la file d'attente. */
    stop(guildId: string, order = this.nextCommandOrder()): boolean {
        log.debug(`stop() appele pour guild: ${guildId}`);
        const queue = this.queues.get(guildId);
        if (!queue) {
            log.warn('Queue non trouvee');
            return false;
        }

        const trackCount = queue.tracks.length;
        this.runtime(guildId).commandEpoch = order;
        // Stop only ends playback. /leave and deleteQueue own intentional disconnection.
        queue.isManualDisconnect = false;
        queue.shouldKeepConnection = true;
        this.setPlayback(queue, 'stopping');
        queue.tracks = [];
        queue.currentTrack = null;
        queue.isReconnecting = false;
        queue.reconnectAttempts = 0;
        queue.startedAt = null;
        queue.pausedAt = null;
        queue.totalPausedTime = 0;
        this.beginQueueSession(guildId);
        this.teardownActiveResource(guildId);
        this.clearTrackRecovery(guildId);
        this.clearGuildWarmup(guildId);
        this.clearBufferingWatchdog(guildId);
        void audioWrapper.cleanupGuildTemp(guildId);

        if (queue.player) {
            queue.player.stop(true);
        }

        this.clearLyrics(queue);
        this.pruneCache();
        this.emit('queueStopped', queue);
        log.info(`Lecture arretee, ${trackCount} pistes supprimees de la queue`);
        setTimeout(() => {
            if (queue.playback === 'stopping') {
                this.setPlayback(queue, 'idle');
            }
        }, 1000);
        return true;
    }

    /** Le titre est encore dans la file tant que Playing n'a pas été confirmé. */
    getPlaybackTarget(guildId: string): Track | null {
        const queue = this.queues.get(guildId);
        if (!queue) return null;
        return queue.currentTrack ?? (queue.playback === 'starting' ? this.runtime(guildId).startingTrack : null);
    }

    /**
     * Passe a la piste suivante
     */
    skip(guildId: string): boolean {
        log.debug(`skip() appele pour guild: ${guildId}`);
        const queue = this.queues.get(guildId);
        if (!queue) {
            log.trace('Skip impossible');
            return false;
        }

        const runtime = this.runtime(guildId);
        const pending = runtime.pendingStart;
        const hadCurrentTrack = Boolean(queue.currentTrack);
        // Piste en cours de démarrage : remise au player (pending) ou encore en résolution.
        const startingTrack = pending?.track ?? (queue.playback === 'starting' ? runtime.startingTrack : null);
        if (!hadCurrentTrack && !startingTrack) return false;
        log.info('Passage à la piste suivante');
        queue.isReconnecting = false;
        queue.reconnectAttempts = 0;
        this.beginQueueSession(guildId);
        runtime.pendingStart = null;
        if (startingTrack) {
            const startingIndex = queue.tracks.indexOf(startingTrack);
            if (startingIndex >= 0) {
                queue.tracks.splice(startingIndex, 1);
            }
        }
        this.teardownActiveResource(guildId);
        this.clearBufferingWatchdog(guildId);
        queue.player?.stop(true);
        if (!queue.currentTrack && startingTrack) {
            this.scheduleNext(queue);
        } else if (hadCurrentTrack) {
            runtime.lastTrackEnd = null;
            this.handleTrackEnd(queue);
        }
        return true;
    }

    private scheduleNext(queue: GuildQueue): void {
        if (this.queues.get(queue.guildId) !== queue) return;
        void this.playNext(queue.guildId).catch(() => {
            log.warn('Démarrage automatique interrompu');
        });
    }

    private queueEdited(queue: GuildQueue): void {
        const runtime = this.runtime(queue.guildId);
        if (queue.playback === 'starting' && runtime.startingTrack && queue.tracks[0] !== runtime.startingTrack) {
            const buffering = !!runtime.pendingStart;
            this.beginQueueSession(queue.guildId);
            this.teardownActiveResource(queue.guildId);
            this.clearBufferingWatchdog(queue.guildId);
            if (buffering) queue.player?.stop(true);
            this.scheduleNext(queue);
        }
        this.emit('queueChanged', queue);
        this.refreshWarmup(queue);
    }

    /**
     * Supprime une piste de la file d'attente (index 0-based)
     */
    removeTrackAt(guildId: string, index: number): Track | null {
        const queue = this.queues.get(guildId);
        if (!queue) {
            log.warn(`Queue non trouvee pour guild: ${guildId}`);
            return null;
        }
        if (index < 0 || index >= queue.tracks.length) {
            log.warn(`Index hors limites pour suppression: ${index}`);
            return null;
        }

        const removed = queue.tracks.splice(index, 1)[0] ?? null;
        this.queueEdited(queue);
        if (removed) {
            log.info('Piste supprimée');
        }
        this.pruneCache();
        return removed;
    }

    /**
     * Supprime une plage de pistes (start inclus, end exclus)
     */
    removeTracksRange(guildId: string, start: number, end: number): number {
        const queue = this.queues.get(guildId);
        if (!queue) {
            log.warn(`Queue non trouvee pour guild: ${guildId}`);
            return 0;
        }
        const safeStart = Math.max(0, Math.min(start, queue.tracks.length));
        const safeEnd = Math.max(safeStart, Math.min(end, queue.tracks.length));
        const count = safeEnd - safeStart;
        if (count <= 0) return 0;

        queue.tracks.splice(safeStart, count);
        this.queueEdited(queue);
        log.info(`Suppression de ${count} piste(s) de la queue`);
        this.pruneCache();
        return count;
    }

    /**
     * Vide la file d'attente (sans stopper la lecture en cours)
     */
    clearUpcoming(guildId: string): number {
        const queue = this.queues.get(guildId);
        if (!queue) {
            log.warn(`Queue non trouvee pour guild: ${guildId}`);
            return 0;
        }
        const count = queue.tracks.length;
        queue.tracks = [];
        log.info(`File d'attente videe (${count} piste(s) supprimee(s))`);
        this.queueEdited(queue);
        this.pruneCache();
        return count;
    }

    /**
     * Deplace une piste dans la file d'attente
     */
    moveTrack(guildId: string, fromIndex: number, toIndex: number): boolean {
        const queue = this.queues.get(guildId);
        if (!queue) {
            log.warn(`Queue non trouvee pour guild: ${guildId}`);
            return false;
        }
        if (fromIndex < 0 || fromIndex >= queue.tracks.length) {
            log.warn(`Index source hors limites: ${fromIndex}`);
            return false;
        }

        const clampedTo = Math.max(0, Math.min(toIndex, queue.tracks.length - 1));
        if (fromIndex === clampedTo) {
            return true;
        }

        const track = queue.tracks.splice(fromIndex, 1)[0];
        if (!track) return false;

        const insertAt = clampedTo >= queue.tracks.length ? queue.tracks.length : clampedTo;
        queue.tracks.splice(insertAt, 0, track);
        this.queueEdited(queue);
        log.info(`Piste déplacée (${fromIndex} -> ${insertAt})`);
        return true;
    }
    /**
     * Supprime les messages de paroles en cours
     */
    clearLyrics(queue: GuildQueue, trackId?: string | null): void {
        if (queue.lyricsMessages.length === 0) {
            queue.lyricsTrackId = null;
            return;
        }

        if (trackId && queue.lyricsTrackId && queue.lyricsTrackId !== trackId) {
            return;
        }

        const messages = queue.lyricsMessages;
        queue.lyricsMessages = [];
        queue.lyricsTrackId = null;

        for (const message of messages) {
            message.delete().catch(() => {});
        }
    }

    /**
     * Obtient le temps de lecture actuel en secondes
     */
    getCurrentTime(guildId: string): number {
        const queue = this.queues.get(guildId);
        if (!queue) return 0;
        const frozen = this.runtime(guildId).volumePause;
        if (frozen) return frozen.position;

        if (queue.startedAt) {
            const now = queue.playback === 'paused' && queue.pausedAt ? queue.pausedAt : Date.now();
            return Math.max(0, Math.floor((now - queue.startedAt - queue.totalPausedTime) / 1000));
        }

        const resource = this.runtime(guildId).activeResource;
        if (!resource || !queue.currentTrack) {
            return 0;
        }

        const metadata = resource.metadata as { startSeconds?: number } | undefined;
        const baseSeconds = Number.isFinite(metadata?.startSeconds) ? metadata?.startSeconds ?? 0 : 0;
        const fallbackSeconds = Math.max(0, Math.floor(baseSeconds + resource.playbackDuration / 1000));
        if (Number.isFinite(queue.currentTrack.duration) && queue.currentTrack.duration > 0) {
            return Math.min(fallbackSeconds, queue.currentTrack.duration);
        }

        return fallbackSeconds;
    }

    /**
     * Obtient toutes les files d'attente actives
     */
    getAllQueues(): Map<string, GuildQueue> {
        return this.queues;
    }

    /**
     * Vérifie si un serveur a une file d'attente active
     */
    hasQueue(guildId: string): boolean {
        return this.queues.has(guildId);
    }

    private getActiveTrackIds(): Set<string> {
        const ids = new Set<string>();
        for (const queue of this.queues.values()) {
            if (queue.currentTrack) {
                ids.add(queue.currentTrack.id);
            }
            for (const track of queue.tracks) {
                ids.add(track.id);
            }
        }
        return ids;
    }

    private pruneCache(): void {
        // Le mixeur appelle completeCrossfade pendant la production des trames PCM.
        // Regrouper les demandes du tour courant et lire les files au dernier moment.
        if (this.cacheSweepPending) return;
        this.cacheSweepPending = true;
        setImmediate(() => {
            this.cacheSweepPending = false;
            try {
                mediaCacheManager.clearUnused(this.getActiveTrackIds());
            } catch {
                log.warn('Nettoyage du cache audio impossible');
            }
        });
    }

    private bumpTransitionNonce(guildId: string): number {
        const next = this.runtime(guildId).transitionNonce + 1;
        this.runtime(guildId).transitionNonce = next;
        return next;
    }

    private isTransitionCurrent(guildId: string, nonce: number): boolean {
        return this.runtime(guildId).transitionNonce === nonce;
    }

    private teardownActiveResource(guildId: string): void {
        const resource = this.runtime(guildId).activeResource;
        if (!resource) {
            return;
        }

        const runtime = this.runtime(guildId);
        if (runtime.volumePause?.resource === resource) runtime.volumePause = null;
        if (runtime.confirmation?.resource === resource) runtime.confirmation.controller.abort();
        runtime.retiredResources.add(resource);
        const pending = this.runtime(guildId).pendingStart;
        if (pending?.resource === resource) {
            this.runtime(guildId).pendingStart = null;
        }
        audioWrapper.teardownResource(resource);
        this.runtime(guildId).activeResource = null;
        this.runtime(guildId).crossfadeNext = null;
    }

    private replaceActiveResource(queue: GuildQueue, resource: AudioResource): void {
        if (!queue.player) {
            throw new Error('Player non disponible');
        }

        this.teardownActiveResource(queue.guildId);
        this.runtime(queue.guildId).activeResource = resource;
        audioWrapper.watchCrossfadeWindow(resource, () => this.syncCrossfade(queue));
        queue.player.play(resource);
    }

    private getActiveResourceTrackId(guildId: string): string | null {
        const resource = this.runtime(guildId).activeResource;
        if (!resource) {
            return null;
        }

        const metadata = resource.metadata as { trackId?: string } | undefined;
        return metadata?.trackId ?? null;
    }

    private shouldIgnorePlayerResourceError(guildId: string, resource?: AudioResource | null): boolean {
        if (!resource) return false;
        const runtime = this.runtime(guildId);
        return runtime.retiredResources.has(resource) || (!!runtime.activeResource && runtime.activeResource !== resource);
    }

    private clearGuildWarmup(guildId: string): void {
        void audioWrapper.preloadTracks(guildId, []);
        void audioWrapper.cancelGuildWarmups(guildId);
        const warmedTrackId = this.runtime(guildId).warmedTrackId;
        if (!warmedTrackId) {
            return;
        }

        audioWrapper.clearWarmResource(guildId, warmedTrackId);
        this.runtime(guildId).warmedTrackId = null;
    }

    private refreshWarmup(queue: GuildQueue): void {
        this.syncCrossfade(queue);
        const nextTrack = queue.tracks[0] ?? null;
        const previousWarmTrackId = this.runtime(queue.guildId).warmedTrackId;

        if (!nextTrack) {
            if (previousWarmTrackId) {
                audioWrapper.clearWarmResource(queue.guildId, previousWarmTrackId);
                this.runtime(queue.guildId).warmedTrackId = null;
            }
            void audioWrapper.preloadTracks(queue.guildId, []);
            return;
        }

        if (previousWarmTrackId && previousWarmTrackId !== nextTrack.id) {
            audioWrapper.clearWarmResource(queue.guildId, previousWarmTrackId);
        }

        this.runtime(queue.guildId).warmedTrackId = nextTrack.id;
        const cacheCandidates = queue.tracks.slice(0, config.audio.cacheAhead);
        void audioWrapper.preloadTracks(queue.guildId, cacheCandidates);
        void audioWrapper.warmTrack(queue.guildId, nextTrack);
    }

    /**
     * Aligne le fondu préparé sur la file : annule celui d'une piste qui n'est plus
     * la suivante, et prépare celui de la suivante dès que la fin de piste est connue.
     */
    private syncCrossfade(queue: GuildQueue): void {
        const runtime = this.runtime(queue.guildId);
        const resource = runtime.activeResource;
        if (!resource || this.queues.get(queue.guildId) !== queue) {
            return;
        }

        const nextTrack = queue.tracks[0] ?? null;
        if (runtime.crossfadeNext && runtime.crossfadeNext !== nextTrack) {
            audioWrapper.cancelCrossfade(resource);
            runtime.crossfadeNext = null;
        }
        if (
            !nextTrack ||
            nextTrack.isLive ||
            runtime.crossfadeNext ||
            !queue.currentTrack ||
            !audioWrapper.isCrossfadeWindowOpen(resource)
        ) {
            return;
        }

        runtime.crossfadeNext = nextTrack;
        void this.prepareCrossfade(queue, resource, nextTrack).catch((error) => {
            log.warn('Préparation du fondu enchaîné impossible', error);
        });
    }

    private async prepareCrossfade(queue: GuildQueue, resource: AudioResource, nextTrack: Track): Promise<void> {
        const guildId = queue.guildId;
        const runtime = this.runtime(guildId);
        const stillWanted = (): boolean =>
            this.queues.get(guildId) === queue &&
            runtime.activeResource === resource &&
            runtime.crossfadeNext === nextTrack &&
            queue.tracks[0] === nextTrack;

        const settings = await guildSettingsManager.getSettings(guildId);
        let attached = false;
        // Une piste ajoutée dans les dernières secondes n'a pas encore de source résolue :
        // on réessaie brièvement tant que la piste en cours n'est pas terminée.
        for (let attempt = 0; attempt < this.crossfadePrepareAttempts; attempt += 1) {
            if (settings.crossfadeSeconds <= 0 || !stillWanted()) {
                break;
            }
            attached = await audioWrapper.crossfadeInto(
                guildId,
                resource,
                nextTrack,
                settings.sponsorBlockEnabled,
                settings.crossfadeSeconds,
                () => stillWanted() && this.completeCrossfade(queue, nextTrack)
            );
            if (attached || !stillWanted() || !audioWrapper.isCrossfadeWindowOpen(resource)) {
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, this.crossfadeRetryDelayMs));
        }

        if (queue.currentTrack === nextTrack) {
            return; // Le fondu a déjà commencé.
        }
        if (!stillWanted()) {
            if (attached && runtime.activeResource === resource) {
                audioWrapper.cancelCrossfade(resource);
            }
            return;
        }
        if (!attached) {
            // Pas de source prête : la piste se termine normalement, transition gapless.
            runtime.crossfadeNext = null;
        }
    }

    /**
     * Appelé par le mixeur à l'instant où le fondu commence : la piste suivante
     * devient la piste courante sans que le lecteur ne s'arrête.
     */
    private completeCrossfade(queue: GuildQueue, nextTrack: Track): boolean {
        const previousTrack = queue.currentTrack;
        if (!previousTrack || !isPlaybackActive(queue) || queue.tracks[0] !== nextTrack) {
            return false;
        }

        const runtime = this.runtime(queue.guildId);
        queue.tracks.shift();
        runtime.crossfadeNext = null;
        runtime.lastTrackEnd = null;
        this.clearBufferingWatchdog(queue.guildId);
        this.clearTrackRecovery(queue.guildId);
        runtime.crossfadedTrack = nextTrack;
        queue.currentTrack = nextTrack;
        queue.startedAt = Date.now();
        queue.pausedAt = queue.playback === 'paused' ? Date.now() : null;
        queue.totalPausedTime = 0;
        log.info('Fondu enchaîné');

        try {
            audioWrapper.clearFromCache(queue.guildId, previousTrack.id);
            this.clearLyrics(queue, previousTrack.id);
            this.pruneCache();
            this.emit('trackEnd', queue, previousTrack);
            this.emit('trackStart', queue);
            this.refreshWarmup(queue);
        } catch (error) {
            // Ce code s'exécute dans le chemin audio : une erreur d'affichage ne doit pas couper le son.
            log.warn('Erreur après le début du fondu enchaîné', error);
        }
        return true;
    }

    private clearTrackRecovery(guildId: string): void {
        const runtime = this.runtime(guildId);
        runtime.recoveredTrack = null;
        runtime.recoveryOperationId = null;
        runtime.crossfadedTrack = null;
    }

    /**
     * Un flux qui s'arrête bien avant la fin de la piste n'est pas une piste terminée :
     * sa source a lâché (URL directe coupée par le serveur, source de fondu tarie).
     * On relance la piste une fois à la position atteinte, en écartant l'URL directe
     * au profit de yt-dlp, au lieu de la déclarer en échec ou de passer à la suivante.
     */
    private recoverInterruptedTrack(queue: GuildQueue, endedEarly: boolean): boolean {
        const runtime = this.runtime(queue.guildId);
        const track = queue.currentTrack;
        const crossfaded = !!track && runtime.crossfadedTrack === track;
        runtime.crossfadedTrack = null;
        if (!track || (!crossfaded && !endedEarly) || runtime.recoveredTrack === track) {
            return false;
        }

        const position = this.getCurrentTime(queue.guildId);
        if (!Number.isFinite(track.duration) || track.duration <= 0 || position >= track.duration - 10) {
            return false;
        }

        log.warn('Flux interrompu avant la fin de la piste, reprise via yt-dlp', {
            guildId: queue.guildId,
            trackId: track.id,
            position,
            duration: track.duration,
            afterCrossfade: crossfaded,
        });
        const interrupted = runtime.activeResource;
        const recovery = this.captureRecoveryContext(queue);
        void this.runWithTransitionLock(queue.guildId, async () => {
            if (!this.isRecoveryCurrent(queue, recovery) || runtime.activeResource !== interrupted) return;
            runtime.recoveredTrack = track;
            runtime.recoveryOperationId = randomUUID();
            runtime.lastTrackEnd = null;
            audioWrapper.markDirectStreamUnreliable(queue.guildId, track.id);
            const resumed = await this.retryInterruptedPlayback(queue, position, recovery,
                'stream_ended_early', runtime.recoveryOperationId);
            if (!resumed && this.isRecoveryCurrent(queue, recovery)) {
                this.emit('trackFailed', queue, track, 'stream_ended_early');
                this.handleTrackEnd(queue);
            }
        }).catch((error) => {
            log.warn('Reprise de la piste impossible', error);
        });
        return true;
    }

    private async retryInterruptedPlayback(
        queue: GuildQueue, offset: number, recovery: PlaybackRecoveryContext,
        reason: 'stream_ended_early' | 'start_timeout' | 'buffering_timeout' | 'disconnected',
        operationId: string = randomUUID()
    ): Promise<boolean> {
        if (!this.isRecoveryCurrent(queue, recovery)) return false;
        incidentJournal.record(operationId, 'playback', 'retry', reason);
        const resumed = await this.resumeCurrentTrack(queue, offset, recovery).catch(() => false);
        const current = this.isRecoveryCurrent(queue, recovery);
        const outcome = !current ? 'cancelled' : resumed ? 'recovered' : 'failed';
        incidentJournal.record(operationId, 'playback', outcome, reason);
        return resumed && current;
    }

    private stopVoiceChannelMonitor(guildId: string): void {
        const monitor = this.runtime(guildId).voiceChannelMonitor;
        if (!monitor) {
            return;
        }

        clearTimeout(monitor);
        this.runtime(guildId).voiceChannelMonitor = null;
    }

    private async runWithTransitionLock<T>(guildId: string, callback: () => Promise<T>): Promise<T> {
        const previous = this.runtime(guildId).transitionLock ?? Promise.resolve();

        let release: (() => void) | undefined;
        const current = new Promise<void>((resolve) => {
            release = () => resolve();
        });
        const pending = previous
            .catch(() => undefined)
            .then(() => current);

        this.runtime(guildId).transitionLock = pending;
        await previous.catch(() => undefined);

        try {
            return await callback();
        } finally {
            if (release) {
                release();
            }
            const lock = this.runtime(guildId).transitionLock;
            if (lock === pending) {
                this.runtime(guildId).transitionLock = null;
            }
        }
    }

    private beginQueueSession(guildId: string): AbortSignal {
        const previous = this.runtime(guildId).sessionAbort;
        previous?.abort();
        const queue = this.queues.get(guildId);
        if (queue?.playback === 'starting') {
            // Le démarrage en vol dépendait de cette session : il est annulé.
            this.setPlayback(queue, 'idle');
        }
        const controller = new AbortController();
        this.runtime(guildId).sessionAbort = controller;
        this.bumpTransitionNonce(guildId);
        return controller.signal;
    }

    private invalidateQueueSession(guildId: string): void {
        this.runtime(guildId).sessionAbort?.abort();
        this.runtime(guildId).sessionAbort = null;
        this.bumpTransitionNonce(guildId);
    }

    private getQueueSessionSignal(guildId: string): AbortSignal {
        const existing = this.runtime(guildId).sessionAbort;
        if (existing) {
            return existing.signal;
        }
        return this.beginQueueSession(guildId);
    }

    private captureRecoveryContext(queue: GuildQueue): PlaybackRecoveryContext {
        return {
            signal: this.getQueueSessionSignal(queue.guildId),
            transitionNonce: this.runtime(queue.guildId).transitionNonce,
            track: queue.currentTrack,
        };
    }

    private isRecoveryCurrent(queue: GuildQueue, recovery: PlaybackRecoveryContext): boolean {
        return (
            !recovery.signal.aborted &&
            !queue.isManualDisconnect &&
            this.queues.get(queue.guildId) === queue &&
            this.isTransitionCurrent(queue.guildId, recovery.transitionNonce) &&
            queue.currentTrack === recovery.track
        );
    }

    private startBufferingWatchdog(queue: GuildQueue): void {
        this.clearBufferingWatchdog(queue.guildId);
        const resource = this.runtime(queue.guildId).activeResource;
        const recovery = this.captureRecoveryContext(queue);
        const expectedTrack = recovery.track;
        if (!resource || !expectedTrack) {
            return;
        }

        const timer = setTimeout(() => {
            if (this.runtime(queue.guildId).bufferingWatchdog === timer) {
                this.runtime(queue.guildId).bufferingWatchdog = null;
            }
            void this.runWithTransitionLock(queue.guildId, async () => {
                const activeQueue = this.queues.get(queue.guildId);
                if (
                    activeQueue !== queue ||
                    !queue.player ||
                    queue.player.state.status !== AudioPlayerStatus.Buffering ||
                    this.runtime(queue.guildId).activeResource !== resource ||
                    !this.isRecoveryCurrent(queue, recovery)
                ) {
                    return;
                }

                const resumeOffset = this.getCurrentTime(queue.guildId);
                log.warn(`Buffering bloqué depuis ${this.bufferingTimeoutMs}ms, recréation de la ressource`, {
                    guildId: queue.guildId,
                    resumeOffset,
                });
                const recovered = await this.retryInterruptedPlayback(queue, resumeOffset, recovery, 'buffering_timeout');
                if (!recovered && this.isRecoveryCurrent(queue, recovery)) {
                    this.handleTrackEnd(queue);
                }
            });
        }, this.bufferingTimeoutMs);
        timer.unref();
        this.runtime(queue.guildId).bufferingWatchdog = timer;
    }

    private clearBufferingWatchdog(guildId: string): void {
        const timer = this.runtime(guildId).bufferingWatchdog;
        if (!timer) {
            return;
        }
        clearTimeout(timer);
        this.runtime(guildId).bufferingWatchdog = null;
    }

    private markIntentionalConnectionDestroy(guildId: string, connection: VoiceConnection): void {
        this.runtime(guildId).intentionalConnectionDestroy.add(connection);
    }

    private consumeIntentionalConnectionDestroy(guildId: string, connection: VoiceConnection): boolean {
        return this.runtime(guildId).intentionalConnectionDestroy.delete(connection);
    }
}

export const queueManager = new QueueManager();

runtimeTelemetry.setActivePlaybackProbe(() => {
    let active = 0;
    for (const queue of queueManager.getAllQueues().values()) {
        if (queue.currentTrack && queue.playback === 'playing' &&
            queue.player?.state.status === AudioPlayerStatus.Playing &&
            queue.connection?.state.status === VoiceConnectionStatus.Ready) active++;
    }
    return active;
});
