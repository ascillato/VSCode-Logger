import { build, type Plugin } from 'esbuild';
import { createHash, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import type { Client, ConnectConfig, utils } from 'ssh2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { compositeSignature, hybridKeyExchanges } from '../../src/sshAlgorithms.mjs';

interface Authentication {
  method: string;
  key?: { data: Buffer };
  blob?: Buffer;
  signature?: Buffer;
  accept(): void;
  reject(methods?: string[]): void;
}

interface CompositeKey {
  getPublicSSH(): Buffer;
  sign(data: Buffer): Buffer;
  verify(data: Buffer, signature: Buffer): boolean;
}

interface Peer {
  on(event: 'authentication', callback: (context: Authentication) => void): Peer;
  on(event: 'error', callback: () => void): Peer;
}

interface SshImplementation {
  Client: new () => Client;
  Server: new (
    options: { hostKeys: string[]; algorithms?: { kex: string[] } },
    listener: (peer: Peer) => void
  ) => { injectSocket(socket: Duplex): void };
  utils: typeof utils;
  initializeSntrup761(bundleDirectory: string): Promise<void>;
}

const hybrid = 'mlkem768x25519-sha256';
const classical = 'curve25519-sha256';
const projectRequire = createRequire(join(process.cwd(), 'package.json'));
let tempDir: string;
let ssh: SshImplementation;

beforeAll(async () => {
  const { ssh2Bundle, copySntrup761 } = projectRequire('./scripts/ssh2-bundle.mjs') as {
    ssh2Bundle: Plugin;
    copySntrup761: (directory: string) => Promise<void>;
  };
  const { outputFiles } = await build({
    stdin: {
      contents: `module.exports = { ...require('ssh2'), ...require('./src/sshAlgorithms.mts') };`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: 'node',
    external: ['cpu-features', '*.node'],
    plugins: [ssh2Bundle],
    write: false,
  });
  tempDir = await mkdtemp(join(tmpdir(), 'embedded-logger-ssh-'));
  const bundle = join(tempDir, 'ssh.cjs');
  await writeFile(bundle, outputFiles[0].contents);
  ssh = projectRequire(bundle) as SshImplementation;
  await copySntrup761(tempDir);
  await ssh.initializeSntrup761(tempDir);
});

afterAll(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

function socketPair(): [Duplex, Duplex] {
  const createSocket = (peer: () => Duplex) =>
    new Duplex({
      read() {},
      write(chunk: Buffer, encoding, callback) {
        setImmediate(() => {
          peer().push(chunk, encoding);
          callback();
        });
      },
      final(callback) {
        setImmediate(() => {
          peer().push(null);
          callback();
        });
      },
    });
  const left = createSocket(() => right);
  const right = createSocket(() => left);
  return [left, right];
}

async function connect(
  serverKex: string[],
  hostKeyType = 'ed25519',
  algorithms?: ConnectConfig['algorithms'],
  composite?: { host: string; user: string }
) {
  const authenticate = vi.fn((context: Authentication) => {
    if (!composite) {
      context.accept();
    } else if (context.method !== 'publickey' || !context.key) {
      context.reject(['publickey']);
    } else if (!context.blob) {
      context.accept();
    } else if (
      context.signature &&
      parseCompositeKey(context.key.data).verify(context.blob, context.signature)
    ) {
      context.accept();
    } else {
      context.reject(['publickey']);
    }
  });
  const hostKey =
    composite?.host ?? ssh.utils.generateKeyPairSync(hostKeyType, { bits: 2048 }).private;
  const server = new ssh.Server(
    {
      hostKeys: [hostKey],
      algorithms: { kex: serverKex },
    },
    (peer) => peer.on('error', () => undefined).on('authentication', authenticate)
  );
  const [clientSocket, serverSocket] = socketPair();
  const client = new ssh.Client();
  const exchange = vi.fn();
  const publicKeyAuthentication = vi.fn();
  const result = new Promise<Error | undefined>((resolve) => {
    client
      .on('error', resolve)
      .on('ready', () => resolve(undefined))
      .on('handshake', exchange)
      .on('publicKeyAuthentication', publicKeyAuthentication);
    server.injectSocket(serverSocket);
    const options = {
      host: 'test.local',
      username: 'test',
      sock: clientSocket,
      algorithms,
      privateKey: composite?.user,
      hostHash: 'sha256',
      hostVerifier: composite
        ? (fingerprint: string | Buffer) =>
            fingerprint ===
            createHash('sha256').update(parseCompositeKey(hostKey).getPublicSSH()).digest('hex')
        : undefined,
    };
    client.connect(options);
  });
  try {
    return { error: await result, exchange, authenticate, publicKeyAuthentication };
  } finally {
    clientSocket.destroy();
    serverSocket.destroy();
  }
}

function parseCompositeKey(data: string | Buffer): CompositeKey {
  const parsed = ssh.utils.parseKey(data);
  if (parsed instanceof Error) throw parsed;
  return parsed as CompositeKey;
}

function sshString(bytes: Uint8Array | string): Buffer {
  const value = typeof bytes === 'string' ? Buffer.from(bytes) : bytes;
  const field = Buffer.alloc(4 + value.length);
  field.writeUInt32BE(value.length);
  field.set(value, 4);
  return field;
}

function createCompositeFixture(): string {
  const mlSeed = randomBytes(32);
  const edSeed = randomBytes(32);
  const { publicKey: mlPublic, secretKey } = ml_dsa44.keygen(mlSeed);
  secretKey.fill(0);
  const edPrivate = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), edSeed]),
    format: 'der',
    type: 'pkcs8',
  });
  const edPublic = createPublicKey(edPrivate).export({ format: 'der', type: 'spki' }).subarray(-32);
  const type = sshString(compositeSignature);
  const publicKey = sshString(Buffer.concat([mlPublic, edPublic]));
  const privateKey = sshString(Buffer.concat([mlSeed, edSeed]));
  const fields = Buffer.concat([
    Buffer.alloc(8),
    type,
    publicKey,
    privateKey,
    sshString('fixture'),
  ]);
  const padding = Buffer.from(
    Array.from({ length: (8 - (fields.length % 8)) % 8 }, (_, i) => i + 1)
  );
  const blob = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    sshString('none'),
    sshString('none'),
    sshString(''),
    Buffer.from([0, 0, 0, 1]),
    sshString(Buffer.concat([type, publicKey])),
    sshString(Buffer.concat([fields, padding])),
  ]);
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${blob.toString('base64')}\n-----END OPENSSH PRIVATE KEY-----`;
}

describe('bundled SSH transport', () => {
  it.each(hybridKeyExchanges)('connects when %s is the only offered key exchange', async (kex) => {
    const { error, exchange } = await connect([kex], 'ed25519', { kex: [...hybridKeyExchanges] });
    expect(error).toBeUndefined();
    expect(exchange).toHaveBeenCalledWith(expect.objectContaining({ kex }));
  });

  it('authenticates a composite host and user with pinned host verification', async () => {
    const { error, exchange, publicKeyAuthentication } = await connect(
      [hybrid],
      compositeSignature,
      undefined,
      {
        host: createCompositeFixture(),
        user: createCompositeFixture(),
      }
    );
    expect(error).toBeUndefined();
    expect(exchange).toHaveBeenCalledWith(
      expect.objectContaining({ serverHostKey: compositeSignature })
    );
    expect(publicKeyAuthentication).toHaveBeenCalledWith(compositeSignature);
  });

  it('requires both components of a composite signature', () => {
    const key = parseCompositeKey(createCompositeFixture());
    const message = Buffer.from('SSH fixture message');
    const signature = key.sign(message);
    const publicKey = parseCompositeKey(key.getPublicSSH());
    expect(publicKey.verify(message, signature)).toBe(true);
    for (const offset of [0, signature.length - 1]) {
      const modified = Buffer.from(signature);
      modified[offset] ^= 1;
      expect(publicKey.verify(message, modified)).toBe(false);
    }
  });
  it('prefers hybrid key exchange when both methods are offered', async () => {
    const { error, exchange } = await connect([classical, hybrid]);
    expect(error).toBeUndefined();
    expect(exchange).toHaveBeenCalledWith(expect.objectContaining({ kex: hybrid }));
  });

  it('falls back to classical key exchange with default settings', async () => {
    const { error, exchange } = await connect([classical]);
    expect(error).toBeUndefined();
    expect(exchange).toHaveBeenCalledWith(expect.objectContaining({ kex: classical }));
  });

  it('rejects a classical-only server before authentication when hybrid key exchange is required', async () => {
    const { error, authenticate } = await connect([classical], 'ed25519', { kex: [hybrid] });
    expect(error?.message).toContain('no matching key exchange algorithm');
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('rejects an RSA-only host before sending authentication when the RSA policy is active', async () => {
    const { error, authenticate } = await connect([hybrid], 'rsa', {
      serverHostKey: { remove: /^(?:ssh-rsa|rsa-sha2-)/ },
    });
    expect(error?.message).toContain('no matching host key format');
    expect(authenticate).not.toHaveBeenCalled();
  });
});
