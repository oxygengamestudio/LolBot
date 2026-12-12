import { spawnSync } from 'node:child_process';
const npmCli = process.argv[2] || process.env.npm_execpath;

if (!npmCli) {
    console.error('npm_execpath is unavailable; run through npm or pass the npm CLI path explicitly.');
    process.exit(1);
}

const audit = spawnSync(process.execPath, [npmCli, 'audit', '--json', '--audit-level=high'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
});

if (audit.stdout) process.stdout.write(audit.stdout);
if (audit.stderr) process.stderr.write(audit.stderr);
if (audit.error) console.error('Unable to complete npm audit:', audit.error.message);

// npm enforces the requested severity threshold. No advisory is exempted, and
// failure to execute the audit must fail the gate as well.
process.exit(audit.status === 0 ? 0 : 1);
