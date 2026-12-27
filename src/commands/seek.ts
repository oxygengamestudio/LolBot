import { SlashCommandBuilder, ChatInputCommandInteraction, GuildMember } from 'discord.js';
import { queueManager } from '../services/QueueManager.js';
import { commandDescriptionLocalizations, t } from '../utils/i18n.js';
import { isBotOwner } from '../utils/permissions.js';
import { ensureCanUseBot, ensureCanControlPlayback, getInteractionLocale, replyEphemeral, scheduleDeleteReply } from '../utils/commandHelpers.js';

export const data = new SlashCommandBuilder()
    .setName('seek')
    .setDescription('Move playback forward or backward')
    .setDescriptionLocalizations(commandDescriptionLocalizations('Avance ou recule la lecture de X secondes', 'Move playback forward or backward'))
    .setDMPermission(false)
    .addIntegerOption((option) =>
        option
            .setName('seconds')
            .setDescription('Seconds to move (positive or negative)')
            .setDescriptionLocalizations(commandDescriptionLocalizations('Nombre de secondes (positif ou negatif)', 'Seconds to move (positive or negative)'))
            .setRequired(true)
    );

export async function execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.inGuild()) {
        await replyEphemeral(interaction, `❌ ${t(interaction.locale, 'error.guildOnly')}`, false);
        return;
    }

    const guildId = interaction.guildId;
    const epoch = queueManager.getCommandEpoch(guildId);
    const queue = queueManager.getQueue(guildId);
    const expectedTrack = queue?.currentTrack;
    const voiceChannelId = queue?.voiceChannel.id;
    const member = interaction.member as GuildMember;
    const locale = await getInteractionLocale(interaction);

    if (!(await ensureCanUseBot(interaction, member))) {
        return;
    }

    const seconds = interaction.options.getInteger('seconds', true);
    if (!queue || !expectedTrack) {
        await replyEphemeral(interaction, `❌ ${t(locale, 'error.noTrack')}`);
        return;
    }

    if (!Number.isFinite(expectedTrack.duration) || expectedTrack.duration <= 0) {
        await replyEphemeral(interaction, `❌ ${t(locale, 'seek.unavailable')}`);
        return;
    }

    if (!(await ensureCanControlPlayback(interaction, member, queue.voiceChannel.id))) {
        return;
    }

    // Deux lectures du même titre peuvent partager son identifiant.
    const stillCurrent = () => queueManager.getCommandEpoch(guildId) === epoch &&
        queueManager.getQueue(guildId) === queue && queue.currentTrack === expectedTrack &&
        queue.voiceChannel.id === voiceChannelId && !queueManager.isMoving(queue) &&
        (isBotOwner(member.user.id) || member.voice.channelId === voiceChannelId);
    if (!stillCurrent()) {
        await replyEphemeral(interaction, `❌ ${t(locale, 'seek.failed')}`);
        return;
    }

    await interaction.deferReply({ flags: 64 });

    const target = stillCurrent() ? await queueManager.seekBy(guildId, seconds, expectedTrack) : null;
    if (target === null || !stillCurrent()) {
        await interaction.editReply({
            content: `❌ ${t(locale, 'seek.failed')}`,
            allowedMentions: { parse: [] },
        });
        scheduleDeleteReply(interaction);
        return;
    }

    const delta = `${seconds >= 0 ? '+' : ''}${seconds}s`;
    await interaction.editReply({
        content: `✅ ${t(locale, 'seek.success', { delta, position: `${Math.max(0, target)}s` })}`,
        allowedMentions: { parse: [] },
    });
    scheduleDeleteReply(interaction);
}
