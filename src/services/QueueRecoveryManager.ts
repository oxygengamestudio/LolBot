import { randomUUID } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessageFlags, PermissionFlagsBits,
    type ButtonInteraction, type Client, type Message, type StageChannel, type TextChannel, type VoiceChannel } from 'discord.js';
import { queueManager } from './QueueManager.js';
import { PendingPlaybackCommand } from './PendingPlaybackCommands.js';
import { guildSettingsManager } from './GuildSettingsManager.js';
import { QueueRecoveryStore, RECOVERY_TTL, snapshotQueue, type QueueSnapshot } from './QueueRecoveryStore.js';
import { getFreshInteractionMember } from '../utils/commandHelpers.js';
import { canJoinVoiceChannel, canUseBot, isBotOwner } from '../utils/permissions.js';
import { logger } from '../utils/Logger.js';
import type { GuildQueue } from '../types/index.js';

const log = logger.createModuleLogger('QueueRecovery');
const WRITE_RETRIES = 2;
const STARTUP_CONCURRENCY = 4;
type Offer = { snapshot: QueueSnapshot; nonce: string; message: Message; timer: NodeJS.Timeout };
type Restore = {
    queue: GuildQueue;
    snapshot: QueueSnapshot;
    revision: number;
    epoch: number;
    connection: GuildQueue['connection'];
    previousTextChannel?: TextChannel;
    tracks?: GuildQueue['tracks'];
    failed: number;
};

export class QueueRecoveryManager {
    private store = new QueueRecoveryStore();
    private offers = new Map<string, Offer>();
    private writes = new Map<string, Promise<void>>();
    private timers = new Map<string, NodeJS.Timeout>();
    private pending = new Map<string, QueueSnapshot | null>();
    private busy = new Set<string>();
    private restoring = new Map<string, Restore>();
    private disabled = new Set<string>();
    private offering = new Map<string, { snapshot: QueueSnapshot; revision: number }>();
    private readonly pendingOfferSends = new Set<Promise<void>>();
    private revisions = new Map<string, number>();
    private closed = false;
    private client: Client | null = null;

    constructor(subscribe = true) {
        if (!subscribe) return;
        queueManager.on('trackFailed', (queue: GuildQueue, track: GuildQueue['currentTrack']) => {
            const restore = this.restoring.get(queue.guildId);
            if (restore?.queue === queue && restore.tracks && track === restore.snapshot.tracks[restore.failed]) {
                restore.failed++;
            }
        });
        for (const event of ['trackStart', 'trackAdded', 'tracksAdded', 'queueChanged', 'queueStopped', 'queueEmpty']) {
            queueManager.on(event, (queue: GuildQueue, tracks?: GuildQueue['tracks']) => {
                const restore = this.restoring.get(queue.guildId);
                if (restore?.queue === queue) {
                    // Our own batch and playNext exhausting failed tracks are provisional.
                    // A real addition, edit, stop or Playing transfers ownership to the session.
                    if (event === 'tracksAdded' && tracks && tracks === restore.tracks) return;
                    if (event === 'queueEmpty' && restore.tracks && this.pendingRestore(queue)) return;
                    this.restoring.delete(queue.guildId);
                }
                this.capture(queue, event === 'queueStopped');
            });
        }
        queueManager.on('queueDisconnecting', (queue: GuildQueue, manual: boolean, preserveRecovery?: boolean) => {
            const { guildId } = queue;
            if (this.closed || this.skipDisabled(guildId)) return;
            if (!manual && !queue.currentTrack && !queue.tracks.length &&
                (preserveRecovery || (queue.connection && this.offers.has(guildId)))) return;
            // Until Playing, the original offer and its timestamp are authoritative.
            if (!manual && this.pendingRestore(queue)) return;
            const snapshot = manual ? null : snapshotQueue(queue);
            this.stage(guildId, snapshot);
            void this.dismiss(guildId);
            void this.flush(guildId).catch(error => log.warn('Recovery save failed', error));
        });
    }

