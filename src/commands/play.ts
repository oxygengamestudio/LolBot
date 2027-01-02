import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonInteraction,
    ButtonStyle,
    SlashCommandBuilder,
    AutocompleteInteraction,
    ChatInputCommandInteraction,
    DiscordAPIError,
    GuildMember,
    HTTPError,
    MessageFlags,
    StageChannel,
    StringSelectMenuInteraction,
    TextChannel,
    VoiceChannel,
} from 'discord.js';
import { randomUUID } from 'node:crypto';
import { youtubeService } from '../services/YouTubeService.js';
import { soundCloudService } from '../services/SoundCloudService.js';
import { PendingPlaybackCommand, preferredVoiceChannel } from '../services/PendingPlaybackCommands.js';
import { queueManager } from '../services/QueueManager.js';
import { runtimeTelemetry } from '../services/RuntimeTelemetry.js';
import { incidentJournal } from '../services/IncidentJournal.js';
import { canBeginPlayback } from '../services/GuildPlayback.js';
import { canUseBot, canJoinVoiceChannel, isBotOwner } from '../utils/permissions.js';
import { guildSettingsManager } from '../services/GuildSettingsManager.js';
import { config } from '../config.js';
import { logger } from '../utils/Logger.js';
import { isKnownInteractionResponseError } from '../utils/discordApiErrors.js';
import type { GuildQueue, SearchResult, Track } from '../types/index.js';
import { commandDescriptionLocalizations, resolveLocale, t } from '../utils/i18n.js';
import { safeContent, truncate } from '../utils/text.js';
import { ensureCanUseBot, ensureVoiceMembership, getFreshInteractionMember, replyEphemeral } from '../utils/commandHelpers.js';

const log = logger.createModuleLogger('PlayCmd');
const AUTOCOMPLETE_DEBOUNCE_MS = 1_500;
const AUTOCOMPLETE_HINT_PREFIX = '__hint_';
const AUTOCOMPLETE_HINT_START_TYPING = '__hint_start_typing__';
const AUTOCOMPLETE_HINT_REFINE = '__hint_refine_query__';
const AUTOCOMPLETE_HINT_NO_RESULTS = '__hint_no_results__';
const MAX_AUTOCOMPLETE_OPTIONS = 25;
const PLAY_PLAYLIST_PREFIX = 'play_playlist';

type AutocompleteOption = { name: string; value: string };
type PlayInteraction = ChatInputCommandInteraction | StringSelectMenuInteraction | ButtonInteraction;
type PlayRequest = {
    interaction: PlayInteraction;
    guildId: string;
    member: GuildMember;
    voiceChannel: VoiceChannel | StageChannel;
    textChannel: TextChannel;
    locale: 'en' | 'fr';
    command: PendingPlaybackCommand;
    startedAt: number;
    textSearch?: boolean;
};
export type PlayInputKind = 'youtube' | 'soundcloud' | 'unsupported-soundcloud' | 'unsupported-url' | 'search';
type PlayDestination =
    | { kind: PlayInputKind | 'invalid-playlist' }
    | { kind: 'playlist'; playlistId: string }
    | { kind: 'playlist-choice'; playlistId: string; videoId: string };
type AutocompleteState = {
    lastApiCallAt: number;
    lastQuery: string;
    lastOptions: AutocompleteOption[];
};
type PendingPlaylistChoice = {
    command: PendingPlaybackCommand;
    guildId: string;
    userId: string;
    textChannelId: string;
    voiceChannelId: string;
    playlistId: string;
    videoId: string;
};

const autocompleteState = new Map<string, AutocompleteState>();
const autocompleteAbortControllers = new Map<string, { query: string; controller: AbortController }>();
const pendingPlaylistChoices = new Map<string, PendingPlaylistChoice>();

