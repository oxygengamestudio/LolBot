import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonInteraction,
    ButtonStyle,
    ComponentType,
    GuildMember,
    MessageFlags,
} from 'discord.js';
import { queueManager } from './QueueManager.js';
import { queueViewManager } from './QueueViewManager.js';
import { buildTrackLyricsQuery, sendLyrics } from '../utils/lyrics.js';
import { config } from '../config.js';
import { resolveLocale, t } from '../utils/i18n.js';
import { logger } from '../utils/Logger.js';
import { guildSettingsManager } from './GuildSettingsManager.js';
import type { GuildQueue, Track } from '../types/index.js';
import { safeContent } from '../utils/text.js';
import { ensureCanUseBot, ensureSameVoiceChannel, replyEphemeral } from '../utils/commandHelpers.js';
import { capturePlaybackControl } from './PendingPlaybackCommands.js';

const log = logger.createModuleLogger('NowPlaying');

type RenderRequest = 'createOrUpdate' | 'control' | 'refresh';

function mergeRequest(current: RenderRequest, incoming: RenderRequest): RenderRequest {
    return current === 'createOrUpdate' || incoming === 'refresh' ? current : incoming;
}

interface PendingUpdate {
    request: RenderRequest;
    done: Promise<void>;
    resolve: () => void;
}

class NowPlayingManager {
    private updateIntervals: Map<string, NodeJS.Timeout> = new Map();
    private pendingUpdates = new Map<GuildQueue, PendingUpdate>();
    private pendingActions = new Map<GuildQueue, PendingUpdate>();
    private preferRefresh = false;
    private retryTimers = new Map<string, { queue: GuildQueue; timer: NodeJS.Timeout; request: RenderRequest }>();
    private retryAttempts: Map<string, number> = new Map();
    private nowPlayingDeletes: Map<string, Promise<void>> = new Map();
    private renders = new WeakMap<GuildQueue, Promise<void>>();
    private controls = new WeakMap<GuildQueue, { token: string; track: Track; epoch: number }>();
    private nextToken = 0;
    private confirmedCards = new WeakMap<GuildQueue, {
        message: NonNullable<GuildQueue['nowPlayingMessage']>;
        components: string;
    }>();
    private generations = new WeakMap<GuildQueue, number>();
    private updatesInFlight = 0;
    private editingGuilds = new Set<string>();
    private readonly maxConcurrentUpdates = 2;
    private readonly maxRetryAttempts = 5;
    private readonly retryBaseDelayMs = 1_000;
    private readonly retryMaxDelayMs = 30_000;
    private readonly retryJitterMs = 250;
    private readonly COLORS = {
        playing: 0x1DB954,
        paused: 0xFFA500,
        idle: 0x808080,
    };

    constructor() {
        log.info('NowPlayingManager initialise');

        queueManager.on('trackStart', (queue: GuildQueue) => this.onTrackStart(queue));
        queueManager.on('trackEnd', (queue: GuildQueue) => this.onTrackEnd(queue));
        queueManager.on('trackPaused', (queue: GuildQueue) => this.scheduleUpdate(queue, 'control'));
        queueManager.on('queueStopped', (queue: GuildQueue) => this.deleteNowPlaying(queue));
        queueManager.on('queueEmpty', (queue: GuildQueue) => this.deleteNowPlaying(queue));
        queueManager.on('queueDeleted', (guildId: string, queue?: GuildQueue) => {
            if (queue) void this.deleteNowPlaying(queue);
            else if (!queueManager.getQueue(guildId)) this.stopUpdateInterval(guildId);
        });
    }

    private async onTrackStart(queue: GuildQueue): Promise<void> {
        log.debug(`Track start: ${queue.currentTrack?.title}`);
        const track = queue.currentTrack;
        const message = queue.nowPlayingMessage;
        const generation = this.generations.get(queue) ?? 0;
        await this.createOrUpdateNowPlaying(queue);
        // New sends start their own interval, including retries and lyrics reposts.
        if (message && queue.nowPlayingMessage === message && track && this.isRenderCurrent(queue, generation, track)) {
            this.startUpdateInterval(queue);
        }
    }

    private onTrackEnd(queue: GuildQueue): void {
        log.debug('Track end');
        this.invalidateRender(queue);
        this.stopQueueUpdates(queue);
    }

