import { SlashCommandBuilder, ChatInputCommandInteraction, EmbedBuilder, GuildMember } from 'discord.js';
import { queueManager } from '../services/QueueManager.js';
import { audioWrapper } from '../audio/AudioWrapper.js';
import { commandDescriptionLocalizations, t } from '../utils/i18n.js';
import { ensureCanUseBot, getInteractionLocale, replyEphemeral } from '../utils/commandHelpers.js';
import { logger } from '../utils/Logger.js';
import { safeContent } from '../utils/text.js';
import { LATENCY_WINDOW_SIZE, runtimeTelemetry } from '../services/RuntimeTelemetry.js';
import { guildSettingsManager } from '../services/GuildSettingsManager.js';
import { queueRecoveryManager } from '../services/QueueRecoveryManager.js';

const log = logger.createModuleLogger('StatsCmd');

export const data = new SlashCommandBuilder()
    .setName('stats')
    .setDescription('Show audio stats and bot diagnostics')
    .setDescriptionLocalizations(commandDescriptionLocalizations('Statistiques audio et diagnostic du bot', 'Show audio stats and bot diagnostics'))
    .setDMPermission(false);

export async function execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.inGuild()) {
        await replyEphemeral(interaction, `❌ ${t(interaction.locale, 'error.guildOnly')}`, false);
        return;
    }

    const member = interaction.member as GuildMember;
    const locale = await getInteractionLocale(interaction);
    if (!(await ensureCanUseBot(interaction, member))) {
        return;
    }

    const guildId = interaction.guildId!;
    const queue = queueManager.getQueue(guildId);
    const connection = queue?.connection ?? null;
    const connectionStatus = connection?.state?.status ?? 'disconnected';
    const ping = connection?.ping;
    const wsPing = ping?.ws;
    const udpPing = ping?.udp;

    const voiceChannelName = queue?.voiceChannel?.name ?? t(locale, 'common.none');
    const membersCount = queue?.voiceChannel
        ? queue.voiceChannel.members.filter((m) => !m.user.bot).size
        : 0;

    const playerStatus = queue?.player?.state?.status ?? 'idle';
    const currentTrack = queue?.currentTrack;
    const volume = queue?.volume;
    const telemetry = queue?.lastStartMetrics;

    await interaction.deferReply({ flags: 64 });

    const sourceBitrate = currentTrack
        ? audioWrapper.getEstimatedAudioBitrateKbps(guildId, currentTrack)
        : null;
    const outputBitrate = audioWrapper.getDiscordOutputBitrateKbps();
    const sourceMode = queue ? audioWrapper.getLastSourceMode(guildId) : 'unknown';
    const runtime = runtimeTelemetry.getSnapshot();
    const diagnostics = audioWrapper.getDiagnostics();
    const settings = await guildSettingsManager.getSettings(guildId);
    const fr = locale === 'fr';
    const volumeLabel = volume !== undefined && volume !== settings.volume
        ? (fr ? `Volume de la session : ${volume}% • Réglage enregistré : ${settings.volume}%`
            : `Session volume: ${volume}% • Saved setting: ${settings.volume}%`)
        : `Volume: ${volume ?? settings.volume ?? 100}%`;
    const noMeasurement = fr ? 'aucune mesure' : 'no samples';
    const latency = (ms: number | null, samples: number) =>
        `${ms === null ? noMeasurement : `${ms} ms`} (n=${samples})`;

    const audioQuality = [
        `${t(locale, 'stats.source')}: ${sourceBitrate ? `${sourceBitrate} kbps` : 'n/a'}`,
        `${t(locale, 'stats.discord')}: ${outputBitrate} kbps (Opus 48 kHz)`,
    ].join('\n');

    const telemetryValue = telemetry
        ? t(locale, 'stats.telemetryValue', {
            joinMs: telemetry.joinMs == null ? noMeasurement : `${telemetry.joinMs} ms`,
            warmup: `${telemetry.warmHit ? 'hit • ' : ''}${telemetry.warmupMs == null ? noMeasurement : `${telemetry.warmupMs} ms`}`,
            resourceMs: telemetry.resourceMs == null ? noMeasurement : `${telemetry.resourceMs} ms`,
            sourceMode,
            crossfade: settings.crossfadeSeconds > 0 ? `${settings.crossfadeSeconds}s` : 'off (gapless)',
        })
        : 'n/a';

    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle(t(locale, 'stats.title'))
        .addFields(
            { name: 'Diagnostic', value: `FFmpeg: ${diagnostics.ffmpeg ? 'OK' : (locale === 'fr' ? 'indisponible' : 'unavailable')} | yt-dlp: ${diagnostics.ytdlp ? 'OK' : (locale === 'fr' ? 'indisponible' : 'unavailable')}\nLolBot v${runtime.version} | Node ${process.version} | build ${runtime.build}\n${locale === 'fr' ? 'Reglages en attente' : 'Pending settings'}: ${guildSettingsManager.pendingWrites}`, inline: false },
            { name: locale === 'fr' ? 'File et reprise' : 'Queue and recovery', value: `${queue?.tracks.length ?? 0} ${locale === 'fr' ? 'pistes en attente' : 'upcoming tracks'}\n${locale === 'fr' ? 'Reprise' : 'Recovery'}: ${settings.queueRecoveryEnabled ? 'ON' : 'OFF'}${queueRecoveryManager.hasOffer(guildId) ? ' (confirmation)' : ''}`, inline: true },
            { name: t(locale, 'stats.voiceConnection'), value: `Etat: ${connectionStatus}`, inline: true },
            { name: t(locale, 'stats.ping'), value: formatPing(wsPing, udpPing), inline: true },
            { name: t(locale, 'stats.voiceChannel'), value: t(locale, 'stats.queuedMembers', { channel: safeContent(voiceChannelName), count: membersCount }), inline: false },
            { name: t(locale, 'stats.player'), value: `${fr ? 'État' : 'Status'}: ${playerStatus}\n${volumeLabel}`, inline: true },
            { name: t(locale, 'stats.audioQuality'), value: audioQuality, inline: false },
            { name: t(locale, 'stats.telemetry'), value: telemetryValue, inline: false },
            {
                name: 'Runtime',
                value: [
                    `CPU: ${runtime.cpuPercent}% • RSS: ${runtime.rssMb} MiB • event-loop p95: ${latency(runtime.eventLoopP95Ms, runtime.eventLoopSamples)}`,
                    `${fr ? 'Lectures actives' : 'Active playbacks'}: ${runtime.activePlaybacks ?? noMeasurement} • ${fr ? 'Média observé' : 'Observed media'}: ${runtime.mediaKbps} kb/s`,
                    `${fr ? 'Vérifications du cache' : 'Cache checks'}: ${runtime.cacheHits} hit / ${runtime.cacheMisses} miss`,
                    `${fr ? 'Relances' : 'Retries'}: source ${runtime.sourceRetries} • ${fr ? 'démarrage non confirmé' : 'unconfirmed start'} ${runtime.playbackRetries} • ${fr ? 'reconnexions' : 'reconnects'} ${runtime.reconnectAttempts}`,
                    `${fr ? 'Incidents non écrits' : 'Dropped incident records'}: ${runtime.droppedIncidents}`,
                ].join('\n'),
                inline: false,
            },
            {
                name: fr ? `Latences p95 • ${LATENCY_WINDOW_SIZE} dernières mesures par étape` : `Latency p95 • last ${LATENCY_WINDOW_SIZE} samples per stage`,
                value: [
                    `${fr ? 'Recherche' : 'Search'}: ${latency(runtime.searchLatencyP95Ms, runtime.searchSamples)}`,
                    `${fr ? 'Préparation de la ressource' : 'Resource preparation'}: ${latency(runtime.resolutionLatencyP95Ms, runtime.resolutionSamples)}`,
                    `${fr ? 'Connexion vocale' : 'Voice connection'}: ${latency(runtime.joinLatencyP95Ms, runtime.joinSamples)}`,
                    `${fr ? 'Démarrage interne' : 'Internal start'}: ${latency(runtime.startLatencyP95Ms, runtime.startSamples)}`,
                    `${fr ? '/play complet (lecture immédiate)' : 'End-to-end /play (immediate playback)'}: ${latency(runtime.commandStartLatencyP95Ms, runtime.commandStartSamples)}`,
                ].join('\n'),
                inline: false,
            },
            {
                name: t(locale, 'stats.nowPlaying'),
                value: currentTrack
                    ? t(locale, 'stats.track', { title: safeContent(currentTrack.title).slice(0, 400), duration: formatDuration(currentTrack.duration) })
                    : t(locale, 'stats.none'),
                inline: false,
            }
        )
        .setFooter({ text: `${t(locale, 'stats.uptime')}: ${formatUptime(process.uptime())}` });

    await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    log.debug('Commande /stats repondue');
}

function formatPing(wsPing?: number, udpPing?: number): string {
    const ws = wsPing !== undefined ? `${Math.round(wsPing)} ms` : 'n/a';
    const udp = udpPing !== undefined ? `${Math.round(udpPing)} ms` : 'n/a';
    return `WS: ${ws}\nUDP: ${udp}`;
}

function formatDuration(totalSeconds: number): string {
    if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '0:00';
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = Math.floor(totalSeconds % 60);
    const mm = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes);
    const ss = String(seconds).padStart(2, '0');
    return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatUptime(totalSeconds: number): string {
    const seconds = Math.floor(totalSeconds % 60);
    const minutes = Math.floor((totalSeconds / 60) % 60);
    const hours = Math.floor((totalSeconds / 3600) % 24);
    const days = Math.floor(totalSeconds / 86400);

    const parts = [] as string[];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0) parts.push(`${minutes}m`);
    parts.push(`${seconds}s`);

    return parts.join(' ');
}
