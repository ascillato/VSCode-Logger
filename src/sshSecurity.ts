import * as vscode from 'vscode';
import { utils, type Client, type ConnectConfig } from 'ssh2';
import { localize } from './localization';
import type { HostEndpoint } from './hostEndpoints';
import { HostKeyVerifier } from './logSession/hostKeyVerifier';
import {
  hybridKeyExchanges,
  mlKemKeyExchanges,
  sntrup761,
  sntrupKeyExchanges,
} from './sshAlgorithms.mjs';

const acceptedHybridExchanges = new Set<string>(hybridKeyExchanges);
const rsaAlgorithm = /^(?:ssh-rsa|rsa-sha2-(?:256|512))$/;
const outputAvailableContext = 'embeddedLogger.sshOutputAvailable';
let writeDiagnostic: ((level: 'info' | 'warn', message: string) => void) | undefined;
const warnedEndpoints = new Set<string>();

export function registerSshSecurityDiagnostics(context: vscode.ExtensionContext): void {
  const channel = vscode.window.createOutputChannel(localize('sshSecurity.output'), { log: true });
  // VS Code identifies extension log documents by extension ID and log filename.
  const outputPath = `${context.extension.id}.${channel.name}.log`;
  let hasOutput = false;
  void vscode.commands.executeCommand('setContext', outputAvailableContext, false);

  const setHasOutput = (available: boolean): void => {
    if (hasOutput !== available) {
      hasOutput = available;
      void vscode.commands.executeCommand('setContext', outputAvailableContext, available);
    }
  };

  writeDiagnostic = (level, message): void => {
    const entryLevel = level === 'info' ? vscode.LogLevel.Info : vscode.LogLevel.Warning;
    if (channel.logLevel !== vscode.LogLevel.Off && channel.logLevel <= entryLevel) {
      channel[level](message);
      setHasOutput(true);
    }
  };

  context.subscriptions.push(
    channel,
    vscode.commands.registerCommand('embeddedLogger.showSshOutput', () => channel.show()),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (
        contentChanges.length > 0 &&
        document.uri.scheme === 'output' &&
        document.uri.path === outputPath
      ) {
        setHasOutput(document.lineCount > 1 || document.lineAt(0).text !== '');
      }
    }),
    {
      dispose() {
        writeDiagnostic = undefined;
        warnedEndpoints.clear();
        setHasOutput(false);
      },
    }
  );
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
    writeDiagnostic?.('info', localize('sshSecurity.negotiated', values));
    if (!acceptedHybridExchanges.has(kex) && writeDiagnostic) {
      const message = localize('sshSecurity.classicalKeyExchange', values);
      writeDiagnostic('warn', message);
      const warningKey = `${kind}:${address}`;
      if (!warnedEndpoints.has(warningKey)) {
        warnedEndpoints.add(warningKey);
        void vscode.window.showWarningMessage(message);
      }
    }
    if (rsaAlgorithm.test(serverHostKey)) {
      writeDiagnostic?.('warn', localize('sshSecurity.rsaHost', values));
    }
  });

  client.on('publicKeyAuthentication', (algorithm) => {
    if (rsaAlgorithm.test(algorithm)) {
      writeDiagnostic?.('warn', localize('sshSecurity.rsaUser', { endpoint, algorithm }));
    }
  });

  if (requireHybrid || rejectRsa || !sntrup761) {
    return {
      ...options,
      algorithms: {
        kex: requireHybrid
          ? [...(sntrup761 ? hybridKeyExchanges : mlKemKeyExchanges)]
          : sntrup761
            ? undefined
            : { remove: [...sntrupKeyExchanges] },
        serverHostKey: rejectRsa ? { remove: rsaAlgorithm } : undefined,
      },
    };
  }
  return options;
}
