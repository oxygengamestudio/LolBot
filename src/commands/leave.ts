import { SlashCommandBuilder, ChatInputCommandInteraction, GuildMember } from 'discord.js';
import { capturePlaybackControl } from '../services/PendingPlaybackCommands.js';
import { guildSettingsManager } from '../services/GuildSettingsManager.js';
import { commandDescriptionLocalizations, t } from '../utils/i18n.js';
import { ensureCanUseBot, ensureVoiceMembership, getInteractionLocale, replyEphemeral } from '../utils/commandHelpers.js';
import { logger } from '../utils/Logger.js';

const log = logger.createModuleLogger('LeaveCmd');

export const data = new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Disconnect the bot from voice')
    .setDescriptionLocalizations(commandDescriptionLocalizations('Deconnecte le bot du canal vocal', 'Disconnect the bot from voice'))
    .setDMPermission(false);

export async function execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.inGuild()) {
        await replyEphemeral(interaction, `❌ ${t(interaction.locale, 'error.guildOnly')}`, false);
        return;
    }

    const guildId = interaction.guildId;
    const member = interaction.member as GuildMember;
    const applyControl = capturePlaybackControl(guildId, member);
    const locale = await getInteractionLocale(interaction);

    log.debug(`Commande leave par ${member.user.tag}`);

    if (!(await ensureCanUseBot(interaction, member))) {
        return;
    }
    if (!(await ensureVoiceMembership(interaction, member))) {
        return;
    }

    const settings = await guildSettingsManager.getSettings(guildId);
    const result = applyControl(false, settings.preferredVoiceChannel);
    if (!result.queue) {
        const content = result.cancelled ? `⏹️ ${t(locale, 'play.pendingCancelled')}`
            : `❌ ${t(locale, result.error ?? 'leave.notConnected')}`;
        await replyEphemeral(interaction, content);
        return;
    }
    await replyEphemeral(interaction, `👋 ${t(locale, 'leave.disconnected')}`);
}
