import { createECDH, createHash, createPublicKey, diffieHellman, generateKeyPairSync } from 'node:crypto';
import { ml_kem768, ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { sntrup761, sntrupKeyExchanges } from '../src/sshAlgorithms.mts';

const x25519Size = 32;
// SubjectPublicKeyInfo prefix for an X25519 raw public key (RFC 8410).
const x25519Prefix = Buffer.from('302a300506032b656e032100', 'hex');

const methods = {
  'mlkem768x25519-sha256': { kem: ml_kem768, createExchange: createX25519, hash: 'sha256' },
  'mlkem768nistp256-sha256': {
    kem: ml_kem768,
    createExchange: () => createNistExchange('prime256v1', 32),
    hash: 'sha256',
  },
  'mlkem1024nistp384-sha384': {
    kem: ml_kem1024,
    createExchange: () => createNistExchange('secp384r1', 48),
    hash: 'sha384',
  },
};

const sntrupMethod = {
  hash: 'sha512',
  createExchange: createX25519,
  kem: {
    lengths: { publicKey: 1158, cipherText: 1039 },
    keygen: () => getSntrup761().generateKeyPair(),
    encapsulate(publicKey) {
      const { ciphertext, sharedSecret } = getSntrup761().encapsulate(Uint8Array.from(publicKey));
      return { cipherText: ciphertext, sharedSecret };
    },
    decapsulate: (cipherText, secretKey) =>
      getSntrup761().decapsulate(Uint8Array.from(cipherText), secretKey),
  },
};

function getSntrup761() {
  if (!sntrup761) throw new Error('sntrup761 is unavailable');
  return sntrup761;
}

// RFC 10042 and RFC 9941 share the ECDH message framing used by ssh2.
// The base exchange hashes and derives keys from a length-prefixed secret.
export function createHybridExchange(KeyExchange) {
  return class extends KeyExchange {
    type = 'ecdh';

    constructor(negotiated, ...args) {
      super(negotiated, ...args);
      this.method = sntrupKeyExchanges.includes(negotiated.kex) ? sntrupMethod : methods[negotiated.kex];
      this.hashName = this.method.hash;
    }

    convertPublicKey(key) {
      return key;
    }

    getPublicKey() {
      if (!this._public) {
        const exchange = this.method.createExchange();
        const kemKeys = this.method.kem.keygen();
        this._dh = { exchange, kemSecretKey: kemKeys.secretKey };
        this._public = Buffer.concat([kemKeys.publicKey, exchange.publicKey]);
      }
      return this._public;
    }

    computeSecret(peerData) {
      const isServer = this._protocol._server;
      const { kem, createExchange } = this.method;
      const kemSize = isServer ? kem.lengths.publicKey : kem.lengths.cipherText;
      let kemShared;
      let classicalShared;
      try {
        const kemData = peerData.subarray(0, kemSize);
        const peerPublicKey = peerData.subarray(kemSize);

        if (isServer) {
          const exchange = createExchange();
          classicalShared = exchange.computeSecret(peerPublicKey);
          const { cipherText, sharedSecret } = kem.encapsulate(kemData);
          kemShared = sharedSecret;
          this._public = Buffer.concat([cipherText, exchange.publicKey]);
        } else {
          const { exchange, kemSecretKey } = this._dh;
          classicalShared = exchange.computeSecret(peerPublicKey);
          kemShared = kem.decapsulate(kemData, kemSecretKey);
        }

        return createHash(this.hashName).update(kemShared).update(classicalShared).digest();
      } catch (error) {
        // ssh2 routes returned errors through its normal handshake failure path.
        return error;
      } finally {
        kemShared?.fill(0);
        classicalShared?.fill(0);
        this._dh?.kemSecretKey.fill(0);
        this._dh = null;
      }
    }
  };
}

function createX25519() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return {
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(x25519Prefix.length),
    computeSecret(peerPublicKey) {
      if (peerPublicKey.length !== x25519Size) {
        throw new Error('Invalid X25519 public key length');
      }
      const key = createPublicKey({
        key: Buffer.concat([x25519Prefix, peerPublicKey]),
        format: 'der',
        type: 'spki',
      });
      return diffieHellman({ privateKey, publicKey: key });
    },
  };
}

function createNistExchange(curve, coordinateSize) {
  const exchange = createECDH(curve);
  return {
    publicKey: exchange.generateKeys(),
    computeSecret(peerPublicKey) {
      const prefix = peerPublicKey[0];
      const compressed = (prefix === 2 || prefix === 3) && peerPublicKey.length === coordinateSize + 1;
      const uncompressed = prefix === 4 && peerPublicKey.length === 2 * coordinateSize + 1;
      if (!compressed && !uncompressed) {
        throw new Error('Invalid ECDH public key encoding');
      }
      return exchange.computeSecret(peerPublicKey);
    },
  };
}