    private isRenderCurrent(queue: GuildQueue, generation: number, track: Track): boolean {
        return queueManager.getQueue(queue.guildId) === queue && queue.currentTrack === track &&
            queue.playback !== 'stopping' && generation === (this.generations.get(queue) ?? 0);
    }

    private invalidateRender(queue: GuildQueue): void {
        this.generations.set(queue, (this.generations.get(queue) ?? 0) + 1);
        this.cancelPendingUpdate(queue);
        this.confirmedCards.delete(queue);
        this.controls.delete(queue);
    }

    private stopQueueUpdates(queue: GuildQueue): void {
        const activeQueue = queueManager.getQueue(queue.guildId);
        if (!activeQueue || activeQueue === queue) this.stopUpdateInterval(queue.guildId);
    }

    createOrUpdateNowPlaying(queue: GuildQueue): Promise<void> {
        return this.requestRender(queue, 'createOrUpdate');
    }

    async updateNowPlaying(queue: GuildQueue, request: 'refresh' | 'control' = 'refresh'): Promise<void> {
        // A pause during the initial send must refresh the card once it exists.
        if (!queue.nowPlayingMessage && !this.renders.has(queue)) return;
        await this.requestRender(queue, request);
    }

    private async requestRender(queue: GuildQueue, request: RenderRequest): Promise<void> {
        if (!queue.currentTrack || queue.playback === 'stopping' || queueManager.getQueue(queue.guildId) !== queue) return;
        const retry = this.retryTimers.get(queue.guildId);
        if (retry?.queue === queue) {
            retry.request = mergeRequest(retry.request, request);
            return;
        }
        if (retry) this.clearRetryState(queue.guildId);

        const pending = this.pendingActions.get(queue) ?? this.pendingUpdates.get(queue);
        if (pending) {
            pending.request = mergeRequest(pending.request, request);
            // A promoted refresh joins the tail once, keeping the original waiters.
            if (request !== 'refresh' && this.pendingUpdates.delete(queue)) this.pendingActions.set(queue, pending);
            return pending.done;
        }

        let resolve!: () => void;
        const done = new Promise<void>(finish => { resolve = finish; });
        const updates = request === 'refresh' ? this.pendingUpdates : this.pendingActions;
        updates.set(queue, { request, done, resolve });
        this.pumpUpdates();
        return done;
    }

    private cancelPendingUpdate(queue: GuildQueue): void {
        const updates = this.pendingActions.has(queue) ? this.pendingActions : this.pendingUpdates;
        const pending = updates.get(queue);
        updates.delete(queue);
        pending?.resolve();
    }

    private scheduleUpdate(queue: GuildQueue, request: 'refresh' | 'control' = 'refresh'): void {
        void this.updateNowPlaying(queue, request);
    }

    private takeReady(updates: Map<GuildQueue, PendingUpdate>): [GuildQueue, PendingUpdate] | undefined {
        for (const entry of updates) {
            const [queue] = entry;
            const { guildId } = queue;
            if (queueManager.getQueue(guildId) !== queue) {
                this.cancelPendingUpdate(queue);
                continue;
            }
            // An obsolete send may finish alongside a replacement session, but edits
            // for the same guild never overlap. Leave busy queues in FIFO order.
            const editing = !!queue.nowPlayingMessage;
            if (this.renders.has(queue) || (editing && this.editingGuilds.has(guildId))) continue;
            updates.delete(queue);
            return entry;
        }
    }

    private pumpUpdates(): void {
        // Alternate ready actions and progress ticks. Neither class reserves an idle slot.
        while (this.updatesInFlight < this.maxConcurrentUpdates) {
            const next = this.preferRefresh
                ? this.takeReady(this.pendingUpdates) ?? this.takeReady(this.pendingActions)
                : this.takeReady(this.pendingActions) ?? this.takeReady(this.pendingUpdates);
            if (!next) return;
            const [queue, pending] = next;
            const { guildId } = queue;
            const editing = !!queue.nowPlayingMessage;
            this.preferRefresh = pending.request !== 'refresh';
            this.renders.set(queue, pending.done);
            this.updatesInFlight++;
            if (editing) this.editingGuilds.add(guildId);
            const generation = this.generations.get(queue) ?? 0;
            void this.renderNowPlaying(queue, generation, pending.request).finally(() => {
                if (editing) this.editingGuilds.delete(guildId);
                this.updatesInFlight--;
                this.renders.delete(queue);
                pending.resolve();
                this.pumpUpdates();
            });
        }
    }

