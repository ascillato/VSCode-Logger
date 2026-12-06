import { build, type Plugin } from 'esbuild';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import type { Client, ConnectConfig, utils } from 'ssh2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

interface Peer {
  on(event: 'authentication', callback: (context: { accept(): void }) => void): Peer;
  on(event: 'error', callback: () => void): Peer;
}

interface SshImplementation {
  Client: new () => Client;
  Server: new (
    options: { hostKeys: string[]; algorithms?: { kex: string[] } },
    listener: (peer: Peer) => void
  ) => { injectSocket(socket: Duplex): void };
  utils: typeof utils;
}

const hybrid = 'mlkem768x25519-sha256';
const classical = 'curve25519-sha256';
const projectRequire = createRequire(join(process.cwd(), 'package.json'));
let tempDir: string;
let ssh: SshImplementation;

beforeAll(async () => {
  const { ssh2Bundle } = projectRequire('./scripts/ssh2-bundle.mjs') as { ssh2Bundle: Plugin };
  const { outputFiles } = await build({
    stdin: { contents: "module.exports = require('ssh2');", resolveDir: process.cwd() },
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
  algorithms?: ConnectConfig['algorithms']
) {
  const authenticate = vi.fn((context: { accept(): void }) => context.accept());
  const server = new ssh.Server(
    {
      hostKeys: [ssh.utils.generateKeyPairSync(hostKeyType, { bits: 2048 }).private],
      algorithms: { kex: serverKex },
    },
    (peer) => peer.on('error', () => undefined).on('authentication', authenticate)
  );
  const [clientSocket, serverSocket] = socketPair();
  const client = new ssh.Client();
  const exchange = vi.fn();
  const result = new Promise<Error | undefined>((resolve) => {
    client
      .on('error', resolve)
      .on('ready', () => resolve(undefined))
      .on('handshake', exchange);
    server.injectSocket(serverSocket);
    const options = { host: 'test.local', username: 'test', sock: clientSocket, algorithms };
    client.connect(options);
  });
  try {
    return { error: await result, exchange, authenticate };
  } finally {
    clientSocket.destroy();
    serverSocket.destroy();
  }
}

describe('bundled SSH transport', () => {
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
