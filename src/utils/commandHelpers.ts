import type {
    BaseInteraction,
    ButtonInteraction,
    ChatInputCommandInteraction,
    GuildMember,
    InteractionEditReplyOptions,
    InteractionReplyOptions,
    ModalSubmitInteraction,
    RepliableInteraction,
    StringSelectMenuInteraction,
} from 'discord.js';
import { MessageFlags } from 'discord.js';
import { config } from '../config.js';
import { canManageSettings, canUseBot, isBotOwner } from './permissions.js';
import { resolveLocale, t } from './i18n.js';

type SupportedInteraction =
    | ChatInputCommandInteraction
    | ButtonInteraction
    | ModalSubmitInteraction
    | StringSelectMenuInteraction;

export async function getInteractionLocale(interaction: BaseInteraction): Promise<'en' | 'fr'> {
    return resolveLocale(interaction.guildId, 'locale' in interaction ? interaction.locale : null);
}

/** The callback normally includes the new message ID. Only fetch incomplete responses. */
export async function replyEphemeralWithId(
    interaction: RepliableInteraction,
    payload: InteractionReplyOptions
): Promise<string | null> {
    const response = await interaction.reply({
        ...payload,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
        withResponse: true,
    });
    // discord.js caches callback resources, unlike GET @original. Keep only the ID.
    const message = response?.resource?.message;
    if (message) message.channel?.messages.cache.delete(message.id);
    return message?.id ?? response?.interaction?.responseMessageId
        ?? (await interaction.fetchReply().catch(() => null))?.id ?? null;
}

export function getSettingsUserKey(interaction: BaseInteraction): string {
    const guildId = interaction.guildId ?? 'dm';
    return `${guildId}:${interaction.user.id}`;
}

/** A slow fallback GET must never displace a newer menu for the same member. */
export class SettingsPromptSender<T extends RepliableInteraction> {
    private readonly pending = new Map<string, symbol>();

    constructor(private readonly register: (interaction: T, messageId: string) => void) {}

    async send(interaction: T, payload: InteractionReplyOptions): Promise<void> {
        const key = getSettingsUserKey(interaction);
        const request = Symbol();
        this.pending.set(key, request);
        try {
            const id = await replyEphemeralWithId(interaction, payload);
            if (!id || this.pending.get(key) !== request) {
                await interaction.deleteReply().catch(() => {});
                return;
            }
            this.register(interaction, id);
        } finally {
            if (this.pending.get(key) === request) this.pending.delete(key);
        }
    }

    clear(): void {
        this.pending.clear();
    }
}

export async function replyEphemeral(
    interaction: RepliableInteraction,
    content: string,
    autoDelete = true
): Promise<void> {
    const payload: InteractionReplyOptions = {
        content,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
    };

    if (interaction.deferred && !interaction.replied) {
        const editPayload: InteractionEditReplyOptions = {
            content,
            allowedMentions: { parse: [] },
        };
        await interaction.editReply(editPayload);
    } else if (interaction.replied) {
        await interaction.followUp(payload);
    } else {
        await interaction.reply(payload);
    }

    if (autoDelete) {
        scheduleDeleteReply(interaction);
    }
}

export function scheduleDeleteReply(interaction: RepliableInteraction, delayMs = config.audio.ephemeralInfoDeleteDelay): void {
    const safeDelayMs = Math.max(1, delayMs);
    setTimeout(async () => {
        try {
            await interaction.deleteReply();
        } catch {
            // Ignore.
        }
    }, safeDelayMs);
}

export const deleteEphemeralAfterDelay = scheduleDeleteReply;

export async function ensureCanUseBot(
    interaction: SupportedInteraction,
    member: GuildMember
): Promise<boolean> {
    if (await canUseBot(member)) {
        return true;
    }

    const locale = await getInteractionLocale(interaction);
    await replyEphemeral(interaction, `❌ ${t(locale, 'error.noPermission')}`);
    return false;
}

export async function ensureCanManageSettings(
    interaction: SupportedInteraction,
    member: GuildMember
): Promise<boolean> {
    if (await canManageSettings(member)) {
        return true;
    }

    const locale = await getInteractionLocale(interaction);
    await replyEphemeral(interaction, `❌ ${t(locale, 'error.manageSettings')}`, false);
    return false;
}

export async function ensureVoiceMembership(
    interaction: SupportedInteraction,
    member: GuildMember
): Promise<boolean> {
    if (member.voice.channel) {
        return true;
    }

    const locale = await getInteractionLocale(interaction);
    await replyEphemeral(interaction, `❌ ${t(locale, 'error.mustBeInVoice')}`);
    return false;
}

export async function ensureSameVoiceChannel(
    interaction: SupportedInteraction,
    member: GuildMember,
    botChannelId: string
): Promise<boolean> {
    if (member.voice.channelId === botChannelId) {
        return true;
    }

    const locale = await getInteractionLocale(interaction);
    await replyEphemeral(interaction, `❌ ${t(locale, 'error.sameVoice')}`);
    return false;
}

export async function checkBasicPermissions(
    interaction: ChatInputCommandInteraction,
    member: GuildMember
): Promise<boolean> {
    return ensureCanUseBot(interaction, member);
}

export async function ensureCanControlPlayback(interaction: SupportedInteraction, member: GuildMember, botChannelId: string): Promise<boolean> {
    if (!(await ensureCanUseBot(interaction, member))) return false;
    if (isBotOwner(member.user.id)) return true;
    return ensureSameVoiceChannel(interaction, member, botChannelId);
}

export async function getFreshInteractionMember(interaction: SupportedInteraction): Promise<GuildMember | null> {
    if (!interaction.guild) return null;
    if (isBotOwner(interaction.user.id)) return interaction.member as GuildMember;
    try { return await interaction.guild.members.fetch({ user: interaction.user.id, force: true }); }
    catch { return null; }
}
