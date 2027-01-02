import type { GuildMember } from 'discord.js';
import type { GuildQueue, Track } from '../types/index.js';
import { queueManager } from './QueueManager.js';
import { AsyncSemaphore } from './providers/YtdlpRunner.js';

// Seules les demandes en cours sont référencées, y compris pendant une confirmation.
const active = new Set<PendingPlaybackCommand>();
const submitted = new WeakMap<Track, number>();

const CANCEL_REPLY_SLOTS = 4;

// Chaque arrêt possède son propre lot fermé, sans attente commune entre deux arrêts.
function cancellationReplies() {
    const slots = new AsyncSemaphore(CANCEL_REPLY_SLOTS);
    const expiry = AbortSignal.timeout(15_000);
    return async () => {
        const release = await slots.acquire(expiry).catch(error => {
            if (!expiry.aborted) throw error;
            // Après le délai maximal, laisser le client Discord gérer le reste du lot.
        });
        if (!release) return;

        // Réutiliser une place après au moins 100 ms en cas de succès. Les reprises de
        // Discord ou une édition bloquée ne l'occupent que 500 ms. La libération est idempotente.
        const next = performance.now() + 100;
        const deadline = setTimeout(release, 500);
        return () => {
            clearTimeout(deadline);
            const delay = next - performance.now();
            if (delay > 0) setTimeout(release, delay);
            else release();
        };
    };
}

export function preferredVoiceChannel(member: GuildMember, id: string | null) {
    const channel = id && member.guild.channels.cache.get(id);
    return channel && channel.isVoiceBased() ? channel : null;
}

export class PendingPlaybackCommand {
    readonly order = queueManager.nextCommandOrder();
    private readonly controller = new AbortController();
    private references = 1;
    private created?: GuildQueue;
    targetId?: string;
    reserveCancellationReply?: ReturnType<typeof cancellationReplies>;

    constructor(readonly guildId: string, readonly initialChannelId: string | null) {
        active.add(this);
    }

    get signal(): AbortSignal { return this.controller.signal; }

    get current(): boolean {
        return !this.signal.aborted && this.order > queueManager.getCommandEpoch(this.guildId);
    }

    bindQueue(queue: GuildQueue): void { this.created = queue; }
    createdQueue(queue: GuildQueue): boolean { return this.created === queue; }

    bindTracks(tracks: Track[], added: number): void {
        for (let i = 0; i < added; i++) submitted.set(tracks[i], this.order);
    }

    cancel(reserveReply?: ReturnType<typeof cancellationReplies>): boolean {
        if (!active.delete(this)) return false;
        this.reserveCancellationReply = reserveReply;
        this.controller.abort();
        return true;
    }

    // Le bouton garde la même demande depuis /play jusqu'au clic ou à l'expiration.
    retain(): void { this.references++; }
    release(): void {
        if (--this.references === 0) active.delete(this);
    }
}

/** Capture synchrone avant Discord. Aucune attente entre la validation finale et la mutation. */
export function capturePlaybackControl(guildId: string, member: GuildMember) {
    const queue = queueManager.getQueue(guildId);
    const epoch = queueManager.getCommandEpoch(guildId);
    const order = queueManager.nextCommandOrder();
    const voiceId = queue?.voiceChannel.id ?? member.voice.channelId;
    const sameVoice = !!voiceId && member.voice.channelId === voiceId;
    const pending = [...active].filter(command => command.guildId === guildId && command.current);

    return function apply(stay: boolean, preferredId: string | null) {
        if (!sameVoice || !member.voice.channel || member.voice.channelId !== voiceId) {
            return { error: 'error.sameVoice' };
        }
        if (queueManager.getCommandEpoch(guildId) !== epoch ||
            (queue && queue.voiceChannel.id !== voiceId)) {
            return { error: 'play.cancelled' };
        }

        const current = queueManager.getQueue(guildId);
        let ownsQueue = !!current && current === queue;
        let cancelled = false;
        const earlier = new Set<number>();
        const reserveReply = pending.length > CANCEL_REPLY_SLOTS ? cancellationReplies() : undefined;
        for (const command of pending) {
            // Le salon peut encore être inconnu si /play ou /join attend ses premiers contrôles.
            const target = command.targetId ?? preferredVoiceChannel(member, preferredId)?.id ?? command.initialChannelId;
            if (target !== voiceId) continue;
            earlier.add(command.order);
            if (current && command.createdQueue(current)) ownsQueue = true;
            if (command.cancel(reserveReply)) cancelled = true;
        }
        // Pendant l'acquittement, la recherche A a pu créer sa file ou la recherche B
        // (postérieure à l'arrêt) a pu terminer avant A. Ne jamais fermer la file de B.
        if (!current || current.voiceChannel.id !== voiceId) {
            return { cancelled, error: current !== queue ? 'play.cancelled' : undefined };
        }
        if (!ownsQueue) {
            const captured = (track: Track) => earlier.has(submitted.get(track) ?? 0);
            if ((current.currentTrack && captured(current.currentTrack)) || current.tracks.some(captured)) {
                queueManager.keepNewerRequests(current, track => !captured(track), order);
                cancelled = true;
            }
            return { cancelled, error: 'play.cancelled' };
        }
        const newer = (track: Track) => (submitted.get(track) ?? 0) > order;
        if ((current.currentTrack && newer(current.currentTrack)) || current.tracks.some(newer)) {
            queueManager.keepNewerRequests(current, newer, order);
            return { cancelled: true };
        }
        if (stay) queueManager.stop(guildId, order);
        else queueManager.deleteQueue(guildId, true, { order });
        return { queue: current, cancelled };
    };
}

/** Conserver la cible de la commande pendant les contrôles de droits et les appels à Discord. */
export function captureTrackControl(guildId: string, member: GuildMember) {
    const queue = queueManager.getQueue(guildId);
    const track = queueManager.getPlaybackTarget(guildId);
    const epoch = queueManager.getCommandEpoch(guildId);
    const voiceId = queue?.voiceChannel.id;
    const isCurrent = () => !!track && !!queue && queueManager.getCommandEpoch(guildId) === epoch &&
        queueManager.getQueue(guildId) === queue && queueManager.getPlaybackTarget(guildId) === track &&
        queue.voiceChannel.id === voiceId && member.voice.channelId === voiceId;
    return { queue, track, isCurrent };
}