export const data = new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play from YouTube or SoundCloud')
    .setDescriptionLocalizations(commandDescriptionLocalizations('Joue une piste YouTube ou SoundCloud', 'Play from YouTube or SoundCloud'))
    .setDMPermission(false)
    .addStringOption(option =>
        option
            .setName('query')
            .setDescription('YouTube/SoundCloud URL or YouTube search terms')
            .setDescriptionLocalizations(commandDescriptionLocalizations('URL YouTube/SoundCloud ou recherche YouTube', 'YouTube/SoundCloud URL or YouTube search terms'))
            .setRequired(true)
            .setAutocomplete(true)
    );

export async function execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.inGuild()) {
        await interaction.reply({
            content: `❌ ${t(interaction.locale, 'error.guildOnly')}`,
            allowedMentions: { parse: [] },
        });
        return;
    }

    const member = interaction.member as GuildMember;
    const command = new PendingPlaybackCommand(interaction.guildId, member.voice.channelId);
    try {
        await play(interaction, member, command);
    } finally {
        command.release();
    }
}

async function play(interaction: ChatInputCommandInteraction, member: GuildMember, command: PendingPlaybackCommand) {
    const startedAt = Date.now();
    const voiceChannel = member.voice.channel;
    const locale = await resolveLocale(interaction.guildId, interaction.locale);

    log.debug(`Commande play par ${member.user.tag}`);

    // Vérification permissions
    if (!(await canUseBot(member))) {
        await interaction.reply({
            content: `❌ ${t(locale, 'error.noPermission')}`,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
        });
        deleteEphemeralAfterDelay(interaction);
        return;
    }

    if (!voiceChannel) {
        await interaction.reply({
            content: `❌ ${t(locale, 'error.mustBeInVoice')}`,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
        });
        deleteEphemeralAfterDelay(interaction);
        return;
    }

    const { guildId } = command;
    const query = interaction.options.getString('query', true);
    if (isAutocompleteHintValue(query)) {
        await interaction.reply({
            content: `ℹ️ ${t(locale, 'error.interactionHint')}`,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
        });
        deleteEphemeralAfterDelay(interaction);
        return;
    }

    const textChannel = interaction.channel as TextChannel;

    const settings = await guildSettingsManager.getSettings(guildId);
    const preferred = preferredVoiceChannel(member, settings.preferredVoiceChannel);
    if (settings.preferredVoiceChannel && !preferred) {
        log.warn(`Preferred channel ${settings.preferredVoiceChannel} introuvable ou invalide`);
    }
    const targetChannel = preferred ?? voiceChannel;
    command.targetId = targetChannel.id;
    if (!(await canJoinVoiceChannel(targetChannel, guildId))) {
        await interaction.reply({
            content: `❌ ${t(locale, 'error.voiceJoinDenied', { channel: `<#${targetChannel.id}>` })}`,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
        });
        deleteEphemeralAfterDelay(interaction);
        return;
    }

    const destination = command.current ? resolvePlayDestination(query) : null;
    const searching = destination?.kind === 'search' ? {
        content: t(locale, 'play.searching', { query: safeContent(query) }),
        allowedMentions: { parse: [] },
    } : null;
    // La limite porte sur le texte traduit, après neutralisation des mentions.
    const replyWithSearch = searching !== null && searching.content.length <= 2_000;
    try {
        if (replyWithSearch) {
            await interaction.reply({ ...searching, flags: MessageFlags.Ephemeral });
        } else if (destination?.kind === 'playlist') {
            await interaction.reply({
                content: t(locale, 'play.playlistLoading'),
                flags: MessageFlags.Ephemeral,
                components: [],
                allowedMentions: { parse: [] },
            });
        } else {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        }
    } catch (error) {
        if (isKnownInteractionResponseError(error)) {
            log.warn('Interaction /play déjà traitée ou expirée, abandon.');
            return;
        }
        throw error;
    }

    const request = {
        interaction, guildId, member, voiceChannel: targetChannel, textChannel, locale, command, startedAt,
        textSearch: searching !== null,
    };
    if (request.textSearch && !isCurrent(request)) return confirmCancellation(request);
    try {
        if (!destination || !isCurrent(request)) return await rejectPlayInput(interaction, locale, 'play.cancelled');
        switch (destination.kind) {
            case 'youtube':
                log.debug('Detecte comme URL YouTube');
                await addVideoUrlToQueue(request, query);
                break;
            case 'playlist':
                await addPlaylistToQueue(request, destination.playlistId);
                break;
            case 'playlist-choice':
                await promptPlaylistChoice(request, destination.playlistId, destination.videoId);
                break;
            case 'invalid-playlist':
                log.warn('ID de playlist invalide');
                await interaction.editReply({
                    content: t(locale, 'play.playlistInvalid'),
                    allowedMentions: { parse: [] },
                });
                deleteEphemeralAfterDelay(interaction);
                break;
            case 'soundcloud':
                log.debug('Detecte comme URL SoundCloud');
                await handleSoundCloudUrl(request, query);
                break;
            case 'unsupported-soundcloud':
                await rejectPlayInput(interaction, locale, 'play.soundcloudTrackOnly');
                break;
            case 'unsupported-url':
                await rejectPlayInput(interaction, locale, 'play.unsupportedUrl');
                break;
            case 'search':
                log.debug('Detecte comme recherche YouTube (auto)');
                if (searching && !replyWithSearch) await interaction.editReply(searching);
                await handleSearchAuto(request, query);
                break;
        }
    } catch {
        if (request.textSearch && !isCurrent(request)) return confirmCancellation(request);
        if (isCurrent(request)) log.error('Impossible de traiter la commande de lecture');
        await interaction.editReply({
            content: t(locale, isCurrent(request) ? 'error.generic' : 'play.cancelled'),
            allowedMentions: { parse: [] },
        });
        deleteEphemeralAfterDelay(interaction);
    }
}

