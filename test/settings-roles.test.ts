import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Client, ComponentType, Guild, Routes } from 'discord.js';
import { guildSettingsManager } from '../src/services/GuildSettingsManager.js';
import type { GuildSettings } from '../src/types/index.js';
import { buildRolesPrompt, getPagedRoles } from '../src/utils/settings-ui.js';

const roleId = (index: number) => String(800000000000000000n + BigInt(index));
const messageId = '900000000000000000';

async function roleFixture(t: TestContext, count: number) {
    const client = new Client({ intents: [] });
    t.after(() => client.destroy());
    const guild = Reflect.construct(Guild, [client, { id: roleId(0), unavailable: true }]) as Guild;
    const data = Array.from({ length: count }, (_, index) => ({
        id: roleId(index),
        name: index === 0 ? '@everyone' : `Role ${index}`,
        position: index < 2 ? index : index < 29 ? 5 : index - 21,
        color: 0,
        permissions: '0',
        managed: index === 24,
        hoist: false,
        mentionable: false,
    }));
    const shuffled = data.map((_, index) => data[(index * 13 + 1) % count]!);
    t.mock.method(client.rest, 'get', async (route: string) => {
        if (route === Routes.guildRoles(guild.id)) return shuffled;
        const role = data.find((entry) => route === Routes.guildRole(guild.id, entry.id));
        assert.ok(role);
        return role;
    });
    await guild.roles.fetch();
    return { guild, roles: guild.roles.cache, data };
}

function roleControls(settings: GuildSettings, guild: Guild, page: number) {
    const prompt = buildRolesPrompt(settings, messageId, guild.roles.cache, page);
    const components = prompt.components.flatMap((row) => row.toJSON().components);
    const menu = components.find((component) =>
        component.type === ComponentType.StringSelect && component.custom_id.startsWith('settings_roles_list:')
    );
    assert.ok(menu?.type === ComponentType.StringSelect);
    const buttons = components.filter((component) => component.type === ComponentType.Button);
    return { options: menu.options, menu, buttons };
}

test('role pages preserve the SDK rank order across adjacent snowflakes and include managed roles and @everyone', async (t) => {
    const { guild, roles } = await roleFixture(t, 31);
    const insertionOrder = [...roles.values()];
    const ranked = [...insertionOrder].sort((a, b) => b.position - a.position);
    const higher = roles.get(roleId(24))!;
    const lower = roles.get(roleId(25))!;

    assert.equal(higher.rawPosition, lower.rawPosition);
    assert.equal(Number(higher.id), Number(lower.id));
    assert.equal(higher.comparePositionTo(lower), 1);
    assert.equal(lower.comparePositionTo(higher), -1);
    assert.equal(higher.comparePositionTo(higher), 0);
    assert.ok(higher.managed);

    t.mock.method(roles, 'reduce', () => assert.fail('Role pagination should not rescan the cache to read ranks'));
    assert.deepEqual(getPagedRoles(roles, -1), {
        pageRoles: ranked.slice(0, 25), page: 0, pageCount: 2, total: 31,
    });
    assert.deepEqual(getPagedRoles(roles, 9), {
        pageRoles: ranked.slice(25), page: 1, pageCount: 2, total: 31,
    });
    assert.equal(ranked[24], higher);
    assert.equal(ranked[25], lower);
    assert.equal(ranked.at(-1), guild.roles.everyone);
    assert.deepEqual([...roles.values()], insertionOrder);

    const settings = guildSettingsManager.getDefaults(guild.id);
    for (const rolePermissionMode of ['whitelist', 'blacklist'] as const) {
        const allowedRoles = [higher.id, guild.roles.everyone.id];
        const blockedRoles = [roleId(30), lower.id];
        const selected = rolePermissionMode === 'whitelist' ? allowedRoles : blockedRoles;
        for (const page of [0, 1]) {
            const { options, menu, buttons } = roleControls({
                ...settings, rolePermissionMode, allowedRoles, blockedRoles,
            }, guild, page);
            const expected = ranked.slice(page * 25, (page + 1) * 25);
            assert.deepEqual(options.map((option) => option.value), expected.map((role) => role.id));
            assert.deepEqual(options.filter((option) => option.default).map((option) => option.value), [selected[page]]);
            assert.equal(menu.custom_id, `settings_roles_list:${messageId}:${page}`);
            assert.equal(menu.max_values, page === 0 ? 25 : 6);
            assert.deepEqual(buttons.slice(-2).map((button) => button.disabled), [page === 0, page === 1]);
        }
    }
});

test('moving an SDK role between pages moves its selection on the next render', async (t) => {
    const { guild, roles, data } = await roleFixture(t, 31);
    const moved = roles.get(roleId(25))!;
    const settings = {
        ...guildSettingsManager.getDefaults(guild.id),
        rolePermissionMode: 'whitelist' as const,
        allowedRoles: [moved.id],
    };

    assert.equal(getPagedRoles(roles, 1).pageRoles[0], moved);
    assert.equal(roleControls(settings, guild, 1).options[0]?.default, true);

    data[25]!.position = 20;
    assert.equal(await guild.roles.fetch(moved.id, { force: true }), moved);
    assert.equal(getPagedRoles(roles, 0).pageRoles[0], moved);
    const [option] = roleControls(settings, guild, 0).options;
    assert.equal(option?.value, moved.id);
    assert.equal(option.label, moved.name);
    assert.equal(option.default, true);
    assert.ok(roleControls(settings, guild, 1).options.every((option) => !option.default));
});

test('role pagination handles empty, single-role, and short pages', async (t) => {
    const empty = await roleFixture(t, 0);
    assert.deepEqual(getPagedRoles(empty.roles, 3), { pageRoles: [], page: 0, pageCount: 1, total: 0 });

    const single = await roleFixture(t, 1);
    assert.deepEqual(getPagedRoles(single.roles, 3), {
        pageRoles: [single.guild.roles.everyone], page: 0, pageCount: 1, total: 1,
    });

    const small = await roleFixture(t, 3);
    assert.deepEqual(getPagedRoles(small.roles, -3, 2).pageRoles.map((role) => role.id), [roleId(2), roleId(1)]);
    assert.deepEqual(getPagedRoles(small.roles, 3, 2), {
        pageRoles: [small.guild.roles.everyone], page: 1, pageCount: 2, total: 3,
    });
});
