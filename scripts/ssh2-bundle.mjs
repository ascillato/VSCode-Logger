import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const hybridModule = fileURLToPath(new URL('./ssh2-mlkem.mjs', import.meta.url));

// Keep the extension's ssh2 API and apply the changes only to the bundle.
// Require each expected source fragment once so dependency updates fail loudly.
export const ssh2Bundle = {
  name: 'ssh2-security',
  setup(build) {
    build.onLoad({ filter: /[\\/]ssh2[\\/]lib[\\/](client|protocol[\\/](constants|kex))\.js$/ }, async ({ path }) => {
      const source = await readFile(path, 'utf8');
      const filename = path.split(/[\\/]/).at(-1);
      const changes = {
        'constants.js': [
          ['const SUPPORTED_KEX = DEFAULT_KEX.concat([', `if (curve25519Supported)
  DEFAULT_KEX.unshift('mlkem768x25519-sha256');
const SUPPORTED_KEX = DEFAULT_KEX.concat([`],
        ],
        'kex.js': [
          ["const {\n  COMPAT,", `const { createHybridExchange } = require(${JSON.stringify(hybridModule)});

const {
  COMPAT,`],
          ['  class Curve25519Exchange extends KeyExchange {', `  const HybridExchange = createHybridExchange(KeyExchange);

  class Curve25519Exchange extends KeyExchange {`],
          ["        case 'curve25519-sha256':", `        case 'mlkem768x25519-sha256':
          if (!curve25519Supported)
            break;
          return new HybridExchange(...args);

        case 'curve25519-sha256':`],
        ],
        'client.js': [
          ["          this.emit('ready');", `          if (curAuth?.type === 'publickey')
            this.emit('publicKeyAuthentication', curAuth.keyAlgos?.[0]?.[0] ?? curAuth.key.type);
          this.emit('ready');`],
        ],
      };
      let contents = source;
      for (const [before, after] of changes[filename]) {
        const first = contents.indexOf(before);
        if (first < 0 || first !== contents.lastIndexOf(before)) {
          throw new Error(`Cannot apply the SSH security changes to ${filename}`);
        }
        contents = contents.replace(before, () => after);
      }
      return { contents, loader: 'js' };
    });
  },
};