function resolvePlayDestination(query: string): PlayDestination {
    const kind = classifyPlayInput(query);
    if (kind !== 'youtube' || !youtubeService.isPlaylistUrl(query)) return { kind };

    log.debug('URL de playlist detectee');
    const playlistId = youtubeService.extractPlaylistId(query);
    if (!playlistId) return { kind: 'invalid-playlist' };
    const videoId = youtubeService.extractVideoId(query);
    return videoId ? { kind: 'playlist-choice', playlistId, videoId } : { kind: 'playlist', playlistId };
}

export function classifyPlayInput(query: string): PlayInputKind {
    const normalized = query.trim();
    if (youtubeService.isYouTubeUrl(normalized)) return 'youtube';

    const soundCloudKind = soundCloudService.classifyUrl(normalized);
    if (soundCloudKind === 'track' || soundCloudKind === 'short') return 'soundcloud';
    if (soundCloudKind === 'unsupported') return 'unsupported-soundcloud';

    try {
        new URL(normalized);
        return 'unsupported-url';
    } catch {
        if (looksLikeWebUrl(normalized)) return 'unsupported-url';
    }
    return 'search';
}

function looksLikeWebUrl(value: string): boolean {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return true;
    if (/^www\.[^\s/]+(?:\/|$)/i.test(value)) return true;
    return /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\//i.test(value);
}

async function rejectPlayInput(
    interaction: PlayInteraction,
    locale: 'en' | 'fr',
    key: string
): Promise<void> {
    await interaction.editReply({
        content: t(locale, key),
        components: [],
        allowedMentions: { parse: [] },
    });
    deleteEphemeralAfterDelay(interaction);
}