    private provisional(queue: GuildQueue): Restore | undefined {
        const restore = this.restoring.get(queue.guildId);
        if (restore?.queue !== queue || queue.isManualDisconnect || queue.currentTrack ||
            (queue.playback !== 'idle' && queue.playback !== 'starting')) return;
        if (!restore.tracks) return !queue.tracks.length && queue.playback === 'idle' ? restore : undefined;
        // /skip removes a starting track without a queueChanged event. Only failures
        // reported by playNext can consume tracks while this attempt still owns them.
        if (queue.tracks === restore.tracks && queue.tracks.length === restore.snapshot.tracks.length - restore.failed &&
            queue.tracks.every((track, i) => track === restore.snapshot.tracks[i + restore.failed])) return restore;
    }

    private pendingRestore(queue: GuildQueue) {
        const restore = this.provisional(queue);
        return restore?.revision === (this.revisions.get(queue.guildId) ?? 0) ? restore : undefined;
    }

    private ownsSession(restore: Restore): boolean {
        const { queue, snapshot, epoch, connection } = restore;
        const { guildId } = queue;
        return this.provisional(queue) === restore && queueManager.getCommandEpoch(guildId) === epoch &&
            queueManager.getQueue(guildId) === queue && !queue.isReconnecting &&
            queue.voiceChannel.id === snapshot.voiceChannelId && (!queue.connection || queue.connection === connection);
    }

    private release(restore: Restore): void {
        if (!this.ownsSession(restore)) return;
        const { queue } = restore;
        if (restore.previousTextChannel && queue.playback === 'idle') {
            // Le /join précédait le clic. Rendre la file vide à son propriétaire.
            if (restore.tracks) queue.tracks = [];
            queue.textChannel = restore.previousTextChannel;
            this.restoring.delete(queue.guildId);
            return;
        }
        queueManager.deleteQueue(queue.guildId, false);
    }

    private skipDisabled(guildId: string): boolean {
        // A cache reload may reveal that recovery was enabled in the meantime.
        if (guildSettingsManager.getCachedQueueRecoveryEnabled(guildId) !== false) {
            this.disabled.delete(guildId);
            return false;
        }
        if (!this.disabled.has(guildId)) {
            void this.disable(guildId).catch(error => log.warn('Recovery cleanup failed', error));
        }
        return true;
    }

    private async disable(guildId: string): Promise<void> {
        // Serialize deletion behind any in-flight atomic rename. Mark it pending
        // immediately so a burst of queue events cannot enqueue more deletions.
        if (!this.disabled.has(guildId)) {
            this.disabled.add(guildId);
            this.stage(guildId, null);
        }
        await Promise.all([this.dismiss(guildId), this.flush(guildId)]);
    }

    private stage(guildId: string, snapshot: QueueSnapshot | null): number {
        const revision = (this.revisions.get(guildId) ?? 0) + 1;
        this.revisions.set(guildId, revision);
        clearTimeout(this.timers.get(guildId));
        this.timers.delete(guildId);
        this.pending.set(guildId, snapshot);
        return revision;
    }

    private capture(queue: GuildQueue, stopped = false): void {
        const { guildId } = queue;
        if (this.closed || this.skipDisabled(guildId)) return;
        const revision = this.stage(guildId, stopped ? null : snapshotQueue(queue));
        void this.dismiss(guildId);
        if (stopped) void this.flush(guildId).catch(error => log.warn('Recovery cleanup failed', error));
        else this.schedule(guildId, revision, 500, WRITE_RETRIES);
    }

    private schedule(guildId: string, revision: number, delay: number, retries: number): void {
        const timer = setTimeout(() => {
            if (this.closed || this.revisions.get(guildId) !== revision || this.timers.get(guildId) !== timer) return;
            void this.flush(guildId, retries).catch(error => log.warn('Recovery save failed', error));
        }, delay);
        timer.unref();
        this.timers.set(guildId, timer);
    }

