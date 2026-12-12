import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { ChannelType, PermissionFlagsBits, type Client, type GuildMember, type StageChannel, type TextChannel, type VoiceChannel } from 'discord.js';
import { config } from '../config.js';
import { classifyPlayInput } from '../commands/play.js';
import { canJoinVoiceChannel, canUseBot, isBotOwner } from '../utils/permissions.js';
import { logger } from '../utils/Logger.js';
import type { GuildQueue, Track } from '../types/index.js';
import { canBeginPlayback, isPlaybackActive } from './GuildPlayback.js';
import { queueManager } from './QueueManager.js';
import { guildSettingsManager } from './GuildSettingsManager.js';
import { nowPlayingManager } from './NowPlayingManager.js';
import { youtubeService } from './YouTubeService.js';
import { soundCloudService } from './SoundCloudService.js';
import { runtimeTelemetry } from './RuntimeTelemetry.js';
import { RemoteControlService, remoteControlConfigFromEnv, type RemoteControlCommand } from './RemoteControlService.js';

const log = logger.createModuleLogger('RemoteControl');
type Services = {
    queues: Pick<typeof queueManager, 'getQueue' | 'getQueueSessionVersion' | 'getCurrentTime' | 'pause' | 'resume' | 'skip' | 'seekTo' | 'setVolume' | 'clearUpcoming' | 'stop' | 'deleteQueue' | 'createQueue' | 'joinChannel' | 'addTrack' | 'playNext'>;
    settings: Pick<typeof guildSettingsManager, 'getSettings'>;
    youtube: Pick<typeof youtubeService, 'createTrackFromUrl' | 'createTrackFromSearch' | 'searchWithRanking'>;
    soundcloud: Pick<typeof soundCloudService, 'createTrackFromUrl'>;
    canUseBot: typeof canUseBot; canJoinVoiceChannel: typeof canJoinVoiceChannel; isBotOwner: typeof isBotOwner;
    deleteNowPlaying: (queue: Parameters<typeof nowPlayingManager.deleteNowPlaying>[0]) => Promise<void>;
};
const defaults: Services = {
    queues: queueManager, settings: guildSettingsManager, youtube: youtubeService, soundcloud: soundCloudService,
    canUseBot, canJoinVoiceChannel, isBotOwner,
    deleteNowPlaying: (queue: Parameters<typeof nowPlayingManager.deleteNowPlaying>[0]) => nowPlayingManager.deleteNowPlaying(queue),
};
type Outcome = { ok: boolean; code: string };
const result = (ok: boolean, code = ok ? 'ok' : 'unavailable'): Outcome => ({ ok, code });
const text = (value: string, limit: number) => value.slice(0, limit);

function publicTrack(track: Track) {
    const provider = track.provider === 'soundcloud' ? 'soundcloud' : 'youtube';
    let url: string | null = null;
    let thumbnail: string | null = null;
    if (provider === 'youtube' && /^[\w-]{11}$/.test(track.id)) {
        url = `https://www.youtube.com/watch?v=${track.id}`;
        thumbnail = `https://i.ytimg.com/vi/${track.id}/hqdefault.jpg`;
    } else if (provider === 'soundcloud') {
        const canonical = track.canonicalUrl ?? track.url;
        if (soundCloudService.classifyUrl(canonical) === 'track') {
            url = `https://soundcloud.com${new URL(canonical).pathname}`;
        }
        if (/^https:\/\/i\d+\.sndcdn\.com\/[\w./%-]+$/.test(track.thumbnail)) thumbnail = track.thumbnail;
    }
    return { id: text(track.id, 256), title: text(track.title, 256), duration: track.duration,
        url, canonicalUrl: url, thumbnail, provider, requestedBy: text(track.requestedBy, 100) };
}

/** Bot-side authority: the website submits identities, never a permission decision. */
export class RemoteControlBridge {
    private readonly services: Services;
    constructor(private readonly client: Client, services: Partial<Services> = {}) {
        this.services = { ...defaults, ...services };
    }