    private async renderNowPlaying(queue: GuildQueue, generation: number, request: RenderRequest): Promise<void> {
        const track = queue.currentTrack;
        if (!track || !this.isRenderCurrent(queue, generation, track)) {
            log.trace('Pas de track actuel, skip');
            return;
        }

        const messageAtStart = queue.nowPlayingMessage;
        if (!messageAtStart && request !== 'createOrUpdate') return;
        const isCurrent = () => queue.nowPlayingMessage === messageAtStart &&
            this.isRenderCurrent(queue, generation, track);
        try {
            const locale = await resolveLocale(queue.guildId);
            if (!isCurrent()) return;
            const components = this.createNowPlayingComponents(queue, locale);
            const serialized = JSON.stringify(components);
            let message = messageAtStart;
            if (message) {
                const confirmed = this.confirmedCards.get(queue);
                if (request !== 'createOrUpdate' && confirmed?.message === message && confirmed.components === serialized) {
                    return;
                }
                log.trace('Mise a jour du message Now Playing existant');
                await message.edit({
                    embeds: [],
                    components,
                    flags: MessageFlags.IsComponentsV2,
                    allowedMentions: { parse: [] },
                });
                if (!isCurrent()) return;
            } else {
                log.debug('Creation d\'un nouveau message Now Playing');
                message = await queue.textChannel.send({
                    components,
                    flags: MessageFlags.IsComponentsV2,
                    allowedMentions: { parse: [] },
                });
                if (!isCurrent()) {
                    await message.delete().catch(() => undefined);
                    return;
                }
                queue.nowPlayingMessage = message;
                this.startUpdateInterval(queue);
                log.info('Message Now Playing cree');
            }
            this.confirmedCards.set(queue, { message, components: serialized });
            this.clearRetryState(queue.guildId);
        } catch (error) {
            if (!isCurrent()) return;
            this.confirmedCards.delete(queue);
            log.error('Erreur lors de la mise a jour:', error);
            if (this.getDiscordErrorCode(error) === '10008' && messageAtStart) {
                queue.nowPlayingMessage = null;
                this.clearUpdateInterval(queue.guildId);
                return this.renderNowPlaying(queue, generation, 'createOrUpdate');
            }
            if (this.isPermanentDiscordError(error)) {
                this.abandonNowPlayingUpdates(queue, error);
                return;
            }
            this.scheduleRetry(queue, error, request);
        }
    }

    async deleteNowPlaying(queue: GuildQueue): Promise<void> {
        log.debug('Suppression du message Now Playing');
        this.stopQueueUpdates(queue);
        this.invalidateRender(queue);
        // Detach the exact message before awaiting Discord or an in-flight send.
        // A later track may publish its own card while this cleanup is pending.
        const message = queue.nowPlayingMessage;
        queue.nowPlayingMessage = null;
        const pendingRender = this.renders.get(queue);
        const pendingDelete = this.nowPlayingDeletes.get(queue.guildId);
        if (!message && !pendingRender) {
            if (pendingDelete) await pendingDelete;
            return;
        }

        const deletion = (async () => {
            await Promise.all([
                pendingDelete,
                pendingRender,
                message ? message.delete().then(
                    () => { log.info('Message Now Playing supprime'); },
                    () => { log.trace('Message deja supprime'); }
                ) : undefined,
            ]);
        })();
        this.nowPlayingDeletes.set(queue.guildId, deletion);

        try {
            await deletion;
        } finally {
            if (this.nowPlayingDeletes.get(queue.guildId) === deletion) {
                this.nowPlayingDeletes.delete(queue.guildId);
            }
        }
    }

