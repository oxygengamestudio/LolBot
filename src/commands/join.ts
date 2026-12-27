import { SlashCommandBuilder, ChatInputCommandInteraction, GuildMember, MessageFlags, TextChannel } from 'discord.js';
import type { GuildQueue } from '../types/index.js';
import { PendingPlaybackCommand, preferredVoiceChannel } from '../services/PendingPlaybackCommands.js';
import { queueManager } from '../services/QueueManager.js';
import { guildSettingsManager } from '../services/GuildSettingsManager.js';
import { canJoinVoiceChannel } from '../utils/permissions.js';
import { commandDescriptionLocalizations, t } from '../utils/i18n.js';
import { ensureCanUseBot, getInteractionLocale, replyEphemeral, scheduleDeleteReply } from '../utils/commandHelpers.js';
import { logger } from '../utils/Logger.js';

const log = logger.createModuleLogger('JoinCmd');

export const data = new SlashCommandBuilder()
    .setName('join')
    .setDescription('Join the voice channel')
    .setDescriptionLocalizations(commandDescriptionLocalizations('Rejoint le canal vocal', 'Join the voice channel'))
    .setDMPermission(false);

export async function execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.inGuild()) {
        await replyEphemeral(interaction, t(interaction.locale, 'error.guildOnly'), false);
        return;
    }

    const member = interaction.member as GuildMember;
    const command = new PendingPlaybackCommand(interaction.guildId, member.voice.channelId);
    try {
        await join(interaction, member, command);
    } finally {
        command.release();
    }
}

async function join(interaction: ChatInputCommandInteraction, member: GuildMember, command: PendingPlaybackCommand) {
    const { guildId } = command;
    const voiceChannel = member.voice.channel;
    const existingQueue = queueManager.getQueue(guildId);
    const isCurrent = (expected: GuildQueue | undefined) =>
        command.current && queueManager.getQueue(guildId) === expected;
    const locale = await getInteractionLocale(interaction);
    log.debug(`Commande join par ${member.user.tag}`);

    if (!(await ensureCanUseBot(interaction, member))) {
        return;
    }

    const settings = await guildSettingsManager.getSettings(guildId);
    const preferred = preferredVoiceChannel(member, settings.preferredVoiceChannel);
    if (settings.preferredVoiceChannel && !preferred) {
        log.warn(`Preferred channel ${settings.preferredVoiceChannel} introuvable ou invalide`);
    }
    const targetChannel = preferred ?? voiceChannel;
    if (!targetChannel) {
        await replyEphemeral(interaction, t(locale, 'join.requirePreferredOrVoice'));
        return;
    }
    command.targetId = targetChannel.id;
    if (!(await canJoinVoiceChannel(targetChannel, guildId))) {
        await replyEphemeral(interaction, t(locale, 'error.voiceJoinDenied', { channel: `<#${targetChannel.id}>` }));
        return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    // joinChannel peut remplacer une connexion. Revérifier la session après Discord.
    if (!isCurrent(existingQueue) || (!preferred && member.voice.channelId !== targetChannel.id)) {
        await replyEphemeral(interaction, t(locale, 'error.voiceJoinFailed'));
        return;
    }

    if (existingQueue?.isReconnecting) {
        await replyEphemeral(
            interaction,
            locale === 'fr' ? 'Reconnexion vocale en cours...' : 'Voice reconnect in progress...'
        );
        return;
    }

    if (existingQueue?.connection && existingQueue.connection.state.status === 'ready') {
        await replyEphemeral(interaction, t(locale, 'join.alreadyConnected', { channel: `<#${existingQueue.voiceChannel.id}>` }));
        return;
    }

    if (existingQueue && existingQueue.voiceChannel.id !== targetChannel.id) {
        await replyEphemeral(interaction, t(locale, 'error.voiceJoinFailed'));
        return;
    }

    const queue = existingQueue ?? queueManager.createQueue(guildId, interaction.channel as TextChannel, targetChannel);
    if (!existingQueue) command.bindQueue(queue);
    let connection: GuildQueue['connection'] = null;
    try {
        connection = await queueManager.joinChannel(queue);
    } catch (error) {
        log.error('Erreur lors de la connexion:', error);
    }

    const sameSession = isCurrent(queue);
    // Ne nettoyer que la file créée ici, encore inutilisée, avant tout envoi Discord.
    if (
        !connection && !existingQueue && sameSession &&
        queue.voiceChannel.id === targetChannel.id && !queue.connection &&
        !queue.isReconnecting && !queue.shouldKeepConnection &&
        queue.playback === 'idle' && !queue.currentTrack && queue.tracks.length === 0
    ) {
        // Cet échec de connexion ne doit pas annuler un /play concurrent.
        queueManager.deleteQueue(guildId, false, { preserveRecovery: true });
    }

    const connected = connection && sameSession && queue.connection === connection;
    try {
        await interaction.editReply({
            content: connected
                ? t(locale, 'join.connected', { channel: `<#${queue.voiceChannel.id}>` })
                : t(locale, 'error.voiceJoinFailed'),
            allowedMentions: { parse: [] },
        });
        scheduleDeleteReply(interaction);
    } catch (error) {
        log.warn('Impossible d’afficher le résultat de /join', error);
    }
}
