import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonInteraction,
    ButtonStyle,
    ChatInputCommandInteraction,
    EmbedBuilder,
    GuildMember,
    Message,
    MessageFlags,
    ModalBuilder,
    type ModalMessageModalSubmitInteraction,
    ModalSubmitInteraction,
    StringSelectMenuBuilder,
    StringSelectMenuInteraction,
    StringSelectMenuOptionBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';
import { queueManager } from './QueueManager.js';
import { config } from '../config.js';
import { resolveLocale, t } from '../utils/i18n.js';
import type { GuildQueue } from '../types/index.js';
import { safeContent } from '../utils/text.js';
import { ensureCanUseBot, ensureCanControlPlayback } from '../utils/commandHelpers.js';

// Deux ajouts du même titre peuvent avoir le même identifiant de catalogue.
function snapshot(queue: GuildQueue) {
    return {
        queue,
        voiceId: queue.voiceChannel.id,
        currentTrack: queue.currentTrack,
        trackList: queue.tracks,
        tracks: queue.tracks.slice(),
    };
}

function matchesQueue(displayed: ReturnType<typeof snapshot>, queue: GuildQueue): boolean {
    return displayed.queue === queue &&
        displayed.voiceId === queue.voiceChannel.id &&
        displayed.currentTrack === queue.currentTrack &&
        displayed.trackList === queue.tracks &&
        displayed.tracks.length === queue.tracks.length &&
        displayed.tracks.every((track, i) => track === queue.tracks[i]);
}

type ViewInteraction = ButtonInteraction | StringSelectMenuInteraction | ModalMessageModalSubmitInteraction;

interface QueueViewState {
    messageId: string;
    guildId: string;
    userId: string;
    locale: 'en' | 'fr';
    page: number;
    selectedIndex: number | null;
    displayed: ReturnType<typeof snapshot>;
    revision: number;
    updating?: boolean;
    moveModalId?: string;
    timeout?: NodeJS.Timeout;
    deleteReply?: () => Promise<void>;
}

interface EphemeralReply {
    message: Message | null;
    deleteReply: (() => Promise<void>) | null;
}

type QueueInteraction =
    | ChatInputCommandInteraction
    | ButtonInteraction
    | ModalSubmitInteraction
    | StringSelectMenuInteraction;

type QueueComponentRow =
    | ActionRowBuilder<ButtonBuilder>
    | ActionRowBuilder<StringSelectMenuBuilder>;

interface QueueReplyPayload {
    content?: string;
    embeds?: EmbedBuilder[];
    components?: QueueComponentRow[];
}

class QueueViewManager {
    private views: Map<string, QueueViewState> = new Map();
    private activeByUser: Map<string, string> = new Map();
    private pendingShows = new Map<string, symbol>();
    private readonly pageSize = 10;
    private readonly maxPages = 10;

    async show(
        interaction: ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction
    ): Promise<void> {
        const guildId = interaction.guildId;
        if (!guildId) {
            return;
        }

        const userId = interaction.user.id;
        const userKey = this.getUserKey(guildId, userId);
        const request = Symbol();
        this.pendingShows.set(userKey, request);
        try {
            if (!(await ensureCanUseBot(interaction, interaction.member as GuildMember))) return;
            const locale = await resolveLocale(guildId, interaction.locale);
            if (this.pendingShows.get(userKey) !== request) {
                await this.replyInfo(interaction, t(locale, 'queue.invalidAction'));
                return;
            }
            const existing = this.activeByUser.get(userKey);
            if (existing) this.closeView(existing);

            const queue = queueManager.getQueue(guildId);
            if (!queue) {
                await this.replyInfo(interaction, t(locale, 'queue.noQueue'));
                return;
            }
            const state: QueueViewState = {
                messageId: '', guildId, userId, locale,
                page: 1, selectedIndex: null, displayed: snapshot(queue), revision: 1,
            };
            const reply = await this.sendEphemeral(interaction, this.buildPayload(queue, state));
            if (!reply.message || this.pendingShows.get(userKey) !== request) {
                await reply.deleteReply?.();
                return;
            }
            state.messageId = reply.message.id;
            state.deleteReply = reply.deleteReply ?? undefined;
            this.views.set(state.messageId, state);
            this.activeByUser.set(userKey, state.messageId);
            this.scheduleDelete(state);
        } finally {
            if (this.pendingShows.get(userKey) === request) this.pendingShows.delete(userKey);
        }
    }

