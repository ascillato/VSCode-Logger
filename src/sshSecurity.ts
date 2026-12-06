import * as vscode from 'vscode';
import { utils, type Client, type ConnectConfig } from 'ssh2';
import { localize } from './localization';
import type { HostEndpoint } from './hostEndpoints';
import { HostKeyVerifier } from './logSession/hostKeyVerifier';

const hybridKeyExchange = 'mlkem768x25519-sha256';
const rsaAlgorithm = /^(?:ssh-rsa|rsa-sha2-(?:256|512))$/;
let diagnostics: vscode.LogOutputChannel | undefined;
const warnedEndpoints = new Set<string>();

export function registerSshSecurityDiagnostics(context: vscode.ExtensionContext): void {
  const channel = vscode.window.createOutputChannel(localize('sshSecurity.output'), { log: true });
  diagnostics = channel;
  context.subscriptions.push(channel, {
    dispose() {
      diagnostics = undefined;
      warnedEndpoints.clear();
    },
  });
}

export function withSshSecurity<T extends ConnectConfig>(
  client: Client,
  kind: 'device' | 'bastion',
  options: T,
  fingerprintEndpoint?: HostEndpoint
): T {
  const settings = vscode.workspace.getConfiguration('embeddedLogger.ssh');
  const requireHybrid = settings.get<boolean>('requirePostQuantumKeyExchange') === true;
  const rejectRsa = settings.get<boolean>('rejectRsaAuthentication') === true;
  const address = `${options.host}:${options.port ?? 22}`;
  const endpoint = `${address} (${localize(`sshSecurity.${kind}`)})`;

  if (rejectRsa && options.privateKey) {
    const parsed = utils.parseKey(options.privateKey, options.passphrase);
    const key: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
    if (key && typeof key === 'object' && 'type' in key && key.type === 'ssh-rsa') {
      throw new Error(localize('sshSecurity.rsaKeyRejected', { endpoint }));
    }
  }

  if (fingerprintEndpoint?.fingerprint && !options.hostVerifier) {
    const verifier = new HostKeyVerifier(address, fingerprintEndpoint.label);
    const expected = verifier.getExpectedFingerprint(fingerprintEndpoint);
    options = {
      ...options,
      hostHash: 'sha256',
      hostVerifier: (key: string | Buffer): boolean => verifier.verify(key, expected),
    };
  }

  client.on('handshake', ({ kex, serverHostKey }) => {
    const values = { endpoint, kex, serverHostKey };
    diagnostics?.info(localize('sshSecurity.negotiated', values));
    if (kex !== hybridKeyExchange && diagnostics) {
      const message = localize('sshSecurity.classicalKeyExchange', values);
      diagnostics.warn(message);
      const warningKey = `${kind}:${address}`;
      if (!warnedEndpoints.has(warningKey)) {
        warnedEndpoints.add(warningKey);
        void vscode.window.showWarningMessage(message);
      }
    }
    if (rsaAlgorithm.test(serverHostKey)) {
      diagnostics?.warn(localize('sshSecurity.rsaHost', values));
    }
  });

  client.on('publicKeyAuthentication', (algorithm) => {
    if (rsaAlgorithm.test(algorithm)) {
      diagnostics?.warn(localize('sshSecurity.rsaUser', { endpoint, algorithm }));
    }
  });

  if (requireHybrid || rejectRsa) {
    return {
      ...options,
      algorithms: {
        kex: requireHybrid ? [hybridKeyExchange] : undefined,
        serverHostKey: rejectRsa ? { remove: rsaAlgorithm } : undefined,
      },
    };
  }
  return options;
}