    async getSnapshot() {
        const guilds = await Promise.all([...this.client.guilds.cache.values()].map(async guild => {
            const queue = this.services.queues.getQueue(guild.id);
            const settings = await this.services.settings.getSettings(guild.id).catch(() => null);
            return {
                id: guild.id, name: text(guild.name, 100),
                voiceChannelId: queue?.voiceChannel.id ?? null, voiceChannelName: queue?.voiceChannel.name ?? null,
                textChannelId: queue?.textChannel.id ?? null,
                currentTrack: queue?.currentTrack ? publicTrack(queue.currentTrack) : null,
                tracks: queue?.tracks.slice(0, config.audio.maxQueueTracks).map(publicTrack) ?? [],
                volume: queue?.volume ?? settings?.volume ?? 100,
                isPlaying: queue ? isPlaybackActive(queue) : false, isPaused: queue?.playback === 'paused',
                isReconnecting: queue?.isReconnecting ?? false,
                positionSeconds: this.services.queues.getCurrentTime(guild.id),
                settings: settings ? {
                    locale: settings.locale, volume: settings.volume, stayConnected: settings.stayConnected,
                    stayConnectedAlways: settings.stayConnectedAlways, sponsorBlockEnabled: settings.sponsorBlockEnabled,
                    queueRecoveryEnabled: settings.queueRecoveryEnabled, preferredVoiceChannel: settings.preferredVoiceChannel,
                } : null,
                voiceChannels: [...guild.channels.cache.values()]
                    .filter(channel => channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice)
                    .slice(0, 100).map(channel => ({ id: channel.id, name: text(channel.name, 100) })),
                textChannels: [...guild.channels.cache.values()].filter(channel => channel.type === ChannelType.GuildText)
                    .slice(0, 100).map(channel => ({ id: channel.id, name: text(channel.name, 100) })),
            };
        }));
        const build = process.env.BOT_BUILD_SHA?.trim();
        return { name: this.client.user?.username ?? 'LolBot', ready: this.client.isReady(),
            build: build && /^[a-f0-9]{40}$/i.test(build) ? build : 'local',
            gatewayPingMs: Number.isFinite(this.client.ws.ping) ? this.client.ws.ping : null,
            metrics: runtimeTelemetry.getSnapshot(), guilds };
    }

