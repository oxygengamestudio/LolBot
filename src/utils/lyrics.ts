import type {
    ButtonInteraction,
    ChatInputCommandInteraction,
    ModalSubmitInteraction,
    Message,
    MessageCreateOptions,
    GuildMember,
    TextBasedChannel,
} from 'discord.js';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { geniusService, type LyricsResult } from '../services/GeniusService.js';
import { queueManager } from '../services/QueueManager.js';
import { nowPlayingManager } from '../services/NowPlayingManager.js';
import { config } from '../config.js';
import { resolveLocale, t } from './i18n.js';
import { logger } from './Logger.js';
import { safeContent } from './text.js';
import type { Track } from '../types/index.js';
import { ensureCanUseBot, getFreshInteractionMember, replyEphemeral } from './commandHelpers.js';
import { getDiscordErrorCode } from './discordApiErrors.js';
import { canUseBot, isBotOwner } from './permissions.js';

const log = logger.createModuleLogger('Lyrics');

type LyricsInteraction = ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction;
const publishing = new WeakSet<Message[]>();

export function captureLyricsTarget(interaction: LyricsInteraction) {
    const queue = interaction.guildId ? queueManager.getQueue(interaction.guildId) : undefined;
    const channel = queue?.textChannel ?? interaction.channel;
    const track = queue?.currentTrack;
    const previous = queue?.lyricsMessages;
    const sameTrack = () => !queue || (queueManager.getQueue(queue.guildId) === queue &&
        queue.currentTrack === track && queue.textChannel === channel && queue.playback !== 'stopping');
    const current = () => sameTrack() && queue?.lyricsMessages === previous;
    return { queue, channel, track, previous, sameTrack, current };
}

export function buildTrackLyricsQuery(track: Track): string {
    const cleanedTitle = cleanLyricsQueryText(track.title);
    const cleanedChannel = cleanLyricsQueryText(track.channelTitle ?? '');
    const query = dedupeLyricsQueryWords([cleanedTitle, cleanedChannel].filter(Boolean).join(' '));

    return query || track.title;
}

