import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Client, Events, REST, Routes, type Guild } from 'discord.js';

test('global publication gates recovery and presence, a pending guild cleanup does not', async t => {
    // Load the real ready listener with isolated storage, no login or media processes.
    process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'startup-'));
    process.env.DISCORD_COMMAND_SCOPE = 'global';
    process.env.DISCORD_GUILD_ID = '100000000000000001';
    t.mock.timers.enable({ apis: ['setInterval'] });
    t.mock.method(childProcess, 'spawn', () => {
        const child = new EventEmitter();
        queueMicrotask(() => child.emit('close', 0));
        return child;
    });
    syncBuiltinESMExports();
    t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
    });

    const calls: string[] = [];
    const publishing = Promise.withResolvers<void>();
    const published = Promise.withResolvers<void>();
    const stale = Promise.withResolvers<unknown[]>();
    const recovered = Promise.withResolvers<void>();
    const login = t.mock.method(Client.prototype, 'login', async () => 'offline-test');
    t.mock.method(REST.prototype, 'put', async (route: string, { body }: { body: unknown[] }) => {
        calls.push(`${body.length ? 'publish' : 'clear'} ${route}`);
        if (body.length) {
            publishing.resolve();
            await published.promise;
        }
    });
    t.mock.method(REST.prototype, 'get', async (route: string) => {
        calls.push(`get ${route}`);
        return stale.promise;
    });
    const { queueRecoveryManager } = await import('../src/services/QueueRecoveryManager.js');
    const start = t.mock.method(queueRecoveryManager, 'start', async () => {
        calls.push('recover');
        await recovered.promise;
    });
    await import('../src/bot.js');
    const client = login.mock.calls[0].this as Client<true>;
    const id = process.env.DISCORD_GUILD_ID;
    client.guilds.cache.set(id, { id } as Guild);
    Object.assign(client, { user: { tag: 'test', setActivity: () => calls.push('presence') } });
    const globalRoute = Routes.applicationCommands(process.env.DISCORD_CLIENT_ID!);
    const guildRoute = Routes.applicationGuildCommands(process.env.DISCORD_CLIENT_ID!, id);

    client.emit(Events.ClientReady, client);
    client.emit(Events.ClientReady, client);
    await publishing.promise;
    assert.deepEqual(calls, [`publish ${globalRoute}`]);
    published.resolve();
    await setImmediate();
    assert.deepEqual(calls, [`publish ${globalRoute}`, `get ${guildRoute}`, 'recover']);
    const cleanup = start.mock.calls[0].arguments[1];
    assert.ok(cleanup);
    let finished = false;
    void cleanup.then(() => { finished = true; });
    recovered.resolve();
    await setImmediate();
    assert.equal(calls.at(-1), 'presence');
    assert.equal(finished, false);
    stale.resolve([{ name: 'play' }]);
    await setImmediate();
    assert.equal(finished, true);
    assert.deepEqual(calls, [`publish ${globalRoute}`, `get ${guildRoute}`, 'recover', 'presence', `clear ${guildRoute}`]);
});
