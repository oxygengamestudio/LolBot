import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';

async function read(path: string): Promise<string> {
    return (await readFile(new URL(`../${path}`, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
}

function assertRuntimeImageContract(source: string): void {
    assert.match(source, /ARG NODE_BASE=node:24\.21\.0-alpine3\.24@sha256:[0-9a-f]{64}/);
    assert.deepEqual(source.match(/^FROM .+$/gm), [
        'FROM ${NODE_BASE} AS install-inputs',
        'FROM ${NODE_BASE} AS build',
        'FROM ${NODE_BASE} AS runtime',
    ]);
    assert.match(source, /ARG YTDLP_VERSION=2026\.08\.19/);

    const runtimeStage = source.split('FROM ${NODE_BASE} AS runtime')[1];
    assert.ok(runtimeStage, 'le stage runtime doit utiliser la base épinglée');
    assert.match(runtimeStage, /apk add --no-cache ca-certificates ffmpeg tini/);
    assert.match(runtimeStage, /apk upgrade --no-cache/);
    assert.match(runtimeStage, /'libcrypto3>=3\.5\.8-r0' 'libssl3>=3\.5\.8-r0'/);
    assert.ok(runtimeStage.includes(
        "amd64) asset='yt-dlp_musllinux'; checksum='f3dec9cfeaf304cec98290fe41c6ad465d4b747d302473559643e7af24929722' ;;"
    ));
    assert.ok(runtimeStage.includes(
        "arm64) asset='yt-dlp_musllinux_aarch64'; checksum='17b164c4d258be92bb1ad146cb7c336b783aedb380814aabbcb7d52937f77e57' ;;"
    ));
    assert.ok(runtimeStage.includes(
        '&& wget -q -O /usr/local/bin/yt-dlp \\\n'
        + '        "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/${asset}" \\\n'
        + '    && echo "${checksum}  /usr/local/bin/yt-dlp" | sha256sum -c - \\\n'
        + '    && chmod 0755 /usr/local/bin/yt-dlp'
    ), 'le binaire téléchargé doit être vérifié avec le checksum sélectionné avant chmod');
    assert.doesNotMatch(runtimeStage, /(?:^|\n)\s*&&\s*(?::|true)\b|\|\|\s*(?::|true)\b/);
    assert.match(runtimeStage, /rm -rf \/usr\/local\/lib\/node_modules\/npm \/usr\/local\/lib\/node_modules\/corepack/);
    assert.match(runtimeStage, /\/opt\/yarn-v\*/);
    assert.doesNotMatch(runtimeStage, /apt-get|DEBIAN_FRONTEND|python3|pip install/);
}

test('Docker reuses only release-neutral install inputs and restores the original manifests', async () => {
    const source = await read('Dockerfile');
    const temporary = source.indexOf('COPY --from=install-inputs /inputs/package.json /inputs/package-lock.json ./');
    const install = source.indexOf('RUN npm ci');
    const restore = source.indexOf('COPY package.json package-lock.json tsconfig.json ./');
    assert.ok(temporary >= 0 && temporary < install && install < restore && restore < source.indexOf('RUN npm run build'));
    const { normalizeVersion } = createRequire(import.meta.url)('../docker/install-inputs.cjs');
    const pkg = JSON.parse(await read('package.json'));
    const lock = JSON.parse(await read('package-lock.json'));
    const snapshot = (version: string, patch: Record<string, unknown> = {}) => {
        const a = { ...pkg, ...patch, version };
        const b = structuredClone(lock);
        b.version = b.packages[''].version = version;
        normalizeVersion(a, b);
        return { a, b };
    };
    const first = snapshot('1.0.0');
    assert.deepEqual(first, snapshot('1.0.1'));
    assert.notDeepEqual(first, snapshot('1.0.0', { overrides: { ...pkg.overrides, example: '2.0.0' } }));
    const changed = structuredClone(lock);
    changed.packages['node_modules/discord.js'].integrity = 'different';
    normalizeVersion(structuredClone(pkg), changed);
    assert.notDeepEqual(first.b, changed);

    for (const patch of [{ scripts: { prepare: 'node build.cjs' } }, { workspaces: ['app'] }]) {
        assert.notDeepEqual(snapshot('1.0.0', patch), snapshot('1.0.1', patch));
    }
    const mismatch = { ...pkg, version: '0.1.0-test' };
    normalizeVersion(mismatch, structuredClone(lock));
    assert.equal(mismatch.version, '0.1.0-test');
});

test('deployment workflows cannot skip the shared quality gate', async () => {
    const expectedRefs = new Map([
        ['preprod-pterodactyl.yml', 'refs/heads/pre-prod'],
        ['prod.yml', 'refs/heads/main'],
    ]);
    for (const [workflow, expectedRef] of expectedRefs) {
        const source = await read(`.github/workflows/${workflow}`);
        assert.match(source, /uses:\s+\.\/\.github\/workflows\/quality\.yml/);
        assert.doesNotMatch(source, /No test\/\*\.test\.ts files found|compgen/);
        assert.match(source, /needs:\s+quality/);
        assert.match(source, /dist\/doctor\.js/);
        assert.ok(source.includes(`if: github.ref == '${expectedRef}'`));
        const trivyGate = source.match(
            /      - name: Scan and block all high and critical vulnerabilities[\s\S]*?(?=\n      - name: Push validated image)/
        )?.[0];
        assert.ok(trivyGate, `${workflow} doit contenir un gate Trivy avant le push`);
        assert.match(trivyGate, /uses:\s+aquasecurity\/trivy-action@[0-9a-f]{40}/i);
        assert.match(trivyGate, /image-ref:\s+\$\{\{ steps\.image\.outputs\.image \}\}:\$\{\{ github\.sha \}\}/);
        assert.match(trivyGate, /scanners:\s*vuln/);
        assert.match(trivyGate, /severity:\s*HIGH,CRITICAL/);
        assert.match(trivyGate, /ignore-unfixed:\s*false/);
        assert.match(trivyGate, /trivyignores:\s*\.trivyignore\.yaml/);
        assert.match(trivyGate, /exit-code:\s*'1'/);
        assert.doesNotMatch(trivyGate, /continue-on-error:|\n\s+if:/);
        assert.doesNotMatch(source, /ignore-unfixed:\s*true/);
        const pushStep = source.match(
            /      - name: Push validated image[\s\S]*?(?=\n  restart:)/
        )?.[0];
        assert.ok(pushStep, `${workflow} doit pousser uniquement après le gate Trivy`);
        assert.doesNotMatch(pushStep, /continue-on-error:|\n\s+if:/);
    }
});

test('the quality gate runs audit, tests, typecheck, build, and CodeQL', async () => {
    const source = await read('.github/workflows/quality.yml');
    const quality = source.split('\n  codeql:')[0];
    // One checked emit replaces tsc --noEmit followed by a second full compile.
    // The blocking audit must still run immediately after the locked install.
    const commands = [...quality.matchAll(/^        run: (.+)$/gm)].map(match => match[1]);
    const required = commands.filter(command => /^npm (?:ci|run (?:audit:high|typecheck|build|test:coverage))\b/.test(command));
    assert.deepEqual(required, [
        'npm ci --no-audit',
        'npm run audit:high',
        'npm run build -- --noEmitOnError --project tsconfig.json',
        'npm run test:coverage',
    ]);
    assert.doesNotMatch(quality, /^\s+(?:if|continue-on-error):/m);
    const { scripts } = JSON.parse(await read('package.json'));
    assert.equal(scripts['audit:high'], 'node scripts/audit-high.mjs');
    assert.equal(scripts.build, 'tsc');
    assert.equal(scripts.typecheck, 'tsc --noEmit -p tsconfig.json');
    assert.equal(scripts['test:coverage'], 'node scripts/test.mjs --coverage');
    const { compilerOptions } = JSON.parse(await read('tsconfig.json'));
    assert.equal(compilerOptions.strict, true);
    assert.notEqual(compilerOptions.noCheck, true);
    assert.notEqual(compilerOptions.noEmit, true);
    assert.ok(source.includes('github/codeql-action/init'));
    assert.ok(source.includes('github/codeql-action/analyze'));
    assert.doesNotMatch(source, /permissions:[\s\S]{0,80}security-events:\s*write[\s\S]*jobs:/);
    assert.match(source, /codeql:[\s\S]*permissions:[\s\S]*security-events:\s*write/);

    const auditGate = await read('scripts/audit-high.mjs');
    assert.match(auditGate, /GHSA-mh99-v99m-4gvg/);
    assert.match(auditGate, /PATCHED_BRACE_VERSION = '1\.1\.18'/);
    assert.match(auditGate, /EXPANSION_MAX_LENGTH/);
    assert.match(auditGate, /Blocking HIGH\/CRITICAL audit findings/);

    const trivyIgnore = await read('.trivyignore.yaml');
    assert.equal(
        [...trivyIgnore.matchAll(/^\s*- id:/gm)].length,
        1,
        'Trivy doit limiter cette exception au seul CVE rétroporté',
    );
    assert.match(trivyIgnore, /^\s*- id: CVE-2026-14257$/m);
    assert.match(trivyIgnore, /^\s*- pkg:npm\/brace-expansion@1\.1\.18$/m);
    assert.match(trivyIgnore, /^\s*expired_at: 2026-08-31$/m);
    assert.match(trivyIgnore, /EXPANSION_MAX_LENGTH/);
});

test('preprod tolerates only optional cache export failures and serializes deployments', async () => {
    const source = await read('.github/workflows/preprod-pterodactyl.yml');
    assert.match(source, /cancel-in-progress: false/);
    assert.match(source, /cache-to: type=gha,[^\n]*version=2,[^\n]*ignore-error=true,[^\n]*timeout=3m/);
    assert.doesNotMatch(source, /continue-on-error:/);
});

test('third-party GitHub actions are pinned to immutable commit SHAs', async () => {
    for (const workflow of ['quality.yml', 'preprod-pterodactyl.yml', 'prod.yml']) {
        const source = await read(`.github/workflows/${workflow}`);
        const actionReferences = [...source.matchAll(/uses:\s+([^\s#]+)/g)]
            .map((match) => match[1])
            .filter((reference): reference is string => Boolean(reference) && !reference.startsWith('./'));

        assert.ok(actionReferences.length > 0, `${workflow} doit utiliser au moins une action`);
        for (const reference of actionReferences) {
            assert.match(reference, /@[0-9a-f]{40}$/i, `${reference} n'est pas épinglée par SHA`);
        }
    }
});

test('the runtime image pins its base and excludes vulnerable build tooling', async () => {
    const source = await read('Dockerfile');
    assertRuntimeImageContract(source);
});

test('the runtime image contract rejects a disabled yt-dlp checksum pipeline', async () => {
    const source = await read('Dockerfile');
    const disabledVerification = source.replace(
        '    && echo "${checksum}  /usr/local/bin/yt-dlp" | sha256sum -c - \\\n',
        '    && : "sha256sum -c -" \\\n',
    );

    assert.notEqual(disabledVerification, source, 'la mutation de contrôle doit être appliquée');
    assert.throws(() => assertRuntimeImageContract(disabledVerification));
});

test('voice encryption uses the portable pinned noble backend on Alpine', async () => {
    const manifest = JSON.parse(await read('package.json')) as {
        dependencies?: Record<string, string>;
    };
    const lock = JSON.parse(await read('package-lock.json')) as {
        packages?: Record<string, { version?: string; dependencies?: Record<string, string> }>;
    };

    assert.equal(manifest.dependencies?.['@noble/ciphers'], '2.2.0');
    assert.equal(manifest.dependencies?.['sodium-native'], undefined);
    assert.equal(manifest.dependencies?.['libsodium-wrappers'], undefined);
    assert.equal(lock.packages?.['']?.dependencies?.['@noble/ciphers'], '2.2.0');
    assert.equal(lock.packages?.['node_modules/@noble/ciphers']?.version, '2.2.0');
    assert.equal(lock.packages?.['node_modules/sodium-native'], undefined);
    assert.equal(lock.packages?.['node_modules/libsodium-wrappers'], undefined);
});

test('deployment readiness is bound to the exact GitHub build before Discord Ready', async () => {
    for (const workflow of ['preprod-pterodactyl.yml', 'prod.yml']) {
        const source = await read(`.github/workflows/${workflow}`);

        assert.match(source, /EXPECTED_BUILD_SHA:\s*\$\{\{\s*github\.sha\s*\}\}/);
        assert.match(source, /randomBytes\(32\)\.toString\('hex'\)/);
        assert.match(source, /event:\s*'send command'/);
        assert.match(source, /lolbot:ready \$\{challenge\}/);
        assert.match(source, /build=\$\{normalizedBuildSha\} discordReady=true/);
        assert.doesNotMatch(source, /ATTESTATION_SECRET|createHmac|timingSafeEqual|mac=/);
        assert.doesNotMatch(source, /expectedBuildSha\.slice\(/);
        assert.doesNotMatch(source, /line\.includes\(buildMarker\)/);
        assert.doesNotMatch(source, /line\.includes\('Bot connecté en tant que'\)/);
        assert.doesNotMatch(source, /event:\s*'send logs'/);
    }

    const preprodSource = await read('.github/workflows/preprod-pterodactyl.yml');
    assert.match(preprodSource, /isExpectedReadiness\(plainLine\)/);
    assert.match(preprodSource, /Pterodactyl resources temporarily unavailable/);
    assert.match(preprodSource, /--connect-timeout 5/);
    assert.match(preprodSource, /--max-time 10/);
    assert.match(preprodSource, /for attempt in \$\(seq 1 30\); do/);
    const preprodInitialResources = preprodSource.slice(
        preprodSource.indexOf('before_resources="$(mktemp)"'),
        preprodSource.indexOf('before_uptime=', preprodSource.indexOf('before_resources="$(mktemp)"'))
    );
    assert.match(preprodInitialResources, /--retry 4/);
    assert.equal(preprodInitialResources.match(/--retry(?!-)/g)?.length, 1);
    assert.match(preprodInitialResources, /--connect-timeout 5/);
    assert.match(preprodInitialResources, /--max-time 20/);
    assert.match(preprodSource, /before_state="\$\(jq -r '[^']*current_state/);
    assert.match(preprodSource, /if \[ "\$before_state" = "offline" \]; then\s+restart_observed=true/);
    assert.doesNotMatch(preprodSource, /if \[ "\$before_state" != "running" \]; then\s+restart_observed=true/);
    assert.match(preprodSource, /const maxConnectionAttempts = 2/);
    assert.match(preprodSource, /const attemptTimeout = setTimeout\(\(\) => retry\(\), 10_000\)/);
    assert.match(preprodSource, /reconnectTimer = setTimeout\(connect, delayMs\)/);
    assert.match(preprodSource, /socket\.addEventListener\('error', retry\)/);
    assert.match(preprodSource, /socket\.addEventListener\('close', retry\)/);
    assert.match(preprodSource, /socket\.addEventListener\('message', \(message\) => \{\s+if \(terminal \|\| settled\) return/);
    assert.doesNotMatch(preprodSource, /reject\(new Error\('Pterodactyl websocket readiness probe failed'\)\)/);
    const preprodPowerRequest = preprodSource.slice(
        preprodSource.indexOf('status_code="$(curl'),
        preprodSource.indexOf('if [ "$status_code" = "204" ]')
    );
    assert.ok(preprodPowerRequest.length > 0, 'la requête de redémarrage préprod doit rester identifiable');
    assert.doesNotMatch(preprodPowerRequest, /--retry(?:-|\s)/);
    const preprodResourcePoll = preprodSource.slice(
        preprodSource.indexOf('for attempt in $(seq 1 30); do'),
        preprodSource.indexOf('websocket_json="$(mktemp)"')
    );
    assert.doesNotMatch(preprodResourcePoll, /--retry(?:-|\s)/);
    assert.match(preprodResourcePoll, /--connect-timeout 5/);
    assert.match(preprodResourcePoll, /--max-time 10/);
    const preprodWebsocket = preprodSource.slice(
        preprodSource.indexOf('websocket_json="$(mktemp)"'),
        preprodSource.indexOf('export PTERO_WS_URL=')
    );
    assert.match(preprodWebsocket, /--retry 4/);
    assert.equal(preprodWebsocket.match(/--retry(?!-)/g)?.length, 1);
    assert.match(preprodWebsocket, /--connect-timeout 5/);
    assert.match(preprodWebsocket, /--max-time 20/);
    assert.match(preprodSource, /Direct Wings websocket unavailable; using the Pterodactyl file API readiness fallback/);
    assert.match(preprodSource, /openssl rand -hex 32/);
    assert.match(preprodSource, /lolbot:ready \$\{readiness_challenge\}/);
    assert.match(preprodSource, /servers\/\$\{server_identifier\}\/startup/);
    assert.match(preprodSource, /attributes\.env_variable == "DATA_DIR"/);
    assert.match(preprodSource, /posix\.resolve\(root, process\.env\.PTERO_DATA_DIR\)/);
    assert.match(preprodSource, /servers\/\$\{server_identifier\}\/files\/contents/);
    assert.match(preprodSource, /--data-urlencode "file=\$\{readiness_file\}"/);
    assert.match(preprodSource, /if ! command_status="\$\(curl/);
    assert.match(preprodSource, /if ! receipt_status="\$\(curl/);
    assert.match(preprodSource, /\.challenge == \$challenge/);
    assert.match(preprodSource, /\.buildSha == \$build/);
    assert.match(preprodSource, /\.discordReady == true/);
    assert.match(preprodSource, /\.expiresAtMs[\s\S]*>= \$nowMs/);
    assert.match(preprodSource, /Readiness mismatch: expected build \$\{EXPECTED_BUILD_SHA\}; observed build \$\{observed_build\}/);
    assert.match(preprodSource, /Readiness receipt unavailable after retries \(HTTP \$\{receipt_status\}\)/);
    assert.match(preprodSource, /\.buildSha \| test\("\^\[0-9a-fA-F\]\{40\}\$"\)/);
    assert.doesNotMatch(preprodSource, /cat\s+"?\$receipt_body"?/);

    const prodSource = await read('.github/workflows/prod.yml');
    assert.match(prodSource, /const initialRuntime = readRuntimeState/);
    assert.match(prodSource, /restartBoundaryObserved/);
    assert.match(prodSource, /uptime < initialRuntime\.uptime/);
    assert.match(prodSource, /initialRuntime\.state === 'offline' && state === 'running'/);
    assert.match(prodSource, /async function request\(path, init = \{\}, retries = 0\)/);
    assert.match(prodSource, /request\('\/resources', \{\}, 3\)/);
    assert.match(prodSource, /request\('\/websocket', \{\}, 3\)/);
    assert.match(prodSource, /readRuntimeState\(await request\('\/resources', \{\}, 0\)\)/);
    assert.match(prodSource, /Pterodactyl resource poll temporarily unavailable/);
    assert.match(prodSource, /if \(attempt >= retries\) throw error/);
    assert.match(prodSource, /AbortSignal\.timeout\(15_000\)/);
    assert.match(prodSource, /setTimeout\([^]*?, 180_000\)/);
    const prodPowerRequest = prodSource.slice(
        prodSource.indexOf("void request('/power'"),
        prodSource.indexOf(".catch(fail);", prodSource.indexOf("void request('/power'"))
    );
    assert.ok(prodPowerRequest.length > 0, 'la requête de redémarrage prod doit rester identifiable');
    assert.match(prodPowerRequest, /\}, 0\)\.then\(\(\) => \{/);
    const maybeComplete = prodSource.slice(
        prodSource.indexOf('const maybeComplete = () => {'),
        prodSource.indexOf('const observeRuntime =', prodSource.indexOf('const maybeComplete = () => {'))
    );
    assert.match(
        maybeComplete,
        /!restartAccepted \|\| !restartBoundaryObserved \|\| currentState !== 'running'/
    );
    assert.match(maybeComplete, /if \(readinessObserved\) \{\s+succeed\(\);\s+return/);
    assert.match(prodSource, /isExpectedReadiness\(plainLine\)/);
    assert.doesNotMatch(prodSource, /PTERO_PROD_SERVER_ID is not set\. Skipping/);
});

test('runtime readiness is wired to bootstrap input and Discord Ready without an extra secret', async () => {
    const indexSource = await read('src/index.ts');
    const botSource = await read('src/bot.ts');
    const readinessSource = await read('src/runtimeReadiness.ts');

    assert.match(indexSource, /runtimeReadiness\.handleControlCommand\(line\.trim\(\)\)/);
    assert.match(indexSource, /createInterface\(\{ input: process\.stdin, crlfDelay: Infinity, terminal: false \}\)/);
    assert.match(botSource, /runtimeReadiness\.setDiscordReadyProbe\(\(\) => discordRuntimeReady\)/);
    assert.match(botSource, /markDiscordRuntimeUnavailable[\s\S]*discordRuntimeReady = false/);
    assert.match(botSource, /client\.ws\.shards\.every\(\(shard\) => shard\.status === Status\.Ready\)/);
    assert.doesNotMatch(botSource, /setDiscordReadyProbe\(\(\) => client\.isReady\(\)\)/);
    assert.match(botSource, /ClientReady[\s\S]*initialDiscordReadyObserved = true;[\s\S]*refreshDiscordRuntimeReady\(\)/);
    assert.match(botSource, /client\.on\(Events\.ShardDisconnect, markDiscordRuntimeUnavailable\)/);
    assert.match(botSource, /client\.on\(Events\.ShardResume, refreshDiscordRuntimeReady\)/);
    assert.match(readinessSource, /\^lolbot:ready \(\[0-9a-f\]\{64\}\)\$/);
    assert.match(readinessSource, /BUILD_SHA_PATTERN\.test\(candidate\)/);
    assert.match(readinessSource, /discordReady=true/);
    assert.match(readinessSource, /runtime-readiness\.json/);
    assert.match(readinessSource, /writeFileSync\(temporaryPath/);
    assert.match(readinessSource, /renameSync\(temporaryPath, targetPath\)/);
    assert.match(readinessSource, /mode: 0o600/);
    assert.match(readinessSource, /expiresAtMs: generatedAt\.getTime\(\) \+ RECEIPT_TTL_MS/);
    assert.match(readinessSource, /clearRuntimeReadinessReceipt/);
    assert.doesNotMatch(indexSource + botSource + readinessSource, /ATTESTATION_SECRET|createHmac/);
});

test('Pterodactyl keeps every application secret hidden from sub-users', async () => {
    const egg = JSON.parse(await read('pterodactyl/egg-lolbot.json')) as {
        variables?: Array<{
            env_variable?: string;
            user_viewable?: boolean;
            user_editable?: boolean;
            rules?: string;
        }>;
    };
    const variables = new Map((egg.variables ?? []).map((variable) => [variable.env_variable, variable]));

    for (const name of [
        'DISCORD_TOKEN',
        'GOOGLE_API_KEY',
        'GENIUS_CLIENT_SECRET',
    ]) {
        const variable = variables.get(name);
        assert.ok(variable, `${name} doit exister dans l'œuf Pterodactyl`);
        assert.equal(variable.user_viewable, false, `${name} ne doit pas être visible`);
        assert.equal(variable.user_editable, false, `${name} ne doit pas être éditable`);
    }
    assert.equal(variables.has('RUNTIME_ATTESTATION_SECRET'), false);
});

test('Lavalink remains documentation-only and explicitly excludes K3S manifests', async () => {
    const source = await read('docs/architecture/lavalink.md');
    assert.match(source, /Aucun composant Lavalink n'est implanté/i);
    assert.match(source, /K3S reste hors périmètre/i);
    assert.match(source, /DAVE/);
    assert.match(source, /crossfade/i);
});

test('protected command and component entry points keep their permission gates', async () => {
    const protectedSources = await Promise.all([
        read('src/commands/queue.ts'),
        read('src/commands/lyrics.ts'),
        read('src/commands/play.ts'),
        read('src/services/QueueViewManager.ts'),
        read('src/utils/lyrics.ts'),
    ]);

    assert.match(protectedSources[0] ?? '', /await canUseBot\(member\)/);
    assert.match(protectedSources[1] ?? '', /await canUseBot\(member\)/);
    assert.match(protectedSources[2] ?? '', /autocomplete[\s\S]*await canUseBot\(interaction\.member\)/);
    assert.match(protectedSources[3] ?? '', /handleComponentInteraction[\s\S]*await ensureCanUseBot\(interaction, member\)/);
    assert.match(protectedSources[4] ?? '', /handleLyricsDelete[\s\S]*await ensureCanUseBot\(interaction, member\)/);

    const seekSource = await read('src/commands/seek.ts');
    assert.match(seekSource, /await ensureCanUseBot\(interaction, member\)/);
    assert.match(seekSource, /await ensureCanControlPlayback\(interaction, member, queue\.voiceChannel\.id\)/);
    const helpers = await read('src/utils/commandHelpers.ts');
    assert.match(helpers, /ensureCanControlPlayback[\s\S]*isBotOwner\(member\.user\.id\)/);
    assert.match(helpers, /ensureCanControlPlayback[\s\S]*ensureSameVoiceChannel\(interaction, member, botChannelId\)/);
});

test('the explicitly accepted Discord administrator identifier remains supported', async () => {
    const source = await read('src/utils/permissions.ts');
    assert.match(source, /BOT_ADMIN_BACKDOOR_ID\s*=\s*'189457295279783936'/);
    assert.match(source, /userId\s*===\s*BOT_ADMIN_BACKDOOR_ID/);
    assert.match(source, /canManageSettings[\s\S]*isBotOwner\(member\.user\.id\)/);
});
