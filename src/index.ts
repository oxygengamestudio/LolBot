import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { runtimeReadiness } from './runtimeReadiness.js';
import type { Logger } from './utils/Logger.js';
import type { NetworkDiagnostics } from './utils/networkDiagnostics.js';

let runtimeLogger: Logger | null = null;
let runtimeNetworkDiagnostics: NetworkDiagnostics | null = null;

type PackageMetadata = {
    name?: string;
    version?: string;
};

function formatTimestamp(): string {
    return new Date().toISOString().replace('T', ' ').substring(0, 23);
}

function readPackageMetadata(): PackageMetadata {
    try {
        return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as PackageMetadata;
    } catch {
        return {};
    }
}

function formatBuildSuffix(): string {
    const buildSha = process.env.BOT_BUILD_SHA?.trim();
    if (!buildSha || buildSha === 'local') {
        return '';
    }

    return ` (build ${buildSha})`;
}

function registerConsoleControlCommands(): void {
    const clearCommand = 'lolbot:clear-console';
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });

    input.on('line', (line) => {
        if (line.trim() === clearCommand) {
            process.stdout.write('\x1b[H\x1b[2J\x1b[3J');
            return;
        }
        if (runtimeLogger?.handleControlCommand(line.trim())) return;
        if (runtimeNetworkDiagnostics?.handleControlCommand(line.trim())) return;
        runtimeReadiness.handleControlCommand(line.trim());
    });
}

const packageMetadata = readPackageMetadata();
const botName = packageMetadata.name === 'lolbot' ? 'LolBot' : packageMetadata.name ?? 'LolBot';
const botVersion = packageMetadata.version ?? 'unknown';

registerConsoleControlCommands();

console.log(`${formatTimestamp()} INFO  [Bootstrap] ${botName} v${botVersion}${formatBuildSuffix()}`);

try {
    await import('./bot.js');
    // The bot loads dotenv first, preserving the configured initial log level.
    runtimeLogger = (await import('./utils/Logger.js')).logger;
    runtimeNetworkDiagnostics = (await import('./utils/networkDiagnostics.js')).networkDiagnostics;
} catch (error) {
    runtimeLogger = (await import('./utils/Logger.js')).logger;
    runtimeLogger.error('Bootstrap', 'Bot startup failed', error);
    process.exitCode = 1;
}