export async function handlePlaylistChoice(interaction: ButtonInteraction): Promise<void> {
    const startedAt = Date.now();
    const parsed = parsePlaylistChoiceId(interaction.customId);
    const payload = parsed ? pendingPlaylistChoices.get(parsed.id) : null;
    if (!parsed || !payload) {
        await replyEphemeral(interaction, 'Cette confirmation a expiré. Relance `/play`.');
        return;
    }

    if (interaction.user.id !== payload.userId || interaction.guildId !== payload.guildId) {
        await interaction.reply({
            content: 'Cette confirmation ne vous appartient pas.',
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
        });
        return;
    }

    if (!interaction.inCachedGuild() || !(await canUseBot(interaction.member))) {
        await interaction.reply({
            content: `❌ ${t(interaction.locale, 'error.noPermission')}`,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
        });
        return;
    }

    const guild = interaction.guild;
    const member = interaction.member as GuildMember;
    const textChannel = guild?.channels.cache.get(payload.textChannelId) as TextChannel | undefined;
    const voiceChannel = guild?.channels.cache.get(payload.voiceChannelId);
    if (!guild || !textChannel || !voiceChannel?.isVoiceBased()) {
        expireChoice(parsed.id);
        await interaction.update({
            content: 'Salon introuvable. Relance `/play`.',
            components: [],
            allowedMentions: { parse: [] },
        });
        return;
    }

    // The member may have left voice while the playlist confirmation was pending.
    // Keep using the channel selected when /play ran (including a preferred channel),
    // but never resolve media or enqueue tracks for a member who is no longer in voice.
    if (!member.voice.channel && !isBotOwner(member.user.id)) {
        expireChoice(parsed.id);
        await interaction.update({
            content: `❌ ${t(interaction.locale, 'error.mustBeInVoice')}`,
            components: [],
            allowedMentions: { parse: [] },
        });
        return;
    }

    if (!(await canJoinVoiceChannel(voiceChannel, guild.id))) {
        expireChoice(parsed.id);
        await interaction.update({
            content: `Je n'ai pas l'autorisation de rejoindre <#${voiceChannel.id}>.`,
            components: [],
            allowedMentions: { parse: [] },
        });
        return;
    }

    if (!(await ensurePlayAccess(interaction, voiceChannel as VoiceChannel | StageChannel, false))) return;

    const locale = await resolveLocale(guild.id, interaction.locale);
    const request: PlayRequest = {
        interaction, guildId: guild.id, member, voiceChannel: voiceChannel as VoiceChannel | StageChannel,
        textChannel, locale, command: payload.command, startedAt,
    };
    // Deux clics peuvent tous les deux avoir franchi les contrôles d'accès.
    if (!pendingPlaylistChoices.delete(parsed.id)) {
        await replyEphemeral(interaction, t(locale, 'play.cancelled'));
        return;
    }
    try {
        if (!isCurrent(request)) {
            await interaction.update({
                content: t(locale, 'play.cancelled'), components: [], allowedMentions: { parse: [] },
            });
            return;
        }
        await interaction.update({
            content: parsed.choice === 'video'
                ? 'Chargement de la vidéo...'
                : t(locale, 'play.playlistLoading'),
            components: [],
            allowedMentions: { parse: [] },
        });

        if (!isCurrent(request)) return rejectPlayInput(interaction, locale, 'play.cancelled');
        if (parsed.choice === 'video') {
            await addVideoUrlToQueue(request, `https://www.youtube.com/watch?v=${payload.videoId}`);
        } else {
            await addPlaylistToQueue(request, payload.playlistId);
        }
    } finally {
        payload.command.release();
    }
}

function expireChoice(id: string): void {
    const choice = pendingPlaylistChoices.get(id);
    if (choice && pendingPlaylistChoices.delete(id)) choice.command.release();
}


function parsePlaylistChoiceId(customId: string): { id: string; choice: 'video' | 'playlist' } | null {
    if (!customId.startsWith(`${PLAY_PLAYLIST_PREFIX}:`)) {
        return null;
    }

    const [, id, choice] = customId.split(':');
    if (!id || (choice !== 'video' && choice !== 'playlist')) {
        return null;
    }

    return { id, choice };
}

function isCurrent(request: PlayRequest): boolean {
    return request.command.current;
}