    private async context(command: RemoteControlCommand, newlyCreatedQueue?: GuildQueue) {
        const guild = this.client.guilds.cache.get(command.guildId);
        if (!guild || !this.client.isReady()) return null;
        let member: GuildMember;
        try { member = await guild.members.fetch({ user: command.actorDiscordId, force: true }); }
        catch { return null; }
        if (member.id !== command.actorDiscordId || member.guild.id !== guild.id ||
            !(await this.services.canUseBot(member))) return null;
        const owner = this.services.isBotOwner(member.id);
        const settings = await this.services.settings.getSettings(guild.id);
        const queue = this.services.queues.getQueue(guild.id);
        const queueVersion = this.services.queues.getQueueSessionVersion(guild.id);
        const preferredCreation = queue === newlyCreatedQueue && command.action === 'play' &&
            settings.preferredVoiceChannel === queue?.voiceChannel.id && Boolean(member.voice.channelId);
        if (queue && !owner && member.voice.channelId !== queue.voiceChannel.id && !preferredCreation) return null;
        if (command.action !== 'play') {
            if (!queue || !(await this.services.canJoinVoiceChannel(queue.voiceChannel, guild.id))) return null;
            if (this.services.queues.getQueue(guild.id) !== queue ||
                this.services.queues.getQueueSessionVersion(guild.id) !== queueVersion ||
                (!owner && member.voice.channelId !== queue.voiceChannel.id)) return null;
            return { guild, member, queue, voice: queue.voiceChannel, channel: queue.textChannel, settings,
                queueVersion, queueWasStopped: queue.isManualDisconnect, memberVoiceId: member.voice.channelId };
        }
        const voiceId = queue?.voiceChannel.id ?? settings.preferredVoiceChannel ?? command.args.voiceChannelId ?? member.voice.channelId;
        const textId = queue?.textChannel.id ?? command.args.textChannelId;
        if (!voiceId || !textId || (queue && command.args.voiceChannelId && command.args.voiceChannelId !== voiceId) ||
            (queue && command.args.textChannelId && command.args.textChannelId !== textId)) return null;
        if (!owner && (!member.voice.channelId || (member.voice.channelId !== voiceId && settings.preferredVoiceChannel !== voiceId))) return null;
        const [voice, channel] = await Promise.all([guild.channels.fetch(voiceId), guild.channels.fetch(textId)]);
        if (!voice || !channel || voice.guild.id !== guild.id || channel.guild.id !== guild.id ||
            (voice.type !== ChannelType.GuildVoice && voice.type !== ChannelType.GuildStageVoice) ||
            channel.type !== ChannelType.GuildText || !(await this.services.canJoinVoiceChannel(voice, guild.id))) return null;
        const bot = guild.members.me;
        if (!bot || !voice.permissionsFor(bot)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]) ||
            !channel.permissionsFor(bot)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks]) ||
            (!owner && !channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel))) return null;
        if (this.services.queues.getQueue(guild.id) !== queue || this.services.queues.getQueueSessionVersion(guild.id) !== queueVersion ||
            (!owner && (!member.voice.channelId || (queue && member.voice.channelId !== voice.id && !preferredCreation)))) return null;
        return { guild, member, queue, voice: voice as VoiceChannel | StageChannel, channel: channel as TextChannel, settings,
            queueVersion, queueWasStopped: queue?.isManualDisconnect ?? false, memberVoiceId: member.voice.channelId };
    }

    async authorize(command: RemoteControlCommand): Promise<boolean> {
        try { return Boolean(await this.context(command)); } catch { return false; }
    }

    async execute(command: RemoteControlCommand, signal: AbortSignal): Promise<Outcome> {
        try {
            if (!this.fresh(command, signal)) return result(false, 'unavailable');
            const access = await this.context(command);
            if (!access) return result(false, 'forbidden');
            if (!this.fresh(command, signal)) return result(false, 'unavailable');
            const { queue, settings } = access;
            if (this.services.queues.getQueueSessionVersion(command.guildId) !== access.queueVersion) return result(false, 'busy');
            if (command.action === 'play') return await this.play(command, signal, access);
            if (!queue || this.services.queues.getQueue(command.guildId) !== queue) return result(false, 'no_queue');
            if (command.action === 'skip' || command.action === 'seek') {
                if (!queue.currentTrack) return result(false, 'no_track');
                if (command.expectedTrackId !== queue.currentTrack.id) return result(false, 'stale_track');
            }
            if (queue.isReconnecting && !['stop', 'leave', 'clear'].includes(command.action)) return result(false, 'busy');
            switch (command.action) {
                case 'pause': return result(this.services.queues.pause(command.guildId));
                case 'resume': return result(this.services.queues.resume(command.guildId));
                case 'skip': return result(this.services.queues.skip(command.guildId));
                case 'seek': {
                    if (!Number.isFinite(command.args.seconds) || command.args.seconds! < 0) return result(false, 'invalid_argument');
                    return result(await this.services.queues.seekTo(command.guildId, command.args.seconds!, command.expectedTrackId!, {
                        signal, deadline: command.expiresAt,
                        authorize: async () => {
                            const current = await this.context(command);
                            return Boolean(current && current.queue === queue && this.fresh(command, signal) &&
                                queue.currentTrack?.id === command.expectedTrackId);
                        },
                    }));
                }
                case 'volume': {
                    const volume = command.args.volume;
                    if (!Number.isFinite(volume) || volume! < 0 || volume! > 200) return result(false, 'invalid_argument');
                    return result(this.services.queues.setVolume(command.guildId, volume!));
                }
                case 'clear': this.services.queues.clearUpcoming(command.guildId); return result(true);
                case 'stop':
                    if (settings.stayConnected || settings.stayConnectedAlways) this.services.queues.stop(command.guildId);
                    else this.services.queues.deleteQueue(command.guildId, true);
                    await this.services.deleteNowPlaying(queue);
                    return result(true);
                case 'leave':
                    this.services.queues.deleteQueue(command.guildId, true);
                    await this.services.deleteNowPlaying(queue);
                    return result(true);
                default: return result(false, 'invalid_argument');
            }
        } catch { return result(false, 'execution_failed'); }
    }

    private fresh(command: RemoteControlCommand, signal: AbortSignal): boolean {
        return !signal.aborted && command.expiresAt > Date.now();
    }

    private async play(command: RemoteControlCommand, signal: AbortSignal, initial: NonNullable<Awaited<ReturnType<RemoteControlBridge['context']>>>): Promise<Outcome> {
        const query = command.args.query?.trim();
        if (!query || query.length > 2_000) return result(false, 'invalid_argument');
        const kind = classifyPlayInput(query);
        if (kind === 'unsupported-url' || kind === 'unsupported-soundcloud') return result(false, 'invalid_argument');
        const context = { scopeKey: command.guildId, signal };
        let track: Track | null = null;
        if (kind === 'youtube') track = await this.services.youtube.createTrackFromUrl(query, initial.member.displayName, initial.member.id, context);
        else if (kind === 'soundcloud') track = await this.services.soundcloud.createTrackFromUrl(query, initial.member.displayName, initial.member.id, context);
        else {
            const choices = await this.services.youtube.searchWithRanking(query, config.audio.searchResults, context);
            if (choices[0] && this.fresh(command, signal)) {
                track = await this.services.youtube.createTrackFromSearch(choices[0], initial.member.displayName, initial.member.id);
            }
        }
        if (!track) return result(false, 'not_found');
        if (!this.fresh(command, signal)) return result(false, 'unavailable');
        const refreshed = await this.context(command);
        if (!refreshed || refreshed.voice.id !== initial.voice.id || refreshed.channel.id !== initial.channel.id ||
            refreshed.queue !== initial.queue || refreshed.queueVersion !== initial.queueVersion || (!this.services.isBotOwner(refreshed.member.id) &&
                refreshed.memberVoiceId !== initial.memberVoiceId)) return result(false, 'forbidden');
        if (!this.fresh(command, signal)) return result(false, 'unavailable');
        let queue = refreshed.queue;
        const created = !queue;
        if (!queue) {
            queue = this.services.queues.createQueue(command.guildId, refreshed.channel, refreshed.voice);
            const createdVersion = this.services.queues.getQueueSessionVersion(command.guildId);
            try {
                const connection = await this.services.queues.joinChannel(queue);
                const joinedAccess = await this.context(command, queue);
                if (connection && joinedAccess && this.fresh(command, signal) && queue.playback !== 'stopping' && !queue.isManualDisconnect &&
                    this.services.queues.getQueue(command.guildId) === queue && joinedAccess.voice.id === initial.voice.id &&
                    joinedAccess.queueVersion === createdVersion &&
                    this.services.queues.getQueueSessionVersion(command.guildId) === createdVersion &&
                    (this.services.isBotOwner(joinedAccess.member.id) || joinedAccess.memberVoiceId === initial.memberVoiceId)) {
                    // All post-join authority checks passed; enqueue below without another await.
                } else {
                    if (created && this.services.queues.getQueue(command.guildId) === queue &&
                        this.services.queues.getQueueSessionVersion(command.guildId) === createdVersion && !queue.currentTrack && !queue.tracks.length) {
                        this.services.queues.deleteQueue(command.guildId, true);
                    }
                    return result(false, 'forbidden');
                }
            } catch {
                if (created && this.services.queues.getQueue(command.guildId) === queue &&
                    this.services.queues.getQueueSessionVersion(command.guildId) === createdVersion && !queue.currentTrack && !queue.tracks.length) {
                    this.services.queues.deleteQueue(command.guildId, true);
                }
                return result(false, 'unavailable');
            }
        }
        if (!created && this.services.queues.getQueueSessionVersion(command.guildId) !== initial.queueVersion) return result(false, 'busy');
        if (queue.isManualDisconnect && !initial.queueWasStopped) return result(false, 'busy');
        if (this.services.queues.addTrack(command.guildId, track) <= 0) return result(false, 'busy');
        if (canBeginPlayback(queue)) {
            return result((await this.services.queues.playNext(command.guildId)).status === 'started');
        }
        return result(true);
    }
}