    private createNowPlayingComponents(queue: GuildQueue, locale: 'en' | 'fr'): any[] {
        const track = queue.currentTrack!;
        const currentTime = queueManager.getCurrentTime(queue.guildId);
        const progress = this.createProgressBar(currentTime, track.duration);
        const currentTimeString = this.formatTime(currentTime);
        const totalTimeString = this.formatTime(track.duration);
        const progressLine = `\`${currentTimeString}\` ${progress} \`${totalTimeString}\``;
        const color = queue.playback === 'paused' ? this.COLORS.paused : this.COLORS.playing;
        const statusLabel = queue.playback === 'paused'
            ? `⏸️ ${t(locale, 'nowPlaying.status.paused')}`
            : `▶️ ${t(locale, 'nowPlaying.status.playing')}`;
        const squareCover = this.getSquareThumbnail(track.thumbnail);
        const sourceLine = track.provider === 'soundcloud'
            ? `☁️ SoundCloud${track.channelTitle ? ` · ${safeContent(track.channelTitle)}` : ''}`
            : null;
        const info = [
            `**${statusLabel}**`,
            `### [${safeContent(track.title)}](${track.url})`,
            sourceLine,
            progressLine,
            '',
            `**${t(locale, 'nowPlaying.field.info')}**`,
            `👤 <@${track.requestedById}>`,
            `📋 ${t(locale, 'nowPlaying.queueCount', { count: queue.tracks.length })}`,
            `🔊 ${queue.volume}%`,
            '',
            queue.playback === 'paused'
                ? t(locale, 'nowPlaying.footer.paused')
                : t(locale, 'nowPlaying.footer.playing'),
        ].filter((line): line is string => line !== null).join('\n');

        const displayComponents: any[] = [
            {
                type: ComponentType.TextDisplay,
                content: info,
            },
        ];

        if (squareCover) {
            displayComponents.push({
                type: ComponentType.MediaGallery,
                items: [
                    {
                        media: { url: squareCover },
                        description: safeContent(track.title).slice(0, 100),
                    },
                ],
            });
        }

        return [
            {
                type: ComponentType.Container,
                accent_color: color,
                components: [
                    ...displayComponents,
                    {
                        type: ComponentType.Separator,
                        divider: true,
                        spacing: 1,
                    },
                    this.createButtons(queue, locale).toJSON(),
                ],
            },
        ];
    }

    private createButtons(queue: GuildQueue, locale: 'en' | 'fr'): ActionRowBuilder<ButtonBuilder> {
        const epoch = queueManager.getCommandEpoch(queue.guildId);
        const track = queue.currentTrack!;
        let controls = this.controls.get(queue);
        if (!controls || controls.track !== track || controls.epoch !== epoch) {
            controls = { token: String(++this.nextToken), track, epoch };
            this.controls.set(queue, controls);
        }
        const id = (action: string) => `np_${action}:${controls.token}`;
        const playPauseButton = new ButtonBuilder()
            .setCustomId(id(queue.playback === 'paused' ? 'resume' : 'pause'))
            .setEmoji(queue.playback === 'paused' ? '▶️' : '⏸️')
            .setLabel(queue.playback === 'paused' ? t(locale, 'nowPlaying.button.resume') : t(locale, 'nowPlaying.button.pause'))
            .setStyle(queue.playback === 'paused' ? ButtonStyle.Success : ButtonStyle.Secondary);

        const skipButton = new ButtonBuilder()
            .setCustomId(id('skip'))
            .setEmoji('⏭️')
            .setLabel(t(locale, 'nowPlaying.button.skip'))
            .setStyle(ButtonStyle.Primary);

        const queueButton = new ButtonBuilder()
            .setCustomId(id('queue'))
            .setEmoji('📋')
            .setLabel(t(locale, 'nowPlaying.button.queue'))
            .setStyle(ButtonStyle.Secondary);

        const lyricsButton = new ButtonBuilder()
            .setCustomId(id('lyrics'))
            .setEmoji('🎤')
            .setLabel(t(locale, 'nowPlaying.button.lyrics'))
            .setStyle(ButtonStyle.Secondary);

        const stopButton = new ButtonBuilder()
            .setCustomId(id('stop'))
            .setEmoji('⏹️')
            .setLabel(t(locale, 'nowPlaying.button.stop'))
            .setStyle(ButtonStyle.Danger);

        return new ActionRowBuilder<ButtonBuilder>()
            .addComponents(playPauseButton, skipButton, queueButton, lyricsButton, stopButton);
    }

    private createProgressBar(current: number, total: number): string {
        const barLength = 18;
        const safeTotal = Math.max(total, 1);
        const progress = Math.min(current / safeTotal, 1);
        const filled = Math.round(progress * barLength);
        let bar = '';
        for (let i = 0; i < barLength; i += 1) {
            bar += i < filled ? '▰' : '▱';
        }
        return `\`${bar}\``;
    }

    private formatTime(seconds: number): string {
        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        const secs = Math.floor(seconds % 60);

        if (hours > 0) {
            return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
        }
        return `${minutes}:${secs.toString().padStart(2, '0')}`;
    }

