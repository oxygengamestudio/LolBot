const { Duplex } = require('node:stream');
const tar = require('tar-engine');

// L'installateur Opus 0.10 écrit dans un flux Node. tar 8 lit un itérable
// asynchrone et renvoie une promesse. Le flux transmet ses erreurs au client.
exports.extract = ({ cwd, strip, onentry }) =>
    Duplex.from(async input => {
        await tar.extract({ input, cwd, strip, onEntry: onentry });
    });