/** Legacy Pterodactyl eggs may provide bridge credentials through the private data volume. */
export async function readRemoteControlConfig(dataDir = config.paths.data, env: NodeJS.ProcessEnv = process.env) {
    let stored: Record<string, unknown> = {};
    try {
        const file = await open(join(dataDir, 'remote-control.json'), 'r');
        try {
            const buffer = Buffer.alloc(8_193);
            const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
            if (bytesRead > 8_192) return remoteControlConfigFromEnv(env);
            const parsed: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stored = parsed as Record<string, unknown>;
        } finally { await file.close(); }
    } catch { /* Missing/invalid file leaves the bridge disabled unless environment configuration is complete. */ }
    const environment = remoteControlConfigFromEnv(env);
    return {
        url: environment.url ?? (typeof stored.url === 'string' ? stored.url : undefined),
        token: environment.token ?? (typeof stored.token === 'string' ? stored.token : undefined),
        siteToken: environment.siteToken ?? (typeof stored.siteToken === 'string' ? stored.siteToken : undefined),
    };
}

export async function startRemoteControl(client: Client): Promise<RemoteControlService> {
    const bridge = new RemoteControlBridge(client);
    const service = new RemoteControlService({
        ...await readRemoteControlConfig(), botId: client.user?.id ?? '',
        getSnapshot: () => bridge.getSnapshot(), authorize: command => bridge.authorize(command),
        execute: (command, signal) => bridge.execute(command, signal),
        onError: code => log.warn(`Bridge: ${code}`),
    });
    if (service.start()) log.info('Contrôle distant actif');
    return service;
}