    private getSquareThumbnail(url: string): string {
        if (!url) {
            return url;
        }

        try {
            const parsed = new URL(url);
            if (parsed.protocol !== 'https:') {
                return '';
            }
            const host = parsed.hostname.toLowerCase();

            if (host.endsWith('ytimg.com') || host.endsWith('youtube.com') || host.endsWith('youtu.be')) {
                const source = `${parsed.hostname}${parsed.pathname}${parsed.search}`;
                const params = new URLSearchParams({
                    url: source,
                    w: '768',
                    h: '768',
                    fit: 'cover',
                    a: 'center',
                    output: 'jpg',
                });
                return `https://wsrv.nl/?${params.toString()}`;
            }
        } catch {
            return url;
        }

        return url;
    }

    private startUpdateInterval(queue: GuildQueue): void {
        const previousInterval = this.updateIntervals.get(queue.guildId);
        if (previousInterval) clearInterval(previousInterval);

        log.debug('Demarrage de l\'intervalle de mise a jour');
        const interval = setInterval(() => {
            const currentQueue = queueManager.getQueue(queue.guildId);
            if (currentQueue === queue && currentQueue.playback === 'playing') {
                this.scheduleUpdate(currentQueue);
            }
        }, config.audio.updateInterval);

        this.updateIntervals.set(queue.guildId, interval);
    }

    private clearUpdateInterval(guildId: string): void {
        const interval = this.updateIntervals.get(guildId);
        if (interval) {
            log.debug('Arret de l\'intervalle de mise a jour');
            clearInterval(interval);
            this.updateIntervals.delete(guildId);
        }
    }

    private stopUpdateInterval(guildId: string): void {
        this.clearUpdateInterval(guildId);
        this.clearRetryState(guildId);
    }

    private scheduleRetry(queue: GuildQueue, error: unknown, request: RenderRequest = 'refresh'): void {
        if (this.retryTimers.has(queue.guildId) || queueManager.getQueue(queue.guildId) !== queue) {
            return;
        }

        const previousAttempts = this.retryAttempts.get(queue.guildId) ?? 0;
        if (previousAttempts >= this.maxRetryAttempts) {
            log.error('Abandon des mises à jour Now Playing après épuisement des retries', {
                guildId: queue.guildId,
                attempts: previousAttempts,
            });
            this.abandonNowPlayingUpdates(queue, error);
            return;
        }

        const attempt = previousAttempts + 1;
        this.retryAttempts.set(queue.guildId, attempt);
        const action = this.pendingActions.get(queue);
        if (action) request = mergeRequest(request, action.request);
        this.cancelPendingUpdate(queue);
        const retryAfterSeconds = Number((error as { retry_after?: unknown })?.retry_after);
        const retryAfterMs = Number.isFinite(retryAfterSeconds) ? retryAfterSeconds * 1000 : 0;
        const exponentialMs = Math.min(this.retryMaxDelayMs, this.retryBaseDelayMs * 2 ** (attempt - 1));
        const jitterMs = Math.floor(Math.random() * this.retryJitterMs);
        const delayMs = Math.max(retryAfterMs, exponentialMs + jitterMs);

        log.warn(`Mise à jour Now Playing différée de ${delayMs}ms`, {
            guildId: queue.guildId,
            attempt,
        });
        const timer = setTimeout(() => {
            const retry = this.retryTimers.get(queue.guildId);
            if (retry?.timer !== timer) return;
            this.retryTimers.delete(queue.guildId);
            if (queueManager.getQueue(queue.guildId) === queue) {
                void this.requestRender(queue, retry.request);
            } else {
                this.retryAttempts.delete(queue.guildId);
            }
        }, delayMs);
        timer.unref?.();
        this.retryTimers.set(queue.guildId, { queue, timer, request });
    }

    private getDiscordErrorCode(error: unknown): string | null {
        const candidate = error as {
            code?: number | string;
            rawError?: { code?: number | string };
        };
        const code = candidate?.code ?? candidate?.rawError?.code;
        return code === undefined || code === null ? null : String(code);
    }

    private isPermanentDiscordError(error: unknown): boolean {
        const candidate = error as { status?: number; statusCode?: number; httpStatus?: number };
        const status = candidate?.status ?? candidate?.statusCode ?? candidate?.httpStatus;
        if (status === 401 || status === 403) {
            return true;
        }

        const code = this.getDiscordErrorCode(error);
        return code !== null && ['10003', '10004', '10008', '50001', '50013'].includes(code);
    }

