/**
 * Resolves passphrases for encrypted SSH private keys.
 *
 * @packageDocumentation
 */

import { utils } from 'ssh2';

export async function getPrivateKeyAuthentication(
  privateKey: Buffer,
  getPassphrase: () => Promise<string | undefined>
): Promise<{ privateKey: Buffer; passphrase?: string }> {
  const parsed = utils.parseKey(privateKey);
  // ssh2 reports missing passphrases for encrypted OpenSSH, PEM and PPK keys this way.
  // Leave other parse errors to the SSH client so it reports the original failure.
  if (
    parsed instanceof Error &&
    /^Encrypted .*key detected, but no passphrase given$/.test(parsed.message)
  ) {
    const passphrase = await getPassphrase();
    return { privateKey, passphrase: passphrase || undefined };
  }

  return { privateKey, passphrase: undefined };
}
