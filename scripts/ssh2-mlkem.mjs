import { createHash, createPublicKey, diffieHellman, generateKeyPairSync } from 'node:crypto';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';

const x25519Size = 32;
// SubjectPublicKeyInfo prefix for an X25519 raw public key (RFC 8410).
const x25519Prefix = Buffer.from('302a300506032b656e032100', 'hex');

// RFC 10042 uses the same message numbers and string framing as the ECDH
// exchange in ssh2. Its exchange hash and key derivation already accept a
// length-prefixed byte string, so the base exchange can handle both.
export function createHybridExchange(KeyExchange) {
  return class extends KeyExchange {
    type = 'ecdh';
    hashName = 'sha256';

    convertPublicKey(key) {
      return key;
    }

    getPublicKey() {
      if (!this._public) {
        const x25519Keys = generateKeyPairSync('x25519');
        const mlKemKeys = ml_kem768.keygen();
        this._dh = { privateKey: x25519Keys.privateKey, mlKemSecretKey: mlKemKeys.secretKey };
        this._public = Buffer.concat([mlKemKeys.publicKey, exportX25519(x25519Keys.publicKey)]);
      }
      return this._public;
    }

    computeSecret(peerData) {
      const isServer = this._protocol._server;
      const mlKemSize = isServer ? ml_kem768.lengths.publicKey : ml_kem768.lengths.cipherText;
      let mlKemShared;
      let x25519Shared;
      try {
        if (peerData.length !== mlKemSize + x25519Size) {
          throw new Error('Invalid hybrid key exchange message length');
        }
        const mlKemData = peerData.subarray(0, mlKemSize);
        const x25519Public = createPublicKey({
          key: Buffer.concat([x25519Prefix, peerData.subarray(mlKemSize)]),
          format: 'der',
          type: 'spki',
        });

        if (isServer) {
          const x25519Keys = generateKeyPairSync('x25519');
          x25519Shared = diffieHellman({ privateKey: x25519Keys.privateKey, publicKey: x25519Public });
          const { cipherText, sharedSecret } = ml_kem768.encapsulate(mlKemData);
          mlKemShared = sharedSecret;
          this._public = Buffer.concat([cipherText, exportX25519(x25519Keys.publicKey)]);
        } else {
          const { privateKey, mlKemSecretKey } = this._dh;
          x25519Shared = diffieHellman({ privateKey, publicKey: x25519Public });
          mlKemShared = ml_kem768.decapsulate(mlKemData, mlKemSecretKey);
        }

        return createHash('sha256').update(mlKemShared).update(x25519Shared).digest();
      } catch (error) {
        // ssh2 routes returned errors through its normal handshake failure path.
        return error;
      } finally {
        mlKemShared?.fill(0);
        x25519Shared?.fill(0);
        this._dh?.mlKemSecretKey.fill(0);
        this._dh = null;
      }
    }
  };
}

function exportX25519(key) {
  return key.export({ format: 'der', type: 'spki' }).subarray(x25519Prefix.length);
}
