import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const mlKemKeyExchanges = [
  'mlkem768x25519-sha256',
  'mlkem768nistp256-sha256',
  'mlkem1024nistp384-sha384',
] as const;

export const sntrupKeyExchanges = [
  'sntrup761x25519-sha512',
  'sntrup761x25519-sha512@openssh.com',
] as const;

/** Supported hybrid SSH key exchanges, in client preference order. */
export const hybridKeyExchanges = [...mlKemKeyExchanges, ...sntrupKeyExchanges];

export const compositeSignature = 'ssh-mldsa44-ed25519';

interface Sntrup761 {
  generateKeyPair(): { publicKey: Uint8Array; secretKey: Uint8Array };
  encapsulate(publicKey: Uint8Array): { ciphertext: Uint8Array; sharedSecret: Uint8Array };
  decapsulate(ciphertext: Uint8Array, secretKey: Uint8Array): Uint8Array;
}

export let sntrup761: Sntrup761 | undefined;

export async function initializeSntrup761(bundleDirectory: string): Promise<void> {
  if (sntrup761) return;
  const entry = pathToFileURL(
    join(bundleDirectory, 'ssh-kem', 'src', 'algorithms', 'kem', 'ntru', 'sntrup761.js')
  ).href;
  const { createSntrup761 } = (await import(entry)) as {
    createSntrup761: () => Promise<Sntrup761>;
  };
  sntrup761 = await createSntrup761();
}