    async handleComponentInteraction(
        interaction: ButtonInteraction | StringSelectMenuInteraction
    ): Promise<void> {
        await this.handleView(interaction);
    }

    async handleModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
        if (!interaction.customId.startsWith('queue_move:')) return;
        if (!interaction.isFromMessage()) {
            const locale = await resolveLocale(interaction.guildId, interaction.locale);
            await this.replyInfo(interaction, t(locale, 'queue.invalidAction'));
            return;
        }
        await this.handleView(interaction);
    }

    private async handleView(interaction: ViewInteraction): Promise<void> {
        const member = interaction.member as GuildMember;
        if (!interaction.inCachedGuild() || !(await ensureCanUseBot(interaction, member))) return;

        const messageId = interaction.message.id;
        const locale = await resolveLocale(interaction.guildId, interaction.locale);
        const state = this.views.get(messageId);
        if (!state || state.userId !== interaction.user.id || state.guildId !== interaction.guildId) {
            await this.replyInfo(interaction, t(locale, 'queue.invalidAction'));
            return;
        }

        const [action] = interaction.customId.split(':');
        const page = /^queue_page_([1-9]\d*)$/.exec(action);
        const browse = interaction.isStringSelectMenu() || page !== null;
        let queue = queueManager.getQueue(state.guildId);
        if (!browse && queue && queue.voiceChannel.id === state.displayed.voiceId) {
            if (!(await ensureCanControlPlayback(interaction, member, queue.voiceChannel.id))) return;
            queue = queueManager.getQueue(state.guildId);
        }

        // Après le dernier contrôle asynchrone, valider la vue et la file
        // sans laisser d'autre interaction s'intercaler avant la mutation.
        if (this.views.get(messageId) !== state || state.updating) {
            await this.replyInfo(interaction, t(locale, 'queue.invalidAction'));
            return;
        }
        if (!queue) {
            this.closeView(messageId);
            await this.replyInfo(interaction, t(locale, 'queue.noQueue'));
            return;
        }

        state.locale = locale;
        const matchesControl = interaction.isModalSubmit()
            ? interaction.customId === state.moveModalId
            : interaction.customId === `${action}:${state.revision}`;
        if (!matchesControl || !matchesQueue(state.displayed, queue)) {
            await this.updateView(interaction, queue, state, true);
            return;
        }

        if (interaction.isStringSelectMenu()) {
            const value = interaction.values[0];
            const index = Number(value);
            const { startIndex, pageTracks } = this.getPageInfo(queue, state.page);
            if (action !== 'queue_select' || interaction.values.length !== 1 ||
                !Number.isInteger(index) || String(index) !== value ||
                index < startIndex || index >= startIndex + pageTracks.length) {
                await this.updateView(interaction, queue, state, true);
                return;
            }
            state.selectedIndex = index;
        } else if (page) {
            const target = Number(page[1]);
            if (target > this.getTotalPages(queue)) {
                await this.updateView(interaction, queue, state, true);
                return;
            }
            state.page = target;
            state.selectedIndex = null;
        } else if (action === 'queue_delete_page') {
            const { startIndex, pageTracks } = this.getPageInfo(queue, state.page);
            queueManager.removeTracksRange(state.guildId, startIndex, startIndex + pageTracks.length);
            state.selectedIndex = null;
        } else if (action === 'queue_delete_all') {
            queueManager.clearUpcoming(state.guildId);
            state.selectedIndex = null;
            state.page = 1;
        } else if (state.selectedIndex === null) {
            await this.replyInfo(interaction, t(locale, 'queue.noSelection'));
            return;
        } else if (interaction.isModalSubmit()) {
            const input = interaction.fields.getTextInputValue('queue_move_position').trim().toLowerCase();
            const target = this.parseMoveTarget(input, queue.tracks.length);
            if (target === null) {
                await this.replyInfo(interaction, t(locale, 'queue.invalidMove'));
                return;
            }
            queueManager.moveTrack(state.guildId, state.selectedIndex, target);
            state.selectedIndex = null;
            state.page = 1;
        } else if (action === 'queue_move') {
            state.moveModalId = `queue_move:${messageId}:${interaction.id}`;
            await this.showMoveModal(interaction, locale, state.moveModalId);
            return;
        } else if (action === 'queue_delete_selected') {
            queueManager.removeTrackAt(state.guildId, state.selectedIndex);
            state.selectedIndex = null;
        } else {
            await this.replyInfo(interaction, t(locale, 'queue.invalidAction'));
            return;
        }
        await this.updateView(interaction, queue, state);
    }

    private parseMoveTarget(input: string, length: number): number | null {
        if (length === 0) return null;
        if (['start', 'debut', 'first'].includes(input)) return 0;
        if (['end', 'fin', 'last'].includes(input)) return length - 1;

        const asNumber = Number.parseInt(input, 10);
        if (Number.isNaN(asNumber)) return null;

        const clamped = Math.max(1, Math.min(asNumber, length));
        return clamped - 1;
    }

    private async showMoveModal(interaction: ButtonInteraction, locale: 'en' | 'fr', modalId: string): Promise<void> {
        const modal = new ModalBuilder()
            .setCustomId(modalId)
            .setTitle(t(locale, 'queue.moveTitle'));

        const input = new TextInputBuilder()
            .setCustomId('queue_move_position')
            .setLabel(t(locale, 'queue.moveLabel'))
            .setStyle(TextInputStyle.Short)
            .setPlaceholder(t(locale, 'queue.movePlaceholder'))
            .setRequired(true);

        modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
        await interaction.showModal(modal);
    }

    private async updateView(
        interaction: ViewInteraction,
        queue: GuildQueue,
        state: QueueViewState,
        stale = false
    ): Promise<void> {
        if (stale) state.selectedIndex = null;
        state.page = Math.max(1, Math.min(state.page, this.getTotalPages(queue)));
        state.moveModalId = undefined;
        state.displayed = snapshot(queue);
        // Invalider les anciens boutons même si Discord refuse ensuite la mise à jour.
        state.revision++;
        state.updating = true;
        try {
            await interaction.update({
                ...this.buildPayload(queue, state),
                content: stale ? t(state.locale, 'queue.staleView') : null,
                allowedMentions: { parse: [] },
            });
            if (this.views.get(state.messageId) !== state) return;
            state.deleteReply = () => interaction.deleteReply().catch(() => {});
            this.scheduleDelete(state);
        } finally {
            state.updating = false;
        }
    }

    private buildPayload(queue: GuildQueue, state: QueueViewState): QueueReplyPayload {
        const embed = this.buildEmbed(queue, state);
        const components = this.buildComponents(queue, state);
        return { embeds: [embed], components };
    }

    private buildEmbed(queue: GuildQueue, state: QueueViewState): EmbedBuilder {
        const { pageTracks, totalPages, safePage, startIndex } = this.getPageInfo(queue, state.page);
        const embed = new EmbedBuilder()
            .setColor(0x1DB954)
            .setTitle(`📋 ${t(state.locale, 'queue.title', { page: safePage, pages: totalPages })}`)
            .setFooter({ text: `📋 ${t(state.locale, 'queue.footer', { count: queue.tracks.length })}` });

        if (queue.currentTrack) {
            const currentTime = queueManager.getCurrentTime(queue.guildId);
            const timeString = `${this.formatTime(currentTime)} / ${this.formatTime(queue.currentTrack.duration)}`;
            const statusIcon = queue.playback === 'paused' ? '⏸️' : '▶️';
            embed.addFields({
                name: statusIcon,
                value: `**${safeContent(this.truncateString(queue.currentTrack.title, 80))}** • \`${timeString}\` • 👤 <@${queue.currentTrack.requestedById}>`,
                inline: false,
            });
        }

        if (pageTracks.length > 0) {
            const list = pageTracks
                .map((track, index) => {
                    const position = startIndex + index + 1;
                    return `**${position}.** ${this.truncateString(track.title, 68)} • \`${this.formatTime(track.duration)}\` • 👤 <@${track.requestedById}>`;
                })
                .join('\n');
            embed.setDescription(this.fitEmbedDescription(`**${t(state.locale, 'queue.listTitle')}**\n${list}`));
        } else {
            embed.setDescription(t(state.locale, 'queue.empty'));
        }

        embed.addFields({
            name: t(state.locale, 'queue.controlsTitle'),
            value: t(state.locale, 'queue.controlsText'),
            inline: false,
        });

        return embed;
    }

    private buildComponents(queue: GuildQueue, state: QueueViewState): QueueComponentRow[] {
        const components: QueueComponentRow[] = [];
        const { pageTracks, totalPages, safePage, startIndex } = this.getPageInfo(queue, state.page);

        if (pageTracks.length > 0) {
            const menu = new StringSelectMenuBuilder()
                .setCustomId(`queue_select:${state.revision}`)
                .setPlaceholder(t(state.locale, 'queue.selectPlaceholder'))
                .addOptions(
                    pageTracks.map((track, index) => {
                        const absoluteIndex = startIndex + index;
                        const option = new StringSelectMenuOptionBuilder()
                            .setLabel(this.truncateString(`${absoluteIndex + 1}. ${track.title}`, 100))
                            .setDescription(this.truncateString(`⏱️ ${this.formatTime(track.duration)} • 👤 ${track.requestedBy}`, 100))
                            .setValue(String(absoluteIndex));
                        if (state.selectedIndex === absoluteIndex) {
                            option.setDefault(true);
                        }
                        return option;
                    })
                );

            components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu));
        }

        if (totalPages > 1) {
            const buttons: ButtonBuilder[] = [];
            for (let page = 1; page <= totalPages; page += 1) {
                const button = new ButtonBuilder()
                    .setCustomId(`queue_page_${page}:${state.revision}`)
                    .setLabel(`${page}`)
                    .setStyle(page === safePage ? ButtonStyle.Primary : ButtonStyle.Secondary);
                buttons.push(button);
            }

            for (let i = 0; i < buttons.length; i += 5) {
                components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(i, i + 5)));
            }
        }

        const deleteSelected = new ButtonBuilder()
            .setCustomId(`queue_delete_selected:${state.revision}`)
            .setEmoji('🗑️')
            .setLabel(t(state.locale, 'queue.btnDeleteSelected'))
            .setStyle(ButtonStyle.Danger)
            .setDisabled(state.selectedIndex === null);

        const deletePage = new ButtonBuilder()
            .setCustomId(`queue_delete_page:${state.revision}`)
            .setEmoji('🧹')
            .setLabel(t(state.locale, 'queue.btnDeletePage'))
            .setStyle(ButtonStyle.Danger)
            .setDisabled(pageTracks.length === 0);

        const deleteAll = new ButtonBuilder()
            .setCustomId(`queue_delete_all:${state.revision}`)
            .setEmoji('💥')
            .setLabel(t(state.locale, 'queue.btnDeleteAll'))
            .setStyle(ButtonStyle.Danger)
            .setDisabled(queue.tracks.length === 0);

        const move = new ButtonBuilder()
            .setCustomId(`queue_move:${state.revision}`)
            .setEmoji('↕️')
            .setLabel(t(state.locale, 'queue.btnMove'))
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(state.selectedIndex === null);

        components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(deleteSelected, deletePage, deleteAll, move));

        return components;
    }

    private getPageInfo(queue: GuildQueue, page: number) {
        const totalPages = this.getTotalPages(queue);
        const safePage = Math.max(1, Math.min(page, totalPages));
        const startIndex = (safePage - 1) * this.pageSize;
        const endIndex = startIndex + this.pageSize;
        const pageTracks = queue.tracks.slice(startIndex, endIndex);
        return { totalPages, safePage, startIndex, pageTracks };
    }

    private getTotalPages(queue: GuildQueue): number {
        const totalTracks = queue.tracks.length;
        const totalPages = Math.max(1, Math.ceil(totalTracks / this.pageSize));
        return Math.min(totalPages, this.maxPages);
    }

    private fitEmbedDescription(text: string): string {
        const maxLength = 4096;
        if (text.length <= maxLength) {
            return text;
        }

        return `${text.slice(0, maxLength - 3).trimEnd()}...`;
    }

    private scheduleDelete(state: QueueViewState): void {
        if (state.timeout) {
            clearTimeout(state.timeout);
        }
        const delayMs = Math.max(1, config.audio.ephemeralInteractiveDeleteDelay);
        state.timeout = setTimeout(() => this.closeView(state.messageId), delayMs);
    }

    private closeView(messageId: string): void {
        const state = this.views.get(messageId);
        if (!state) return;
        clearTimeout(state.timeout);
        this.views.delete(messageId);
        this.activeByUser.delete(this.getUserKey(state.guildId, state.userId));
        void state.deleteReply?.().catch(() => {});
    }

    private getUserKey(guildId: string, userId: string): string {
        return `${guildId}:${userId}`;
    }

    private async replyInfo(
        interaction: QueueInteraction,
        content: string
    ): Promise<void> {
        const reply = await this.sendEphemeral(interaction, { content });
        if (reply.deleteReply) {
            const delayMs = Math.max(1, config.audio.ephemeralInfoDeleteDelay);
            setTimeout(() => {
                reply.deleteReply?.().catch(() => {});
            }, delayMs);
        }
    }

    private async sendEphemeral(
        interaction: QueueInteraction,
        payload: QueueReplyPayload
    ): Promise<EphemeralReply> {
        if (interaction.deferred) {
            await interaction.editReply({
                ...payload,
                allowedMentions: { parse: [] },
            });
            const message = await interaction.fetchReply().catch(() => null);
            return {
                message,
                deleteReply: async () => {
                    try {
                        await interaction.deleteReply();
                    } catch {
                        // Ignore
                    }
                },
            };
        }

        if (interaction.replied) {
            const message = await interaction.followUp({
                ...payload,
                flags: MessageFlags.Ephemeral,
                fetchReply: true,
                allowedMentions: { parse: [] },
            });
            const msg = message as Message;
            return {
                message: msg,
                deleteReply: async () => {
                    try {
                        await interaction.webhook.deleteMessage(msg.id);
                    } catch {
                        // Ignore
                    }
                },
            };
        }

        await interaction.reply({
            ...payload,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
        });
        const message = await interaction.fetchReply().catch(() => null);
        return {
            message,
            deleteReply: async () => {
                try {
                    await interaction.deleteReply();
                } catch {
                    // Ignore
                }
            },
        };
    }

    private formatTime(seconds: number): string {
        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        const secs = Math.floor(seconds % 60);

        if (hours > 0) {
            return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
        }
        return `${minutes}:${secs.toString().padStart(2, '0')}`;
    }

    private truncateString(str: string, maxLength: number): string {
        const sanitized = safeContent(str);
        if (sanitized.length <= maxLength) return sanitized;
        return sanitized.substring(0, maxLength - 3) + '...';
    }
}

export const queueViewManager = new QueueViewManager();
