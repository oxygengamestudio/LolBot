import type { EventEmitter } from 'node:events';
import { ActivityType, type ActivityOptions } from 'discord.js';
import type { GuildQueue, Track } from '../types/index.js';

const WINDOW_MS = 20_000;
const MAX_UPDATES = 5;
const COALESCE_MS = 250;

const idleStatuses = [
    { name: '\u{1F3B5} En attente d\'une musique...', type: ActivityType.Custom },
    { name: '\u{1F3A7} Pr\u00eat \u00e0 jouer!', type: ActivityType.Custom },
    { name: '\u{1F3B6} /play pour d\u00e9marrer', type: ActivityType.Listening },
    { name: '\u{1F3A4} Le silence est d\'or...', type: ActivityType.Custom },
    { name: '\u{1F3B9} Mes touches sont pr\u00eates', type: ActivityType.Custom },
    { name: '\u{1F941} Tic tac, tic tac...', type: ActivityType.Custom },
    { name: '\u{1F3B8} Rock\'n\'roll?', type: ActivityType.Custom },
    { name: '\u{1F3BA} Tut tut tuuuut!', type: ActivityType.Custom },
];

type PresenceQueue = Pick<GuildQueue, 'guildId' | 'playback' | 'startedAt'> & {
    currentTrack: Pick<Track, 'title'> | null;
};

type PresenceSource = Pick<EventEmitter, 'on' | 'off'> & {
    getAllQueues(): ReadonlyMap<string, PresenceQueue>;
};

function playingQueue(queues: ReadonlyMap<string, PresenceQueue>, preferredId?: string): PresenceQueue | undefined {
    let latest: PresenceQueue | undefined;
    for (const queue of queues.values()) {
        if (queue.playback !== 'playing' || !queue.currentTrack) continue;
        if (queue.guildId === preferredId) return queue;
        if (!latest || (queue.startedAt ?? 0) > (latest.startedAt ?? 0)) latest = queue;
    }
    return latest;
}

export function startPresence(
    source: PresenceSource,
    publish: (activity: ActivityOptions) => void,
    now = () => performance.now()
): () => void {
    const sentAt: number[] = [];
    let pending: NodeJS.Timeout | undefined;
    let preferredId: string | undefined;
    let last: ActivityOptions | undefined;
    let idleIndex = 0;
    let idle = false;

    function flush(): void {
        pending = undefined;
        const time = now();
        while (sentAt.length && time - sentAt[0] >= WINDOW_MS) sentAt.shift();
        if (sentAt.length >= MAX_UPDATES) {
            pending = setTimeout(flush, Math.ceil(sentAt[0] + WINDOW_MS - time));
            return;
        }

        // Relire les files après toute attente : la dernière piste demandée peut déjà être arrêtée.
        const queue = playingQueue(source.getAllQueues(), preferredId);
        preferredId = queue?.guildId;
        const track = queue?.currentTrack;
        if (!track && idle) return;
        idle = !track;
        const activity = track
            ? { name: track.title, type: ActivityType.Listening }
            : idleStatuses[idleIndex];
        if (idle) idleIndex = (idleIndex + 1) % idleStatuses.length;
        if (last?.name === activity.name && last.type === activity.type) return;

        sentAt.push(now());
        last = activity;
        // discord.js réécrit les activités Custom lors de la sérialisation.
        publish({ ...activity });
    }

    function schedule(): void {
        pending ??= setTimeout(flush, COALESCE_MS);
    }

    function onStart(queue: PresenceQueue): void {
        preferredId = queue.guildId;
        schedule();
    }

    const events = ['trackPaused', 'trackEnd', 'queueEmpty', 'queueStopped', 'queueDeleted'];
    source.on('trackStart', onStart);
    for (const event of events) source.on(event, schedule);
    const rotation = setInterval(() => {
        idle = false;
        if (!pending) flush();
    }, 30_000);
    flush();

    return () => {
        clearInterval(rotation);
        clearTimeout(pending);
        source.off('trackStart', onStart);
        for (const event of events) source.off(event, schedule);
    };
}