    private async flush(guildId: string, retries = WRITE_RETRIES): Promise<void> {
        clearTimeout(this.timers.get(guildId));
        this.timers.delete(guildId);
        const previous = this.writes.get(guildId) ?? Promise.resolve();
        const work = previous.catch(() => undefined).then(async () => {
            if (!this.pending.has(guildId)) return;
            const revision = this.revisions.get(guildId)!;
            let snapshot = this.pending.get(guildId) ?? null;
            this.pending.delete(guildId);
            try {
                const settings = await guildSettingsManager.getSettings(guildId);
                if (this.pending.has(guildId)) return;
                if (settings.queueRecoveryEnabled) this.disabled.delete(guildId);
                else {
                    this.disabled.add(guildId);
                    snapshot = null;
                }
                if (snapshot && Date.now() - snapshot.updatedAt >= RECOVERY_TTL) snapshot = null;
                await this.store.save(guildId, snapshot);
            } catch (error) {
                if (this.revisions.get(guildId) === revision && !this.pending.has(guildId)) {
                    this.disabled.delete(guildId);
                    this.pending.set(guildId, snapshot);
                    if (!this.closed && retries > 0) this.schedule(guildId, revision, 1_000, retries - 1);
                }
                throw error;
            }
            // The first successful write may be a retry. Never serialize Discord
            // calls with the writes, or block an opt-out behind a slow send.
            if (snapshot && !queueManager.hasQueue(guildId)) {
                void this.offer(snapshot, revision).catch(error => log.warn('Recovery offer failed', error));
            }
        });
        this.writes.set(guildId, work);
        try { await work; }
        finally { if (this.writes.get(guildId) === work) this.writes.delete(guildId); }
    }

    async start(client: Client, commandCleanup?: Promise<void>): Promise<void> {
        this.client = client;
        const guilds = client.guilds.cache.keys();
        const workers = Array.from({ length: STARTUP_CONCURRENCY - 1 }, () => this.startGuilds(guilds));
        // Réserver une place au nettoyage tant qu'il reste des serveurs à attribuer.
        // Le premier parcours terminé signale un itérateur épuisé ou un arrêt du bot.
        if (commandCleanup) await Promise.race([commandCleanup, ...workers]);
        if (!this.closed) workers.push(this.startGuilds(guilds));
        await Promise.all(workers);
    }

    private async startGuilds(guilds: IterableIterator<string>): Promise<void> {
        for (const guildId of guilds) {
            if (this.closed) return;
            try {
                const settings = await guildSettingsManager.getSettings(guildId);
                if (this.closed) return;
                if (!settings.queueRecoveryEnabled) {
                    await this.disable(guildId);
                    continue;
                }
                this.disabled.delete(guildId);
                if (this.pending.has(guildId) || this.writes.has(guildId)) continue;
                const revision = this.revisions.get(guildId) ?? 0;
                const snapshot = await this.store.load(guildId);
                if (this.closed || revision !== (this.revisions.get(guildId) ?? 0)) continue;
                if (snapshot) await this.offer(snapshot, revision);
                else {
                    this.stage(guildId, null);
                    await this.flush(guildId);
                }
            } catch (error) { log.warn(`Recovery unavailable for ${guildId}`, error); }
        }
    }

    private async offer(snapshot: QueueSnapshot, revision = this.revisions.get(snapshot.guildId) ?? 0): Promise<void> {
        const { guildId } = snapshot;
        if (this.closed || !this.client || this.offers.has(guildId) || revision !== (this.revisions.get(guildId) ?? 0)) return;
        // One sender per guild. New saves replace its pending work without blocking writes.
        const active = this.offering.get(guildId);
        if (active && active.revision >= revision) return;
        let request = { snapshot, revision };
        this.offering.set(guildId, request);
        if (active) return;
        try {
            while (!this.closed) {
                try { await this.sendOffer(request.snapshot, request.revision); }
                catch (error) { log.warn('Recovery offer failed', error); }
                const next = this.offering.get(guildId);
                if (!next || next === request) break;
                request = next;
            }
        } finally { this.offering.delete(guildId); }
    }