function cleanLyricsQueryText(text: string): string {
    return text
        .replace(/\b(official|officiel|officielle|lyrics?|lyric|audio|video|clip|mv|m\/v|visualizer|hd|hq|4k|8k)\b/gi, ' ')
        .replace(/\b(remastered|remaster|version|edit|prod|produced|karaoke|instrumental)\b/gi, ' ')
        .replace(/[()[\]{}]/g, ' ')
        .replace(/[|•]/g, ' ')
        .replace(/[^\p{L}\p{N}&' -]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function dedupeLyricsQueryWords(text: string): string {
    const seen = new Set<string>();
    const words: string[] = [];

    for (const word of text.split(/\s+/).filter(Boolean)) {
        const key = word
            .toLowerCase()
            .normalize('NFD')
            .replace(/\p{Diacritic}/gu, '')
            .replace(/[^a-z0-9]/g, '');
        if (!key || seen.has(key)) {
            continue;
        }
        seen.add(key);
        words.push(word);
    }

    return words.join(' ').slice(0, 180).trim();
}

export async function sendLyrics(
    interaction: LyricsInteraction,
    query: string,
    target = captureLyricsTarget(interaction)
): Promise<void> {
    if (!interaction.inGuild() || !(await ensureCanUseBot(interaction, interaction.member as GuildMember))) return;
    const locale = await resolveLocale(interaction.guildId, interaction.locale);
    const { queue, channel, track, sameTrack } = target;

    try {
        if (!target.current()) return await replyEphemeral(interaction, t(locale, 'lyrics.changed'));
        await interaction.reply({ content: t(locale, 'lyrics.loading'), flags: MessageFlags.Ephemeral });

        const result = await geniusService.getLyrics(query);
        if (!result) {
            await interaction.editReply({ content: t(locale, 'lyrics.notFound') });
            scheduleDelete(interaction);
            return;
        }

        const currentMember = await getFreshInteractionMember(interaction);
        if (!currentMember || !(await ensureCanUseBot(interaction, currentMember))) return;

        if (!channel || !isSendable(channel)) {
            await interaction.editReply({ content: t(locale, 'error.generic') });
            scheduleDelete(interaction);
            return;
        }

        if (!canPublishLyrics(channel, currentMember)) {
            await replyEphemeral(interaction, `❌ ${t(locale, 'error.noPermission')}`);
            return;
        }

        const messages = await sendLyricsMessages(channel, result, target, currentMember);
        if (typeof messages === 'string') {
            await interaction.editReply({ content: t(locale, messages) });
            scheduleDelete(interaction);
            return;
        }

        if (queue && track && sameTrack() && queue.lyricsMessages === messages) {
            await nowPlayingManager.deleteNowPlaying(queue);
            if (sameTrack() && !queue.nowPlayingMessage) await nowPlayingManager.createOrUpdateNowPlaying(queue);
        }

        await interaction.editReply({ content: `✅ ${t(locale, 'lyrics.sent')}`.trim() });
        scheduleDelete(interaction);
    } catch (error) {
        log.error('Lyrics error:', error);
        if (interaction.deferred || interaction.replied) {
            await interaction.editReply({ content: t(locale, 'error.generic') });
        } else {
            await interaction.reply({ content: t(locale, 'error.generic'), flags: MessageFlags.Ephemeral });
        }
        scheduleDelete(interaction);
    }
}

function isSendable(channel: TextBasedChannel): channel is TextBasedChannel & { send: (...args: any[]) => Promise<Message> } {
    return typeof (channel as any).send === 'function';
}

function canPublishLyrics(channel: TextBasedChannel, member: GuildMember): boolean {
    if (isBotOwner(member.user.id)) return true;
    if (!('permissionsFor' in channel)) return false;
    const permissions = channel.permissionsFor(member);
    const sendPermission = channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
    return permissions?.has([PermissionFlagsBits.ViewChannel, sendPermission]) ?? false;
}

const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u;

function prepareLyricsMessages(result: LyricsResult): MessageCreateOptions[] {
    const headerTitle = result.title && result.artist
        ? `${safeContent(result.title)} - ${safeContent(result.artist)}`
        : safeContent(result.fullTitle || result.title);
    const header = `## 🎤 ${headerTitle}`.trim();
    const source = result.url ? `Source: ${result.url}` : '';
    if ([header, source, result.lyrics].some(value => UNPAIRED_SURROGATE.test(value))) {
        throw new RangeError('Malformed lyrics text');
    }
    const chunks = splitLyrics(formatLyricsForDiscord(result.lyrics), header, source);
    return chunks.map((content, index) => {
        if (!content.trim() || content.length > MESSAGE_LIMIT || UNPAIRED_SURROGATE.test(content)) {
            throw new RangeError('Invalid lyrics message');
        }
        return {
            content,
            allowedMentions: { parse: [] },
            ...(index === chunks.length - 1 ? { components: [createDeleteButton().toJSON()] } : {}),
        };
    });
}

async function sendLyricsMessages(
    channel: TextBasedChannel & { send: (...args: any[]) => Promise<Message> },
    result: LyricsResult,
    target: ReturnType<typeof captureLyricsTarget>,
    member: GuildMember
): Promise<Message[] | 'lyrics.changed' | 'lyrics.notFound' | 'error.noPermission'> {
    const { queue, previous, track, current } = target;
    if (!current() || (previous && publishing.has(previous))) return 'lyrics.changed';
    const payloads = prepareLyricsMessages(result);
    if (!payloads.length) return 'lyrics.notFound';
    const messages: Message[] = [];
    let committed = false;
    // Two lookups may share their result. Only one can replace this exact batch.
    if (previous) publishing.add(previous);
    try {
        for (const payload of payloads) {
            messages.push(await channel.send(payload));
            // Reuse the refreshed member. Recheck local access before sending more or committing.
            if ((queue || messages.length < payloads.length) &&
                (!(await canUseBot(member)) || !canPublishLyrics(channel, member))) return 'error.noPermission';
            if (!current()) return 'lyrics.changed';
        }
        if (queue) {
            // No await between the final check, retiring the old batch and recording the new one.
            queueManager.clearLyrics(queue);
            queue.lyricsMessages = messages;
            queue.lyricsTrackId = track?.id ?? null;
        }
        committed = true;
        return messages;
    } finally {
        if (previous) publishing.delete(previous);
        // Only this attempt's acknowledged sends are ours to undo. The queue may already have changed.
        if (!committed && messages.length) void discardLyricsFragments(messages);
    }
}

async function discardLyricsFragments(messages: readonly Message[]): Promise<void> {
    const pending = messages.values();
    let failures = 0;
    async function drain(): Promise<void> {
        for (const message of pending) {
            try {
                await message.delete();
            } catch (error) {
                if (getDiscordErrorCode(error) !== 10008) failures++;
            }
        }
    }

    // Bound the burst for long batches while allowing one slow deletion to make way for others.
    await Promise.all([drain(), drain()]);
    if (failures) log.warn(`Nettoyage incomplet des paroles (${failures}/${messages.length} en échec)`);
}

const MESSAGE_LIMIT = 2_000;
const QUOTE = '> ';

function formatLyricsForDiscord(text: string): string {
    const lines = text
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .split('\n');

    return lines
        .map((line) => {
            const trimmed = line.trim();
            if (!trimmed) {
                return '';
            }

            if (/^\[[^\]]{1,80}\]$/.test(trimmed)) {
                return `**${safeContent(trimmed)}**`;
            }

            return QUOTE + safeContent(trimmed);
        })
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function splitLyrics(text: string, header: string, source: string): string[] {
    if (!text) return [];
    if (source.length > MESSAGE_LIMIT) {
        throw new RangeError('Lyrics source exceeds the Discord message limit');
    }

    if (header.length > MESSAGE_LIMIT) {
        const cut = new Intl.Segmenter().segment(header).containing(safeLimit(header, MESSAGE_LIMIT - 1))!.index;
        header = header.slice(0, cut) + '…';
    }

    const paragraphs = text.split('\n\n');
    const chunks = packLyrics(header, source, paragraphs, true);
    if (chunks.length <= 2 || paragraphs.length === 1) return chunks;

    // Keep paragraphs together unless breaking at line boundaries saves a send.
    const compact = packLyrics(header, source, paragraphs, false);
    return compact.length < chunks.length ? compact : chunks;
}

function packLyrics(header: string, source: string, paragraphs: string[], keepParagraphs: boolean): string[] {
    const chunks: string[] = [];
    let current = header;

    function append(block: string, separator: string): void {
        if (current.length + separator.length + block.length <= MESSAGE_LIMIT) {
            current += separator + block;
        } else {
            chunks.push(current);
            current = block;
        }
    }

    if (source) append(source, '\n\n');
    for (const [index, paragraph] of paragraphs.entries()) {
        // Show the first lines with the heading even when the first paragraph cannot fit.
        const whole = keepParagraphs && index > 0 && paragraph.length <= MESSAGE_LIMIT;
        const lines = whole ? [paragraph] : paragraph.split('\n');
        let separator = '\n\n';
        for (const line of lines) {
            if (line.length <= MESSAGE_LIMIT) {
                append(line, separator);
            } else {
                const remaining = MESSAGE_LIMIT - current.length - separator.length;
                for (const part of splitLongQuote(line, remaining)) append(part, separator);
            }
            separator = '\n';
        }
    }
    chunks.push(current);
    return chunks;
}

function safeLimit(text: string, limit: number): number {
    // Keep surrogate pairs and the mention neutralizer together at a hard boundary.
    return /[\uDC00-\uDFFF]/.test(text[limit]) || (text[limit] === '\u200b' && text[limit - 1] === '@')
        ? limit - 1 : limit;
}

// Section headings are bounded by the formatter. Only quoted lines can overflow.
function splitLongQuote(line: string, remaining: number): string[] {
    const text = line.slice(QUOTE.length);
    const segments = new Intl.Segmenter().segment(text);
    const capacity = MESSAGE_LIMIT - QUOTE.length;

    let oversizedUntil = 0;
    function cut(start: number, room: number): number {
        if (start + room >= text.length) return text.length;
        if (!room) return start;
        const limit = safeLimit(text, start + room);
        if (limit <= oversizedUntil) return limit;
        const boundary = segments.containing(limit)!;
        if (boundary.index > start) return boundary.index;
        const end = boundary.index + boundary.segment.length;
        const blockEnd = end + (text[end - 1] === '@' && text[end] === '\u200b' ? 1 : 0);
        if (blockEnd - start <= capacity) return start;
        // An oversized grapheme needs multiple hard cuts. Locate its end only once.
        oversizedUntil = blockEnd;
        return limit;
    }

    const parts: string[] = [];
    let start = cut(0, Math.max(0, remaining - QUOTE.length));
    if (start > 0) parts.push(QUOTE + text.slice(0, start));

    while (start < text.length) {
        const end = cut(start, capacity);
        if (end <= start) throw new RangeError('Lyrics split did not advance');
        parts.push(QUOTE + text.slice(start, end));
        start = end;
    }
    return parts;
}

function createDeleteButton(): ActionRowBuilder<ButtonBuilder> {
    const button = new ButtonBuilder()
        .setCustomId('lyrics_delete')
        .setEmoji('🗑️')
        .setStyle(ButtonStyle.Danger);

    return new ActionRowBuilder<ButtonBuilder>().addComponents(button);
}

export async function handleLyricsDelete(interaction: ButtonInteraction): Promise<void> {
    const member = interaction.member as GuildMember;
    if (!interaction.inGuild() || !(await ensureCanUseBot(interaction, member))) return;
    const guildId = interaction.guildId;
    const queue = guildId ? queueManager.getQueue(guildId) : undefined;

    if (queue && !canPublishLyrics(queue.textChannel, interaction.member as GuildMember)) {
        const locale = await resolveLocale(guildId, interaction.locale);
        await replyEphemeral(interaction, `❌ ${t(locale, 'error.noPermission')}`);
        return;
    }
    if (queue?.lyricsMessages.some(message => message.id === interaction.message.id)) {
        queueManager.clearLyrics(queue);
    }

    try {
        await interaction.reply({
            content: '🗑️',
            flags: MessageFlags.Ephemeral,
        });
        const delayMs = Math.max(1, config.audio.ephemeralInfoDeleteDelay);
        setTimeout(async () => {
            try { await interaction.deleteReply(); } catch { /* ignore */ }
        }, delayMs);
    } catch {
        // ignore
    }
}

function scheduleDelete(interaction: LyricsInteraction): void {
    const delayMs = Math.max(1, config.audio.ephemeralInfoDeleteDelay);
    setTimeout(async () => {
        try {
            await interaction.deleteReply();
        } catch {
            // Ignore
        }
    }, delayMs);
}
