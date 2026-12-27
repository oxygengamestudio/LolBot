import { SlashCommandBuilder, ChatInputCommandInteraction, GuildMember, MessageFlags } from 'discord.js';
import { capturePlaybackControl } from '../services/PendingPlaybackCommands.js';
import { guildSettingsManager } from '../services/GuildSettingsManager.js';
import { nowPlayingManager } from '../services/NowPlayingManager.js';
import { commandDescriptionLocalizations, t } from '../utils/i18n.js';
import { ensureCanUseBot, ensureVoiceMembership, getInteractionLocale, replyEphemeral } from '../utils/commandHelpers.js';
import { logger } from '../utils/Logger.js';

const log = logger.createModuleLogger('StopCmd');

export const data = new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Stop playback and clear the queue')
    .setDescriptionLocalizations(commandDescriptionLocalizations('Arrete la musique et vide la file d attente', 'Stop playback and clear the queue'))
    .setDMPermission(false);

export async function execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.inGuild()) {
        await replyEphemeral(interaction, `❌ ${t(interaction.locale, 'error.guildOnly')}`, false);
        return;
    }

    const guildId = interaction.guildId;
    const member = interaction.member as GuildMember;
    const applyControl = capturePlaybackControl(guildId, member);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const locale = await getInteractionLocale(interaction);

    log.debug(`Commande stop par ${member.user.tag}`);

    if (!(await ensureCanUseBot(interaction, member))) return;
    if (!(await ensureVoiceMembership(interaction, member))) return;

    const settings = await guildSettingsManager.getSettings(guildId);
    const shouldStay = settings.stayConnected || settings.stayConnectedAlways;
    const result = applyControl(shouldStay, settings.preferredVoiceChannel);
    if (!result.queue) {
        const content = result.cancelled ? `⏹️ ${t(locale, 'play.pendingCancelled')}`
            : `❌ ${t(locale, result.error ?? 'error.noQueue')}`;
        await replyEphemeral(interaction, content);
        return;
    }
    await nowPlayingManager.deleteNowPlaying(result.queue);
    await replyEphemeral(interaction, `⏹️ ${t(locale, shouldStay ? 'stop.stay' : 'stop.leave')}`);
}
