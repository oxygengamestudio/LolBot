// Only the temporary manifests used for npm ci may omit a release-only bump.
// Preserve every other field, including overrides and transitive lock entries.
function normalizeVersion(pkg, lock) {
    const hooks = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare', 'dependencies'];
    const root = lock.packages?.[''];
    if (!pkg.version || pkg.version !== lock.version || pkg.version !== root?.version) return;
    if (pkg.workspaces || root.hasInstallScript || hooks.some(name => pkg.scripts?.[name])) return;

    pkg.version = lock.version = root.version = '0.0.0';
}

module.exports = { normalizeVersion };

if (require.main === module) {
    const fs = require('node:fs');
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
    normalizeVersion(pkg, lock);
    fs.writeFileSync('package.json', JSON.stringify(pkg));
    fs.writeFileSync('package-lock.json', JSON.stringify(lock));
}
