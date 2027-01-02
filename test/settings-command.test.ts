import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';

const directory = await fs.mkdtemp(join(tmpdir(), 'lolbot-settings-command-'));
process.env.DATA_DIR = directory;
process.env.GUILDS_DIR = join(directory, 'guild');
const open = mock.method(fs, 'open');
const readFile = fs.readFile;
const utf8: { readFile(path: string, encoding: 'utf-8'): Promise<string> } = fs;
const read = mock.method(utf8, 'readFile');
syncBuiltinESMExports();
const { execute } = await import('../src/commands/settings.js');
const { guildSettingsManager: settings } = await import('../src/services/GuildSettingsManager.js');
const { t } = await import('../src/utils/i18n.js');

after(async () => {
    mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(directory, { recursive: true, force: true });
});

type Reply = { flags?: number; content?: string; embeds?: unknown[]; components?: unknown[]; allowedMentions?: unknown };

function request(guildId: string, admin = true) {
    const calls: string[] = [];
    const messages: Reply[] = [];
    const interaction = {
        guildId, inGuild: () => true, locale: 'fr', deferred: false, replied: false,
        member: { user: { id: '300000000000000001' }, permissions: { has: () => admin } },
        async deferReply(payload: Reply) {
            assert.equal(payload.flags, MessageFlags.Ephemeral);
            this.deferred = true;
            calls.push('defer');
        },
        async editReply(payload: Reply) {
            assert.ok(this.deferred);
            calls.push('edit');
            messages.push(payload);
        },
        async reply(payload: Reply) {
            assert.ok(!this.deferred);
            assert.equal(payload.flags, MessageFlags.Ephemeral);
            calls.push('reply');
            messages.push(payload);
        },
    };
    return { calls, messages, run: () => execute(interaction as unknown as ChatInputCommandInteraction) };
}

test('/settings acknowledges before a slow read and replies directly on a cache hit', async () => {
    const guild = '100000000000000001';
    await fs.mkdir(join(directory, 'guild', guild));
    await fs.writeFile(join(directory, 'guild', guild, 'settings.json'), '{"volume":57}');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const cold = request(guild);
    read.mock.mockImplementationOnce(async (path, encoding) => {
        started.resolve();
        await release.promise;
        return readFile(path, encoding);
    });
    const running = cold.run();
    await started.promise;
    assert.deepEqual(cold.calls, ['defer']);
    release.resolve();
    await running;
    assert.deepEqual(cold.calls, ['defer', 'edit']);
    assert.match(JSON.stringify(cold.messages[0].embeds), /57%/);
    const warm = request(guild);
    await warm.run();
    assert.deepEqual(warm.calls, ['reply']);
    assert.deepEqual(warm.messages[0], { ...cold.messages[0], flags: MessageFlags.Ephemeral });
});

test('/settings reports a failed first write once, then retries atomically on the next command', async () => {
    const guild = '100000000000000002';
    const dir = join(directory, 'guild', guild);
    const failed = request(guild);
    open.mock.mockImplementationOnce(async () => {
        failed.calls.push('open');
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    await failed.run();
    assert.deepEqual(failed.calls, ['defer', 'open', 'edit']);
    assert.deepEqual(failed.messages, [{ content: `❌ ${t('fr', 'error.settingsUnavailable')}`, allowedMentions: { parse: [] } }]);
    assert.equal(settings.hasCachedSettings(guild), false);
    assert.deepEqual(await fs.readdir(dir), []);

    const retry = request(guild);
    await retry.run();
    assert.deepEqual(retry.calls, ['defer', 'edit']);
    assert.ok(retry.messages[0].components?.length);
    assert.deepEqual(await fs.readdir(dir), ['settings.json']);
    assert.equal(JSON.parse(await fs.readFile(join(dir, 'settings.json'), 'utf8')).guildId, guild);
});

test('/settings keeps the panel closed for denied users and corrupt settings', async () => {
    const guild = '100000000000000003';
    const dir = join(directory, 'guild', guild);
    const file = join(dir, 'settings.json');
    await fs.mkdir(dir);
    await fs.writeFile(file, '{broken');
    for (const admin of [false, true]) {
        const command = request(guild, admin);
        await command.run();
        assert.deepEqual(command.calls, ['defer', 'edit']);
        const key = admin ? 'error.settingsUnavailable' : 'error.manageSettings';
        assert.deepEqual(command.messages, [{ content: `❌ ${t('fr', key)}`, allowedMentions: { parse: [] } }]);
    }
    await assert.rejects(settings.updateSettings(guild, { volume: 32 }));
    assert.equal(settings.hasCachedSettings(guild), false);
    assert.equal(await fs.readFile(file, 'utf8'), '{broken');
});