/** Mesurer uniquement le fournisseur, sans le temps de saisie, de confirmation ni de réponse Discord. */
async function lookup<T>(request: PlayRequest, fetch: () => Promise<T>): Promise<T> {
    const start = Date.now();
    try {
        return await fetch();
    } catch (error) {
        incidentJournal.record(randomUUID(), 'search', isCurrent(request) ? 'failed' : 'cancelled', 'unexpected');
        throw error;
    } finally {
        runtimeTelemetry.recordSearch(Date.now() - start);
    }
}

async function promptPlaylistChoice(request: PlayRequest, playlistId: string, videoId: string): Promise<void> {
    const { interaction, guildId, voiceChannel, textChannel, locale, command } = request;
    const selectionId = createPendingId();
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(`${PLAY_PLAYLIST_PREFIX}:${selectionId}:video`)
            .setLabel(t(locale, 'play.playlistChoiceVideo'))
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`${PLAY_PLAYLIST_PREFIX}:${selectionId}:playlist`)
            .setLabel(t(locale, 'play.playlistChoicePlaylist'))
            .setStyle(ButtonStyle.Secondary)
    );

    command.retain();
    pendingPlaylistChoices.set(selectionId, {
        command, guildId, userId: interaction.user.id, textChannelId: textChannel.id,
        voiceChannelId: voiceChannel.id, playlistId, videoId,
    });
    try {
        await interaction.editReply({
            content: t(locale, 'play.playlistChoicePrompt'),
            components: [row],
            allowedMentions: { parse: [] },
        });
        setTimeout(() => expireChoice(selectionId), config.audio.ephemeralInteractiveDeleteDelay).unref?.();
    } catch (error) {
        expireChoice(selectionId);
        throw error;
    }
}

async function addPlaylistToQueue(request: PlayRequest, playlistId: string): Promise<void> {
    const { interaction, member, locale, guildId } = request;
    const playlist = await lookup(request, () => youtubeService.getPlaylistTracks(
        playlistId, member.displayName, member.id, { scopeKey: guildId }
    ));
    if (!isCurrent(request)) return rejectPlayInput(interaction, locale, 'play.cancelled');
    if (!playlist?.tracks.length) {
        incidentJournal.record(randomUUID(), 'search', 'failed', 'no_result');
        return rejectPlayInput(interaction, locale, 'play.playlistEmpty');
    }
    await enqueue(request, playlist.tracks.slice(0, config.audio.maxPlaylistTracks), playlist.title);
}

async function addVideoUrlToQueue(request: PlayRequest, url: string): Promise<void> {
    const { member, guildId } = request;
    const videoId = youtubeService.extractVideoId(url);
    if (videoId) {
        queueManager.prewarmSource(guildId, { id: videoId, url: `https://www.youtube.com/watch?v=${videoId}` });
    }
    const track = await lookup(request, () => youtubeService.createTrackFromUrl(
        url, member.displayName, member.id, { scopeKey: guildId }
    ));
    await addTrackToQueue(request, track);
}

// SoundCloud lance une requête indépendante. YouTube mutualise ses recherches et
// ses métadonnées par serveur : interrompre le fournisseur annulerait aussi les autres appels.
async function handleSoundCloudUrl(request: PlayRequest, url: string): Promise<void> {
    const { member, guildId } = request;
    const track = await lookup(request, () => soundCloudService.createTrackFromUrl(
        url, member.displayName, member.id, { scopeKey: guildId, signal: request.command.signal }
    ));
    await addTrackToQueue(request, track);
}

async function ensureQueueForPlayback(request: PlayRequest): Promise<GuildQueue | null> {
    const { interaction, voiceChannel, textChannel, locale, guildId } = request;
    if (!(await ensurePlayAccess(interaction, voiceChannel, true)) || !isCurrent(request)) return null;

    const queue = queueManager.getQueue(guildId);
    if (!queue) {
        const created = queueManager.createQueue(guildId, textChannel, voiceChannel);
        request.command.bindQueue(created);
        return created;
    }
    if (queue.voiceChannel.id === voiceChannel.id) return queue;

    const moved = await queueManager.moveToChannel(queue, voiceChannel);
    if (!isCurrent(request) || queueManager.getQueue(guildId) !== queue) return null;
    if (!moved) {
        await interaction.editReply({
            content: `❌ ${t(locale, 'settings.preferredMoveFailed')}`,
            components: [],
            allowedMentions: { parse: [] },
        });
        return null;
    }
    if (!(await ensurePlayAccess(interaction, voiceChannel, true))) return null;
    return queue;
}

