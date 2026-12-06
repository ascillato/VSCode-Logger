import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { compositeSignature } from '../src/sshAlgorithms.mts';

const seedSize = 32;
const edPublicSize = 32;
const edSignatureSize = 64;
const edPrivatePrefix = Buffer.from('302e020100300506032b657004220420', 'hex');
const edPublicPrefix = Buffer.from('302a300506032b6570032100', 'hex');
const compositeLabel = Buffer.from('COMPSIG-MLDSA44-Ed25519-SHA512');
const messagePrefix = Buffer.concat([
  Buffer.from('CompositeAlgorithmSignatures2025'),
  compositeLabel,
  Buffer.from([0]), // SSH supplies an empty application context.
]);

function sshString(bytes) {
  const field = Buffer.alloc(4 + bytes.length);
  field.writeUInt32BE(bytes.length);
  field.set(bytes, 4);
  return field;
}

function signatureMessage(data) {
  return Buffer.concat([messagePrefix, createHash('sha512').update(data).digest()]);
}

/** Construct a parsed key using the composite key format shipped in OpenSSH 10.6. */
export function createCompositeKey(publicKey, seeds, comment) {
  const { publicKey: mlPublicSize, signature: mlSignatureSize } = ml_dsa44.lengths;
  if (publicKey?.length !== mlPublicSize + edPublicSize || (seeds && seeds.length !== 2 * seedSize)) {
    throw new Error('Malformed OpenSSH composite key');
  }

  const mlPublic = publicKey.subarray(0, mlPublicSize);
  const edPublic = createPublicKey({
    format: 'der',
    type: 'spki',
    key: Buffer.concat([edPublicPrefix, publicKey.subarray(mlPublicSize)]),
  });
  const publicBlob = Buffer.concat([sshString(Buffer.from(compositeSignature)), sshString(publicKey)]);
  const mlSeed = seeds && Buffer.from(seeds.subarray(0, seedSize));
  let edPrivate;
  if (seeds) {
    const der = Buffer.concat([edPrivatePrefix, seeds.subarray(seedSize)]);
    try {
      edPrivate = createPrivateKey({ format: 'der', type: 'pkcs8', key: der });
    } finally {
      der.fill(0);
    }
  }

  return {
    type: compositeSignature,
    comment,
    isPrivateKey: () => Boolean(edPrivate),
    getPublicSSH: () => publicBlob,
    getPublicPEM: () => null,
    getPrivatePEM: () => null,
    sign(data) {
      if (!edPrivate) return new Error('No private key available');
      const { secretKey } = ml_dsa44.keygen(mlSeed);
      try {
        const message = signatureMessage(data);
        const mlSignature = ml_dsa44.sign(message, secretKey, { context: compositeLabel });
        return Buffer.concat([mlSignature, sign(null, message, edPrivate)]);
      } catch (error) {
        return error;
      } finally {
        secretKey.fill(0);
      }
    },
    verify(data, signature) {
      if (signature.length !== mlSignatureSize + edSignatureSize) return false;
      const message = signatureMessage(data);
      return (
        verify(null, message, edPublic, signature.subarray(mlSignatureSize)) &&
        ml_dsa44.verify(signature.subarray(0, mlSignatureSize), message, mlPublic, {
          context: compositeLabel,
        })
      );
    },
  };
}