    private clearRetryState(guildId: string): void {
        const retryTimer = this.retryTimers.get(guildId);
        if (retryTimer) {
            clearTimeout(retryTimer.timer);
            this.retryTimers.delete(guildId);
        }
        this.retryAttempts.delete(guildId);
    }

    private abandonNowPlayingUpdates(queue: GuildQueue, error: unknown): void {
        log.warn('Mises à jour Now Playing désactivées pour le message courant', {
            guildId: queue.guildId,
            code: this.getDiscordErrorCode(error),
        });
        queue.nowPlayingMessage = null;
        this.invalidateRender(queue);
        this.stopUpdateInterval(queue.guildId);
    }

    async handleButtonInteraction(interaction: ButtonInteraction): Promise<void> {
        log.debug(`Bouton: ${interaction.customId}`);

        const guildId = interaction.guildId;
        if (!guildId) {
            return;
        }

        const [action] = interaction.customId.split(':');
        const queue = queueManager.getQueue(guildId);
        const controls = queue && this.controls.get(queue);
        const message = queue?.nowPlayingMessage;
        const member = interaction.member as GuildMember;
        const stop = action === 'np_stop' && queue && member?.voice ? capturePlaybackControl(guildId, member) : null;
        if (action === 'np_stop' || action === 'np_resume') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        }

        const locale = await resolveLocale(guildId, interaction.locale);
        if (!queue) {
            await replyEphemeral(interaction, t(locale, 'queue.noQueue'));
            return;
        }

        if (!message?.id || message.id !== interaction.message.id || !controls ||
            interaction.customId !== `${action}:${controls.token}`) {
            await replyEphemeral(interaction, t(locale, 'queue.staleView'));
            return;
        }

        if (!(await ensureCanUseBot(interaction, member))) {
            return;
        }

        const requiresSameVoiceChannel = ['np_pause', 'np_resume', 'np_skip', 'np_stop'].includes(action);
        if (requiresSameVoiceChannel && !(await ensureSameVoiceChannel(interaction, member, queue.voiceChannel.id))) {
            return;
        }

        const settings = action === 'np_stop' ? await guildSettingsManager.getSettings(guildId) : null;

        // No await between validating the card and mutating the player. A track
        // can repeat on the same message, even with the very same Track object.
        const isCurrent = () => queueManager.getQueue(guildId) === queue &&
            queueManager.getCommandEpoch(guildId) === controls.epoch && this.controls.get(queue) === controls &&
            queue.nowPlayingMessage === message && queue.currentTrack === controls.track && queue.playback !== 'stopping';
        if (!isCurrent() ||
            (action === 'np_pause' && queue.playback !== 'playing') ||
            (action === 'np_resume' && queue.playback !== 'paused')) {
            await replyEphemeral(interaction, t(locale, 'queue.staleView'));
            return;
        }

        switch (action) {
            case 'np_pause':
                log.info('Pause via bouton');
                queueManager.pause(guildId);
                this.scheduleUpdate(queue, 'control');
                await replyEphemeral(interaction, '⏸️');
                break;

            case 'np_resume': {
                log.info('Resume via bouton');
                const resumed = await queueManager.resume(guildId);
                if (!isCurrent()) {
                    await replyEphemeral(interaction, t(locale, 'queue.staleView'));
                } else if (!resumed) {
                    await replyEphemeral(interaction, t(locale, 'resume.failed'));
                } else {
                    this.scheduleUpdate(queue, 'control');
                    await replyEphemeral(interaction, '▶️');
                }
                break;
            }

            case 'np_skip':
                log.info('Skip via bouton');
                if (queueManager.skip(guildId) && this.controls.get(queue) === controls) {
                    this.controls.delete(queue);
                }
                await replyEphemeral(interaction, '⏭️');
                break;

            case 'np_stop': {
                log.info('Stop via bouton');
                const result = settings && stop?.(settings.stayConnected || settings.stayConnectedAlways,
                    settings.preferredVoiceChannel);
                if (!result?.queue) {
                    await replyEphemeral(interaction, t(locale, result?.cancelled ? 'play.pendingCancelled' : 'queue.staleView'));
                    return;
                }
                await this.deleteNowPlaying(queue);
                await replyEphemeral(interaction, '⏹️');
                break;
            }

            case 'np_queue':
                await queueViewManager.show(interaction);
                break;

            case 'np_lyrics':
                await sendLyrics(interaction, buildTrackLyricsQuery(controls.track), queue);
                break;
        }
    }
}

export const nowPlayingManager = new NowPlayingManager();