async function ensurePlayAccess(
    interaction: PlayInteraction,
    target: VoiceChannel | StageChannel,
    refreshMember: boolean
): Promise<boolean> {
    const member = refreshMember ? await getFreshInteractionMember(interaction) : interaction.member as GuildMember;
    if (!member || !(await ensureCanUseBot(interaction, member))) return false;
    const locale = await resolveLocale(interaction.guildId, interaction.locale);
    if (!isBotOwner(member.user.id)) {
        if (!(await ensureVoiceMembership(interaction, member))) return false;
        const settings = await guildSettingsManager.getSettings(interaction.guildId!);
        if (member.voice.channelId !== target.id && settings.preferredVoiceChannel !== target.id) {
            await replyEphemeral(interaction, `❌ ${t(locale, 'error.sameVoice')}`);
            return false;
        }
    }
    if (!(await canJoinVoiceChannel(target, interaction.guildId!))) {
        await replyEphemeral(interaction, `❌ ${t(locale, 'error.voiceJoinDenied', { channel: `<#${target.id}>` })}`);
        return false;
    }
    return true;
}

async function confirmCancellation({ interaction, locale, command, textSearch }: PlayRequest): Promise<void> {
    if (!textSearch) return rejectPlayInput(interaction, locale, 'play.cancelled');
    const reserve = command.reserveCancellationReply;
    const onSuccess = reserve && await reserve();
    try {
        await rejectPlayInput(interaction, locale, 'play.cancelled');
        onSuccess?.();
    } catch (error) {
        if (isKnownInteractionResponseError(error) || (error instanceof DiscordAPIError && error.status === 404)) return;
        // discord.js has already exhausted its HTTP and transport retries for this edit.
        if (error instanceof HTTPError) {
            log.warn(`Échec de la réponse d’annulation de recherche (HTTP ${error.status}).`);
        } else if (error instanceof Error && (error.name === 'AbortError' ||
            ('code' in error && error.code === 'ECONNRESET') || error.message.includes('ECONNRESET'))) {
            log.warn('Échec réseau de la réponse d’annulation de recherche.');
        } else {
            throw error;
        }
        deleteEphemeralAfterDelay(interaction);
    }
}

async function handleSearchAuto(request: PlayRequest, query: string): Promise<void> {
    const { interaction, member, locale, guildId } = request;
    if (!isCurrent(request)) return confirmCancellation(request);
    const track = await lookup(request, async () => {
        const [selected] = await youtubeService.searchWithRanking(query, config.audio.searchResults, {
            scopeKey: guildId, playbackSignal: request.command.signal,
        });
        if (!selected || !isCurrent(request)) return null;
        return youtubeService.createTrackFromSearch(selected, member.displayName, member.id);
    });
    if (!isCurrent(request)) return confirmCancellation(request);
    if (!track) {
        incidentJournal.record(randomUUID(), 'search', 'failed', 'no_result');
        return rejectPlayInput(interaction, locale, 'play.noResults');
    }
    await enqueue(request, [track]);
}

async function addTrackToQueue(request: PlayRequest, track: Track | null): Promise<void> {
    const { interaction, locale } = request;
    if (!isCurrent(request)) return rejectPlayInput(interaction, locale, 'play.cancelled');
    if (!track) {
        incidentJournal.record(randomUUID(), 'search', 'failed', 'no_result');
        return rejectPlayInput(interaction, locale, 'play.mediaLoadFailed');
    }
    await enqueue(request, [track]);
}

async function enqueue(request: PlayRequest, tracks: Track[], playlistTitle?: string): Promise<void> {
    const { interaction, locale, guildId } = request;
    const queue = await ensureQueueForPlayback(request);
    if (!isCurrent(request) || (queue && (queueManager.getQueue(guildId) !== queue ||
        queue.voiceChannel.id !== request.voiceChannel.id || queueManager.isMoving(queue)))) {
        return confirmCancellation(request);
    }
    if (!queue) {
        deleteEphemeralAfterDelay(interaction);
        return;
    }
    const added = playlistTitle !== undefined
        ? queueManager.addTracks(guildId, tracks)
        : queueManager.addTrack(guildId, tracks[0]);
    if (added <= 0) return rejectPlayInput(interaction, locale, 'play.queueFull');
    request.command.bindTracks(tracks, added);

    let content = playlistTitle !== undefined
        ? t(locale, 'play.playlistAdded', { title: safeContent(playlistTitle), count: added })
        : t(locale, 'play.trackAdded', { title: safeContent(tracks[0].title) });
    if (canBeginPlayback(queue)) {
        const result = await queueManager.playNext(guildId);
        if (result.status === 'failed' && result.code === 'cancelled') {
            return confirmCancellation(request);
        }
        const continued = result.status === 'failed' ? result.continuedWith : undefined;
        if (result.status !== 'started' && !continued) {
            return rejectPlayInput(interaction, locale, 'play.mediaLoadFailed');
        }
        const started = result.status === 'started' ? result.track : continued;
        if (started && tracks.slice(0, added).includes(started)) {
            runtimeTelemetry.recordCommandStart(Date.now() - request.startedAt);
        }
        if (continued) content = t(locale, 'play.continued', { title: safeContent(continued.title) });
    }
    await interaction.editReply({ content, components: [], allowedMentions: { parse: [] } });
    deleteEphemeralAfterDelay(interaction);
}

function truncateString(str: string, maxLength: number): string {
    return truncate(str, maxLength);
}

function createPendingId(): string {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

async function deleteEphemeralAfterDelay(interaction: PlayInteraction): Promise<void> {
    const delayMs = Math.max(1, config.audio.ephemeralInfoDeleteDelay);
    setTimeout(async () => {
        try {
            await interaction.deleteReply();
        } catch (error) {
            // Ignore
        }
    }, delayMs);
}

export async function autocomplete(interaction: AutocompleteInteraction): Promise<void> {
    if (!interaction.inCachedGuild() || !(await canUseBot(interaction.member))) {
        await safeAutocompleteRespond(interaction, [], true);
        return;
    }

    const focusedValue = interaction.options.getFocused() as string;
    const query = focusedValue.trim();
    const locale = await resolveLocale(interaction.guildId, interaction.locale);
    const key = getAutocompleteKey(interaction);

    if (!query) {
        cancelAutocomplete(key);
        await safeAutocompleteRespond(interaction, [
            {
                name: `✍️ ${t(locale, 'play.autocomplete.startTyping')}`,
                value: AUTOCOMPLETE_HINT_START_TYPING,
            },
        ]);
        return;
    }

    const inputKind = classifyPlayInput(query);
    if (inputKind !== 'search') {
        cancelAutocomplete(key);
        await safeAutocompleteRespond(interaction, [], true);
        return;
    }

    if (query.length < 2) {
        cancelAutocomplete(key);
        await safeAutocompleteRespond(interaction, [
            {
                name: `⌨️ ${t(locale, 'play.autocomplete.refine')}`,
                value: AUTOCOMPLETE_HINT_REFINE,
            },
        ]);
        return;
    }

    const state = autocompleteState.get(key);
    const now = Date.now();
    for (const [id, entry] of autocompleteState) {
        if (now - entry.lastApiCallAt >= 60_000) autocompleteState.delete(id);
    }
    while (autocompleteState.size >= 1_000) autocompleteState.delete(autocompleteState.keys().next().value!);

    if (state && state.lastQuery === query) {
        await safeAutocompleteRespond(interaction, state.lastOptions);
        return;
    }

    if (state && now - state.lastApiCallAt < AUTOCOMPLETE_DEBOUNCE_MS) {
        const throttledOptions = withHintOption(
            state.lastOptions,
            `⏳ ${t(locale, 'play.autocomplete.cooldown')}`,
            AUTOCOMPLETE_HINT_REFINE
        );
        await safeAutocompleteRespond(interaction, throttledOptions);
        return;
    }

    const activeSearch = autocompleteAbortControllers.get(key);
    autocompleteState.set(key, { lastApiCallAt: now, lastQuery: query, lastOptions: state?.lastOptions ?? [] });
    if (activeSearch && activeSearch.query !== query) {
        cancelAutocomplete(key);
    }
    const abortController = activeSearch?.query === query
        ? activeSearch.controller
        : new AbortController();
    autocompleteAbortControllers.set(key, { query, controller: abortController });

    try {
        const results = await youtubeService.search(query, config.audio.searchResults, {
            scopeKey: interaction.guildId,
            signal: abortController.signal,
        });

        const options = results.map(r => ({
            name: truncateString(`${r.title} ${r.duration}`, 100),
            value: `https://www.youtube.com/watch?v=${r.id}`,
        }));

        const safeOptions = options.length > 0
            ? options
            : [{
                name: `🔎 ${t(locale, 'play.autocomplete.noResults')}`,
                value: AUTOCOMPLETE_HINT_NO_RESULTS,
            }];

        autocompleteState.set(key, {
            lastApiCallAt: Date.now(),
            lastQuery: query,
            lastOptions: safeOptions,
        });

        await safeAutocompleteRespond(interaction, safeOptions);
    } catch (error) {
        if (abortController.signal.aborted) {
            return;
        }
        if (isKnownInteractionResponseError(error)) {
            log.warn('Autocomplete déjà traitée ou expirée, abandon.');
            return;
        }
        log.error('Erreur autocomplete:', error);
        await safeAutocompleteRespond(interaction, [
            {
                name: `⚠️ ${t(locale, 'error.generic')}`,
                value: AUTOCOMPLETE_HINT_REFINE,
            },
        ]);
    } finally {
        if (autocompleteAbortControllers.get(key)?.controller === abortController) {
            autocompleteAbortControllers.delete(key);
        }
    }
}

function cancelAutocomplete(key: string): void {
    const controller = autocompleteAbortControllers.get(key);
    if (!controller) {
        return;
    }
    controller.controller.abort();
    autocompleteAbortControllers.delete(key);
}

function withHintOption(
    options: AutocompleteOption[],
    hintName: string,
    hintValue: string
): AutocompleteOption[] {
    const unique = options.filter(option => option.value !== hintValue);
    if (unique.length >= MAX_AUTOCOMPLETE_OPTIONS) {
        return unique.slice(0, MAX_AUTOCOMPLETE_OPTIONS);
    }

    return [
        ...unique,
        {
            name: truncateString(hintName, 100),
            value: hintValue,
        },
    ];
}

function isAutocompleteHintValue(value: string): boolean {
    return value.startsWith(AUTOCOMPLETE_HINT_PREFIX);
}

function getAutocompleteKey(interaction: {
    guildId?: string | null;
    channelId?: string | null;
    user: { id: string };
}): string {
    return interaction.user.id;
}

async function safeAutocompleteRespond(
    interaction: { respond: (options: Array<{ name: string; value: string }>) => Promise<void> },
    options: Array<{ name: string; value: string }>,
    allowEmpty = false
): Promise<void> {
    try {
        const fallback = options.length > 0 || allowEmpty
            ? options
            : [{
                name: `✍️ ${t('fr', 'play.autocomplete.startTyping')}`,
                value: AUTOCOMPLETE_HINT_START_TYPING,
            }];
        await interaction.respond(fallback.slice(0, MAX_AUTOCOMPLETE_OPTIONS));
    } catch (error) {
        if (isKnownInteractionResponseError(error)) {
            return;
        }
        throw error;
    }
}
