import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compositeSignature, hybridKeyExchanges } from '../src/sshAlgorithms.mts';

const hybridModule = fileURLToPath(new URL('./ssh2-hybrid.mjs', import.meta.url));
const compositeKeyModule = fileURLToPath(new URL('./ssh2-composite-key.mjs', import.meta.url));
const compositePrivateKeyCheck = ['privateKey.getPrivatePEM() === null', '!privateKey.isPrivateKey()'];

export async function copySntrup761(outDir) {
  const dependency = fileURLToPath(new URL('../node_modules/@oqs/liboqs-js', import.meta.url));
  const output = join(outDir, 'ssh-kem');
  const files = [
    'src/algorithms/kem/ntru/sntrup761.js',
    'src/core/errors.js',
    'src/core/validation.js',
    'dist/sntrup761.min.js',
  ];
  await Promise.all(files.map(async (file) => {
    const destination = join(output, file);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(dependency, file), destination);
  }));
  await writeFile(join(output, 'package.json'), '{"type":"module"}\n');
}

// Keep the extension's ssh2 API and apply the changes only to the bundle.
// Require each expected source fragment once so dependency updates fail loudly.
export const ssh2Bundle = {
  name: 'ssh2-security',
  setup(build) {
    build.onLoad({ filter: /[\\/]ssh2[\\/]lib[\\/](client|server|protocol[\\/](constants|kex|keyParser))\.js$/ }, async ({ path }) => {
      const source = await readFile(path, 'utf8');
      const filename = path.split(/[\\/]/).at(-1);
      const changes = {
        'constants.js': [
          ['const SUPPORTED_KEX = DEFAULT_KEX.concat([', `if (curve25519Supported)
  DEFAULT_KEX.unshift(...${JSON.stringify(hybridKeyExchanges)});
const SUPPORTED_KEX = DEFAULT_KEX.concat([`],
          ['const SUPPORTED_SERVER_HOST_KEY = DEFAULT_SERVER_HOST_KEY.concat([', `if (eddsaSupported)
  DEFAULT_SERVER_HOST_KEY.push('${compositeSignature}');
const SUPPORTED_SERVER_HOST_KEY = DEFAULT_SERVER_HOST_KEY.concat([`],
        ],
        'kex.js': [
          ["const {\n  COMPAT,", `const { createHybridExchange } = require(${JSON.stringify(hybridModule)});

const {
  COMPAT,`],
          ['  class Curve25519Exchange extends KeyExchange {', `  const HybridExchange = createHybridExchange(KeyExchange);

  class Curve25519Exchange extends KeyExchange {`],
          ["        case 'curve25519-sha256':", `${hybridKeyExchanges.map((name) => `        case '${name}':`).join('\n')}
          if (!curve25519Supported)
            break;
          return new HybridExchange(...args);

        case 'curve25519-sha256':`],
        ],
        'client.js': [
          compositePrivateKeyCheck,
          ["          this.emit('ready');", `          if (curAuth?.type === 'publickey')
            this.emit('publicKeyAuthentication', curAuth.keyAlgos?.[0]?.[0] ?? curAuth.key.type);
          this.emit('ready');`],
        ],
        'server.js': [compositePrivateKeyCheck],
        'keyParser.js': [
          ["const bcrypt_pbkdf =", `const { createCompositeKey } = require(${JSON.stringify(compositeKeyModule)});
const bcrypt_pbkdf =`],
          ['rsa|dss|ed25519))', 'rsa|dss|ed25519|mldsa44-ed25519))'],
          ['      switch (type) {\n        case \'ssh-rsa\': {', `      if (type === '${compositeSignature}' && eddsaSupported) {
        const publicKey = readString(data, data._pos);
        const seeds = publicKey && readString(data, data._pos);
        const comment = seeds && readString(data, data._pos, true);
        if (comment === undefined)
          return new Error('Malformed OpenSSH composite private key');
        try {
          const key = createCompositeKey(publicKey, seeds, comment);
          key[SYM_DECRYPTED] = decrypted;
          keys.push(key);
        } catch (error) {
          return error;
        }
        continue;
      }
      switch (type) {
        case 'ssh-rsa': {`],
          ['function parseDER(data, baseType, comment, fullType) {', `function parseDER(data, baseType, comment, fullType) {
  if (eddsaSupported && baseType === '${compositeSignature}' && fullType === baseType) {
    const publicKey = readString(data, data._pos || 0);
    if (publicKey === undefined || data._pos !== data.length)
      return new Error('Malformed OpenSSH composite public key');
    try {
      const key = createCompositeKey(publicKey, undefined, comment);
      key[SYM_DECRYPTED] = false;
      return key;
    } catch (error) {
      return error;
    }
  }`],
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
