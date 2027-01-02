import { SlashCommandBuilder, ChatInputCommandInteraction, GuildMember, MessageFlags } from 'discord.js';
import { guildSettingsManager } from '../services/GuildSettingsManager.js';
import { buildSettingsMessage } from '../utils/settings-ui.js';
import { commandDescriptionLocalizations, t } from '../utils/i18n.js';
import { ensureCanManageSettings, replyEphemeral } from '../utils/commandHelpers.js';

export const data = new SlashCommandBuilder()
    .setName('settings')
    .setDescription('Configure bot settings')
    .setDescriptionLocalizations(commandDescriptionLocalizations('Configure les parametres du bot', 'Configure bot settings'))
    .setDMPermission(false);

export async function execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.inGuild()) {
        await replyEphemeral(interaction, `❌ ${t(interaction.locale, 'error.guildOnly')}`, false);
        return;
    }

    // Even a permission denial can read settings to resolve the locale.
    if (!guildSettingsManager.hasCachedSettings(interaction.guildId)) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }

    const member = interaction.member as GuildMember;
    if (!(await ensureCanManageSettings(interaction, member))) {
        return;
    }

    const settings = await guildSettingsManager.getSettings(interaction.guildId).catch(() => null);
    if (!settings) {
        // The global error handler would retry the failed I/O to resolve the locale.
        await replyEphemeral(interaction, `❌ ${t(interaction.locale, 'error.settingsUnavailable')}`, false);
        return;
    }
    const message = { ...buildSettingsMessage(settings), allowedMentions: { parse: [] } };
    if (interaction.deferred) await interaction.editReply(message);
    else await interaction.reply({ ...message, flags: MessageFlags.Ephemeral });
}
