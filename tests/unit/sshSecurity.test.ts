import { createHash } from 'node:crypto';
import { Client, utils, type ConnectConfig } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TextDocumentChangeEvent } from 'vscode';
import { registerSshSecurityDiagnostics, withSshSecurity } from '../../src/sshSecurity';
import { mlKemKeyExchanges, sntrupKeyExchanges } from '../../src/sshAlgorithms.mjs';
import {
  commands,
  createExtensionContext,
  LogLevel,
  resetWorkspaceConfiguration,
  window,
  workspace,
} from '../mocks/vscode';

vi.mock('vscode', () => import('../mocks/vscode'));

const options: ConnectConfig = { host: 'test.local', port: 2222, username: 'test' };
const settings = workspace.getConfiguration('embeddedLogger.ssh');

beforeEach(() => {
  resetWorkspaceConfiguration();
  vi.clearAllMocks();
});

afterEach(() => resetWorkspaceConfiguration());

describe('SSH connection security', () => {
  it('omits NTRU Prime when its provider is unavailable', () => {
    expect(withSshSecurity(new Client(), 'device', options)).toEqual({
      ...options,
      algorithms: { kex: { remove: [...sntrupKeyExchanges] } },
    });
  });

  it('sets both policies on device and bastion handshakes', async () => {
    await settings.update('requirePostQuantumKeyExchange', true);
    await settings.update('rejectRsaAuthentication', true);

    for (const kind of ['device', 'bastion'] as const) {
      const { algorithms } = withSshSecurity(new Client(), kind, options);
      expect(algorithms?.kex).toEqual(mlKemKeyExchanges);
      const reject = algorithms?.serverHostKey?.remove;
      expect(['ssh-rsa', 'rsa-sha2-256', 'rsa-sha2-512'].every((name) => reject?.test(name))).toBe(
        true
      );
      expect(reject?.test('ssh-ed25519')).toBe(false);
    }
  });

  it('rejects a configured encrypted RSA user key and permits Ed25519', async () => {
    await settings.update('rejectRsaAuthentication', true);
    const rsa = utils.generateKeyPairSync('rsa', {
      bits: 2048,
      passphrase: 'secret',
      cipher: 'aes256-ctr',
      rounds: 1,
    });
    expect(() =>
      withSshSecurity(new Client(), 'bastion', {
        ...options,
        privateKey: rsa.private,
        passphrase: 'secret',
      })
    ).toThrow('rejects the configured RSA user key');
    const ed25519 = utils.generateKeyPairSync('ed25519');
    expect(() =>
      withSshSecurity(new Client(), 'bastion', { ...options, privateKey: ed25519.private })
    ).not.toThrow();
  });

  it('checks a configured fingerprint when the caller has no host verifier', () => {
    const key = Buffer.from('host key');
    const hash = createHash('sha256').update(key).digest();
    const config = withSshSecurity(new Client(), 'device', options, {
      host: options.host,
      label: 'primary',
      fingerprint: `SHA256:${hash.toString('base64')}`,
    });
    expect(config.hostVerifier?.(hash.toString('hex'))).toBe(true);
    expect(config.hostVerifier?.(Buffer.from('other key'))).toBe(false);
  });

  it('reports negotiated algorithms, warns once per endpoint, and records successful RSA use', () => {
    const context = createExtensionContext();
    registerSshSecurityDiagnostics(context);
    try {
      const client = new Client();
      withSshSecurity(client, 'bastion', options);
      const handshake = { kex: 'curve25519-sha256', serverHostKey: 'rsa-sha2-512' };
      client.emit('handshake', handshake);
      client.emit('handshake', handshake);
      client.emit('publicKeyAuthentication', 'rsa-sha2-256');

      const output = vi.mocked(window.createOutputChannel).mock.results[0].value;
      expect(output.info).toHaveBeenCalledWith(expect.stringContaining('curve25519-sha256'));
      expect(output.warn).toHaveBeenCalledWith(expect.stringContaining('rsa-sha2-512'));
      expect(output.warn).toHaveBeenCalledWith(expect.stringContaining('rsa-sha2-256'));
      expect(window.showWarningMessage).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('test.local:2222 (bastion)')
      );
    } finally {
      for (const disposable of context.subscriptions) disposable.dispose();
    }
  });

  it('opens the SSH Output channel from the toolbar and tracks when it is empty', () => {
    const context = createExtensionContext();
    const visibility = ['setContext', 'embeddedLogger.sshOutputAvailable'];
    registerSshSecurityDiagnostics(context);
    try {
      const output = vi.mocked(window.createOutputChannel).mock.results[0].value;
      expect(commands.executeCommand).toHaveBeenLastCalledWith(...visibility, false);

      const client = new Client();
      withSshSecurity(client, 'device', options);
      const handshake = { kex: 'mlkem768x25519-sha256', serverHostKey: 'ssh-ed25519' };
      Object.assign(output, { logLevel: LogLevel.Warning });
      client.emit('handshake', handshake);
      expect(output.info).not.toHaveBeenCalled();
      expect(commands.executeCommand).toHaveBeenLastCalledWith(...visibility, false);

      Object.assign(output, { logLevel: LogLevel.Info });
      client.emit('handshake', handshake);
      expect(commands.executeCommand).toHaveBeenLastCalledWith(...visibility, true);
      const reveal = vi
        .mocked(commands.registerCommand)
        .mock.calls.find(([command]) => command === 'embeddedLogger.showSshOutput')?.[1] as
        (() => void) | undefined;
      reveal?.();
      expect(output.show).toHaveBeenCalledOnce();

      const clear = vi.mocked(workspace.onDidChangeTextDocument).mock.calls[0][0];
      const clearEvent = (name: string) =>
        ({
          document: {
            uri: { scheme: 'output', path: `${context.extension.id}.${name}.log` },
            lineCount: 1,
            lineAt: () => ({ text: '' }),
          },
          contentChanges: [{ text: '' }],
        }) as unknown as TextDocumentChangeEvent;
      clear(clearEvent('Embedded Logger MCP'));
      expect(commands.executeCommand).toHaveBeenLastCalledWith(...visibility, true);
      clear(clearEvent('Embedded Logger SSH'));
      expect(commands.executeCommand).toHaveBeenLastCalledWith(...visibility, false);

      client.emit('handshake', handshake);
      expect(commands.executeCommand).toHaveBeenLastCalledWith(...visibility, true);
    } finally {
      for (const disposable of context.subscriptions) disposable.dispose();
    }
    expect(commands.executeCommand).toHaveBeenLastCalledWith(...visibility, false);
  });
});