    private async sendOffer(snapshot: QueueSnapshot, revision: number): Promise<void> {
        const { guildId } = snapshot;
        const current = () => {
            const queue = queueManager.getQueue(guildId);
            return !this.closed && revision === (this.revisions.get(guildId) ?? 0) &&
                Date.now() - snapshot.updatedAt < RECOVERY_TTL && !queue?.currentTrack && !queue?.tracks.length &&
                guildSettingsManager.getCachedQueueRecoveryEnabled(guildId) !== false;
        };
        if (!this.client || !current()) return;
        const settings = await guildSettingsManager.getSettings(guildId);
        if (!settings.queueRecoveryEnabled || !current()) return;
        const channel = await this.client.guilds.cache.get(guildId)?.channels.fetch(snapshot.textChannelId);
        if (!channel || channel.type !== ChannelType.GuildText || !current()) return;
        const nonce = randomUUID();
        const fr = settings.locale === 'fr';
        const sending = channel.send({
            content: fr ? `Lecture interrompue. Reprendre les ${snapshot.tracks.length} pistes sauvegardees ? (24 h maximum)`
                : `Playback interrupted. Resume ${snapshot.tracks.length} saved tracks? (up to 24 hours)`,
            components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder().setCustomId(`recovery:resume:${nonce}`).setLabel(fr ? 'Reprendre' : 'Resume').setStyle(ButtonStyle.Primary),
                new ButtonBuilder().setCustomId(`recovery:discard:${nonce}`).setLabel(fr ? 'Ignorer' : 'Discard').setStyle(ButtonStyle.Secondary))],
            allowedMentions: { parse: [] },
        }).then(async message => {
            if (!current()) {
                await message.delete().catch(() => undefined);
                return;
            }
            const timer = setTimeout(() => {
                const restore = this.restoring.get(snapshot.guildId);
                if (restore?.snapshot === snapshot && restore.tracks) this.release(restore);
                void this.dismiss(snapshot.guildId);
            }, Math.max(1, RECOVERY_TTL - (Date.now() - snapshot.updatedAt)));
            timer.unref();
            this.offers.set(snapshot.guildId, { snapshot, nonce, message, timer });
        });
        this.pendingOfferSends.add(sending);
        try { await sending; }
        finally { this.pendingOfferSends.delete(sending); }
    }

    // Appelé après la fermeture des admissions. Un fetch en attente ne peut plus publier.
    async drainOfferSends(timeoutMs: number): Promise<void> {
        if (!this.pendingOfferSends.size) return;
        let timer: NodeJS.Timeout | undefined;
        try {
            await Promise.race([
                Promise.allSettled(this.pendingOfferSends),
                new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
            ]);
        } finally { clearTimeout(timer); }
    }

    private async dismiss(guildId: string): Promise<void> {
        const offer = this.offers.get(guildId);
        if (!offer) return;
        this.offers.delete(guildId);
        clearTimeout(offer.timer);
        await offer.message.edit({ components: [] }).catch(() => undefined);
    }

    async settingsChanged(guildId: string): Promise<void> {
        const revision = this.revisions.get(guildId);
        const settings = await guildSettingsManager.getSettings(guildId);
        if (this.closed) return;
        if (!(guildSettingsManager.getCachedQueueRecoveryEnabled(guildId) ?? settings.queueRecoveryEnabled)) {
            const cleanup = this.disable(guildId);
            const restore = this.restoring.get(guildId);
            if (restore?.tracks) this.release(restore);
            await cleanup;
            return;
        }
        if (revision !== this.revisions.get(guildId)) return;
        this.disabled.delete(guildId);
        const queue = queueManager.getQueue(guildId);
        // A disconnect may already have saved or offered a newer queue during the update.
        if (!queue && (revision !== undefined || this.offers.has(guildId) || this.offering.has(guildId))) return;
        if (queue && this.restoring.get(guildId)?.queue === queue) return;
        this.stage(guildId, queue ? snapshotQueue(queue) : null);
        await Promise.all([this.dismiss(guildId), this.flush(guildId)]);
    }

    hasOffer(guildId: string): boolean { return this.offers.has(guildId); }

    private async authorized(interaction: ButtonInteraction, snapshot: QueueSnapshot,
        voice: VoiceChannel | StageChannel, current: () => boolean): Promise<boolean> {
        if (!current()) return false;
        const member = await getFreshInteractionMember(interaction);
        if (!member || !current() || !(await canUseBot(member)) || !current()) return false;
        if (!(await guildSettingsManager.getSettings(snapshot.guildId)).queueRecoveryEnabled || !current()) return false;
        if (!(await canJoinVoiceChannel(voice, snapshot.guildId)) || !current()) return false;
        if (isBotOwner(member.user.id)) return true;
        const text = interaction.channel;
        return member.voice.channelId === voice.id && Boolean(text && 'permissionsFor' in text &&
            text.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel));
    }

    async handleButton(interaction: ButtonInteraction): Promise<void> {
        const guildId = interaction.guildId;
        const [, action, nonce] = interaction.customId.split(':');
        const offer = guildId ? this.offers.get(guildId) : undefined;
        const fr = (interaction.locale ?? 'fr').startsWith('fr');
        const unavailable = fr ? 'Reprise indisponible ou non autorisee.' : 'Recovery unavailable or not authorized.';
        if (this.closed || !guildId || !offer || nonce !== offer.nonce || interaction.message.id !== offer.message.id ||
            interaction.channelId !== offer.snapshot.textChannelId || !['resume', 'discard'].includes(action) ||
            Date.now() - offer.snapshot.updatedAt >= RECOVERY_TTL || this.busy.has(guildId)) {
            await interaction.reply({ content: unavailable, flags: MessageFlags.Ephemeral });
            return;
        }
        const command = action === 'resume' ? new PendingPlaybackCommand(guildId, offer.snapshot.voiceChannelId) : null;
        if (command) command.targetId = offer.snapshot.voiceChannelId;
        this.busy.add(guildId);
        try {
            const epoch = queueManager.getCommandEpoch(guildId);
            const current = () => !this.closed && (!command || command.current) && this.offers.get(guildId) === offer &&
                Date.now() - offer.snapshot.updatedAt < RECOVERY_TTL &&
                guildSettingsManager.getCachedQueueRecoveryEnabled(guildId) !== false;
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const channel = current() ? await interaction.guild?.channels.fetch(offer.snapshot.voiceChannelId) : null;
            if (!channel?.isVoiceBased() || !(await this.authorized(interaction, offer.snapshot, channel, current)) ||
                !current() || queueManager.getCommandEpoch(guildId) !== epoch) {
                await interaction.editReply(unavailable);
                return;
            }
            if (!command) {
                this.stage(guildId, null);
                await Promise.all([this.dismiss(guildId), this.flush(guildId)]);
                await interaction.editReply(fr ? 'File ignoree.' : 'Queue discarded.');
                return;
            }
            const existing = queueManager.getQueue(guildId);
            if (existing && (existing.currentTrack || existing.tracks.length || existing.playback !== 'idle' ||
                existing.isReconnecting || queueManager.isMoving(existing) || existing.voiceChannel.id !== channel.id ||
                existing.connection?.state.status !== 'ready')) {
                await interaction.editReply(fr ? 'Une autre session est en cours.' : 'Another session is in progress.');
                return;
            }
            const revision = this.revisions.get(guildId) ?? 0;
            const queue = existing ?? queueManager.createQueue(guildId, interaction.channel as TextChannel, channel);
            if (!existing) command.bindQueue(queue);
            const restore: Restore = { queue, snapshot: offer.snapshot, revision, epoch,
                connection: null, previousTextChannel: existing?.textChannel, failed: 0 };
            this.restoring.set(guildId, restore);
            let volume = queue.volume;
            let authorized = false;
            try {
                restore.connection = existing ? existing.connection : await queueManager.joinChannel(queue);
                if (restore.connection && current()) {
                    volume = (await guildSettingsManager.getSettings(guildId)).volume;
                    authorized = await this.authorized(interaction, offer.snapshot, channel, current);
                }
            } catch (error) {
                log.warn('Recovery voice setup failed', error);
            }
            if (!authorized || !current() || !this.ownsSession(restore) || !this.pendingRestore(queue) ||
                queueManager.isMoving(queue) || (existing && existing.connection?.state.status !== 'ready')) {
                this.release(restore);
                const retry = fr ? 'Connexion vocale impossible. Tu peux réessayer avec Reprendre.'
                    : 'Could not join voice. You can try Resume again.';
                await interaction.editReply(!restore.connection && current() ? retry : unavailable);
                return;
            }
            // The snapshot may contain maxQueueTracks upcoming tracks plus the interrupted one.
            // Garder les messages de lecture dans le salon qui a reçu l'offre.
            if (existing) queue.textChannel = interaction.channel as TextChannel;
            queue.volume = volume;
            queue.tracks = [...offer.snapshot.tracks];
            command.bindTracks(queue.tracks, queue.tracks.length);
            restore.tracks = queue.tracks;
            queueManager.emit('tracksAdded', queue, queue.tracks);
            // Synchronous listeners may stop or replace the queue before playNext
            // looks it up by guild ID.
            if (!current() || !this.ownsSession(restore)) {
                this.release(restore);
                await interaction.editReply(unavailable);
                return;
            }
            const started = await queueManager.playNext(guildId).catch(error => {
                log.warn('Recovery playback failed', error);
                return null;
            });
            const confirmed = started?.status === 'started' || (started?.status === 'failed' && !!started.continuedWith);
            if (!confirmed) this.release(restore);
            // Playing normally emits trackStart first. A confirmed result without
            // that event, or an intervening /skip, also hands off to the live queue.
            if (this.restoring.get(guildId) === restore && queueManager.getQueue(guildId) === queue &&
                queueManager.getCommandEpoch(guildId) === epoch && current() && (confirmed || !this.provisional(queue))) {
                this.restoring.delete(guildId);
                this.capture(queue);
            }
            if (!command.current) {
                await interaction.editReply(unavailable);
            } else if (started?.status === 'started') {
                await interaction.editReply(fr ? 'File reprise. La piste interrompue repart du début.'
                    : 'Queue resumed. The interrupted track starts from the beginning.');
            } else if (started?.status === 'failed' && started.continuedWith) {
                await interaction.editReply(fr ? 'La première piste a échoué. La lecture a repris sur une autre piste de la file.'
                    : 'The first track failed. Playback resumed with another track in the queue.');
            } else {
                const retry = fr ? 'Impossible de lancer la lecture. Tu peux réessayer avec Reprendre.'
                    : 'Playback could not start. You can try Resume again.';
                await interaction.editReply(current() && (!queueManager.hasQueue(guildId) || existing) ? retry : unavailable);
            }
        } finally {
            command?.release();
            this.busy.delete(guildId);
            this.restoring.delete(guildId);
            await this.writes.get(guildId)?.catch(() => undefined);
        }
    }

    async shutdown(): Promise<void> {
        this.closed = true;
        for (const queue of queueManager.getAllQueues().values()) {
            if (this.skipDisabled(queue.guildId)) continue;
            const restoring = this.pendingRestore(queue);
            if (!restoring && !queue.currentTrack && !queue.tracks.length && this.offers.has(queue.guildId)) continue;
            const snapshot = restoring ? restoring.snapshot : snapshotQueue(queue);
            this.stage(queue.guildId, snapshot);
        }
        for (const offer of this.offers.values()) clearTimeout(offer.timer);
        await Promise.all([...new Set([...this.pending.keys(), ...this.writes.keys()])].map(id => this.flush(id)));
    }
}

export const queueRecoveryManager = new QueueRecoveryManager();
