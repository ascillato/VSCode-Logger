/**
 * Provides a pseudoterminal that opens an interactive SSH shell for a device.
 *
 * @packageDocumentation
 */

import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { ClientChannel, ConnectConfig } from 'ssh2';
import { withSshSecurity } from './sshSecurity';
import { Client } from 'ssh2';
import type { BastionConfig, EmbeddedDevice } from './deviceTree';
import type { HostEndpoint } from './hostEndpoints';
import { getHostEndpoints } from './hostEndpoints';
import { PasswordManager } from './passwordManager';
import {
  buildRemoteExecution,
  quoteShellArg,
  sanitizeRunnableCommand,
  uploadScriptToRemote,
} from './sshCommandExecution';
import { getPrivateKeyAuthentication } from './sshPrivateKey';

type ForwardingClient = Client & {
  forwardOut(
    srcIP: string,
    srcPort: number,
    dstIP: string,
    dstPort: number,
    callback: (err: Error | undefined, stream: ClientChannel) => void
  ): void;
};

const ANSI_ESCAPE_SEQUENCE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');
const CONTROL_CHARACTERS = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(31)}\\x7F]`,
  'g'
);

/**
 * Pseudoterminal that proxies input/output to an SSH shell session.
 */
export class SshTerminalSession implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<void>();
  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;

  private client: Client | undefined;
  private bastionClient: Client | undefined;
  private shell: ClientChannel | undefined;
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private isReconnecting = false;
  private reconnectNoticeShown = false;
  private userRequestedClose = false;
  private inputBuffer = '';
  private lastDimensions: vscode.TerminalDimensions | undefined;
  private hasOpenedShellOnce = false;
  private readonly passwordManager: PasswordManager;
  private readonly getErrorMessage = (err: unknown): string =>
    err instanceof Error ? err.message : typeof err === 'string' ? err : String(err);
  private readonly toError = (err: unknown, fallbackMessage: string): Error =>
    err instanceof Error ? err : new Error(this.getErrorMessage(err) || fallbackMessage);

  /**
   * Creates a new SSH terminal session for the given device.
   *
   * @param device The device configuration to connect to.
   * @param context The extension context for secret storage access.
   * @param initialPath Optional working directory to open on connect.
   * @param initialCommand Optional command to execute after the shell opens.
   * @param rerunInitialCommandOnReconnect Whether the initial command should run again after reconnects.
   */
  constructor(
    private readonly device: EmbeddedDevice,
    private readonly context: vscode.ExtensionContext,
    private readonly initialPath?: string,
    private readonly initialCommand?: string,
    private readonly rerunInitialCommandOnReconnect = false,
    private readonly initialScript?: string
  ) {
    this.passwordManager = new PasswordManager(this.context);
  }

  /**
   * Opens the pseudoterminal and initiates the SSH connection.
   *
   * @param initialDimensions Terminal dimensions supplied by VS Code.
   */
  open(initialDimensions?: vscode.TerminalDimensions): void {
    this.lastDimensions = initialDimensions ?? this.lastDimensions;
    void this.start(initialDimensions);
  }

  /**
   * Closes the terminal session and releases resources.
   */
  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.clearReconnectTimer();
      this.disposeClients();
      this.closeEmitter.fire();
    }
  }

  /**
   * Handles user input by forwarding it to the remote shell.
   *
   * @param data Input text entered by the user.
   */
  handleInput(data: string): void {
    this.inputBuffer += data;
    if (data.includes('\r') || data.includes('\n')) {
      if (this.isExitCommand(this.inputBuffer)) {
        this.userRequestedClose = true;
      }
      this.inputBuffer = '';
    }
    this.shell?.write(data);
  }

  /**
   * Updates the remote shell when the terminal dimensions change.
   *
   * @param dimensions The new terminal dimensions.
   */
  setDimensions(dimensions: vscode.TerminalDimensions): void {
    if (this.shell) {
      this.shell.setWindow(
        dimensions.rows,
        dimensions.columns,
        dimensions.rows,
        dimensions.columns
      );
    }
    this.lastDimensions = dimensions;
  }

  private async start(initialDimensions?: vscode.TerminalDimensions): Promise<void> {
    try {
      if (!vscode.workspace.isTrusted) {
        throw new Error('Workspace trust is required before connecting to devices.');
      }

      const validationError = this.validateDeviceConfiguration();
      if (validationError) {
        throw new Error(validationError);
      }

      if (this.closed) {
        return;
      }

      const authentication = await this.getAuthentication();

      if (this.closed) {
        return;
      }

      const bastion = this.getBastionConfig();
      const bastionAuthentication = bastion
        ? await this.getBastionAuthentication(bastion)
        : undefined;

      if (this.closed) {
        return;
      }

      const endpoints = getHostEndpoints(this.device);

      if (endpoints.length === 0) {
        throw new Error(`Device "${this.device.name}" is missing a host.`);
      }

      const maxAttempts = endpoints.length > 1 ? 3 : 1;
      let endpointIndex = 0;
      let attempts = 0;
      let lastError: unknown;

      while (attempts < maxAttempts && !this.closed) {
        const endpoint = endpoints[endpointIndex];
        try {
          await this.connect(
            endpoint,
            authentication,
            bastion,
            bastionAuthentication,
            initialDimensions
          );
          this.isReconnecting = false;
          this.reconnectNoticeShown = false;
          this.userRequestedClose = false;
          return;
        } catch (err: unknown) {
          lastError = err;
          attempts++;

          if (endpoints.length > 1) {
            endpointIndex = (endpointIndex + 1) % endpoints.length;
            continue;
          }

          break;
        }
      }

      if (lastError instanceof Error) {
        throw lastError;
      }
      throw new Error(this.getErrorMessage(lastError) || 'Failed to open SSH terminal.');
    } catch (err: unknown) {
      const message = this.getErrorMessage(err);
      if (this.isReconnecting) {
        this.scheduleReconnect();
        return;
      }

      if (this.closed) {
        return;
      }

      this.writeEmitter.fire(`Connection error: ${message}\r\n`);
      vscode.window.showErrorMessage(message);
      this.close();
    }
  }

  private validateDeviceConfiguration(): string | undefined {
    const host = this.device.host?.trim();
    const username = this.device.username?.trim();
    if (!host) {
      return `Device "${this.device.name}" is missing a host.`;
    }
    if (!username) {
      return `Device "${this.device.name}" is missing a username.`;
    }
    if (
      this.device.port !== undefined &&
      (!Number.isInteger(this.device.port) || this.device.port <= 0)
    ) {
      return `Device "${this.device.name}" has an invalid port.`;
    }
    const bastion = this.device.bastion;
    if (bastion) {
      if (!bastion.host?.trim()) {
        return `Device "${this.device.name}" is missing a bastion host.`;
      }
      if (!bastion.username?.trim()) {
        return `Device "${this.device.name}" is missing a bastion username.`;
      }
      if (bastion.port !== undefined && (!Number.isInteger(bastion.port) || bastion.port <= 0)) {
        return `Device "${this.device.name}" has an invalid bastion port.`;
      }
    }
    return undefined;
  }

  private async getAuthentication(): Promise<
    Pick<ConnectConfig, 'password' | 'privateKey' | 'passphrase'>
  > {
    const privateKeyPath = this.device.privateKeyPath?.trim();
    if (privateKeyPath) {
      const privateKey = await this.loadPrivateKey(privateKeyPath);
      return getPrivateKeyAuthentication(privateKey, () =>
        this.passwordManager.getPassphrase(this.device)
      );
    }

    const password = await this.passwordManager.getPassword(this.device);
    if (!password) {
      throw new Error('Password or private key is required to connect to the device.');
    }

    return { password };
  }

  private getBastionConfig(): BastionConfig | undefined {
    const bastion = this.device.bastion;
    if (!bastion?.host?.trim() || !bastion.username?.trim()) {
      return undefined;
    }

    return {
      ...bastion,
      host: bastion.host.trim(),
      username: bastion.username.trim(),
      port: bastion.port ?? 22,
      hostFingerprint: bastion.hostFingerprint?.trim(),
      privateKeyPath: bastion.privateKeyPath?.trim(),
    };
  }

  private async getBastionAuthentication(
    bastion: BastionConfig
  ): Promise<Pick<ConnectConfig, 'password' | 'privateKey' | 'passphrase'>> {
    if (bastion.privateKeyPath) {
      const privateKey = await this.loadPrivateKey(bastion.privateKeyPath);
      const bastionDevice = this.getBastionDevice(bastion);
      return getPrivateKeyAuthentication(privateKey, () =>
        this.passwordManager.getPassphrase(bastionDevice)
      );
    }

    const bastionDevice = this.getBastionDevice(bastion);
    const password = await this.passwordManager.getPassword(bastionDevice);
    if (!password) {
      throw new Error('Password or private key is required to connect to the bastion host.');
    }

    return { password };
  }

  private getBastionDevice(bastion: BastionConfig): EmbeddedDevice {
    return {
      id: `${this.device.id}-bastion`,
      name: `${this.device.name} bastion`,
      host: bastion.host,
      username: bastion.username,
    };
  }

  private connect(
    endpoint: HostEndpoint,
    authentication: Pick<ConnectConfig, 'password' | 'privateKey' | 'passphrase'>,
    bastion?: BastionConfig,
    bastionAuthentication?: Pick<ConnectConfig, 'password' | 'privateKey' | 'passphrase'>,
    initialDimensions?: vscode.TerminalDimensions
  ): Promise<void> {
    if (bastion && bastionAuthentication) {
      return this.connectThroughBastion(
        endpoint,
        authentication,
        bastion,
        bastionAuthentication,
        initialDimensions
      );
    }

    return this.connectDirect(endpoint, authentication, initialDimensions);
  }

  private connectThroughBastion(
    endpoint: HostEndpoint,
    authentication: Pick<ConnectConfig, 'password' | 'privateKey' | 'passphrase'>,
    bastion: BastionConfig,
    bastionAuthentication: Pick<ConnectConfig, 'password' | 'privateKey' | 'passphrase'>,
    initialDimensions?: vscode.TerminalDimensions
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const bastionClient = new Client() as ForwardingClient;
      this.bastionClient = bastionClient;
      const bastionPort = bastion.port ?? 22;

      bastionClient
        .on('ready', () => {
          bastionClient.forwardOut(
            '127.0.0.1',
            0,
            endpoint.host,
            this.device.port ?? 22,
            (err: Error | undefined, stream: ClientChannel) => {
              if (err) {
                bastionClient.end();
                reject(err instanceof Error ? err : new Error(this.getErrorMessage(err)));
                return;
              }

              void this.connectDirect(endpoint, authentication, initialDimensions, stream)
                .then(resolve)
                .catch((error: unknown) => {
                  bastionClient.end();
                  reject(this.toError(error, 'Failed to open SSH tunnel through bastion.'));
                });
            }
          );
        })
        .on('error', (err) => {
          bastionClient.end();
          reject(new Error(`SSH error: ${err.message}`));
        })
        .on('close', () => {
          this.handleConnectionLost();
        })
        .connect(
          withSshSecurity(
            bastionClient,
            'bastion',
            {
              host: bastion.host,
              port: bastionPort,
              username: bastion.username,
              ...bastionAuthentication,
            },
            { host: bastion.host, label: 'bastion', fingerprint: bastion.hostFingerprint }
          )
        );
    });
  }

  private connectDirect(
    endpoint: HostEndpoint,
    authentication: Pick<ConnectConfig, 'password' | 'privateKey' | 'passphrase'>,
    initialDimensions?: vscode.TerminalDimensions,
    sock?: ClientChannel
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const client = new Client();
      this.client = client;
      const port = this.device.port ?? 22;
      const host = endpoint.host;
      const username = this.device.username.trim();

      client
        .on('ready', () => {
          if (this.closed) {
            client.end();
            return;
          }

          const cols = initialDimensions?.columns ?? 80;
          const rows = initialDimensions?.rows ?? 24;
          void (async (): Promise<void> => {
            const hasInitialExecution =
              Boolean(this.initialCommand?.trim()) || Boolean(this.initialScript?.trim());
            const initialExecution = hasInitialExecution
              ? buildRemoteExecution(this.initialCommand, this.initialScript)
              : undefined;

            if (initialExecution?.remoteScriptPath && initialExecution.script) {
              await uploadScriptToRemote(
                client,
                initialExecution.remoteScriptPath,
                initialExecution.script
              );
            }

            client.shell({ term: 'xterm-color', cols, rows }, (err, stream) => {
              if (err) {
                reject(err);
                return;
              }

              this.shell = stream;
              this.writeEmitter.fire(`Connected to ${this.device.name}\r\n`);

              if (this.initialPath) {
                stream.write(`cd -- ${this.quotePath(this.initialPath)}\n`);
              }

              try {
                const initialCommand = this.normalizeInitialCommand(
                  initialExecution?.remoteCommand
                );
                const shouldRunInitialCommand =
                  !this.hasOpenedShellOnce || this.rerunInitialCommandOnReconnect;
                this.hasOpenedShellOnce = true;
                if (initialCommand && shouldRunInitialCommand) {
                  stream.write(`${initialCommand}\n`);
                }
              } catch (error: unknown) {
                reject(this.toError(error, 'Failed to start SSH command.'));
                return;
              }

              stream
                .on(
                  'exit',
                  (code: number | null | undefined, signal: string | null | undefined) => {
                    if (this.isCleanExit(code, signal)) {
                      this.userRequestedClose = true;
                    }
                  }
                )
                .on('data', (data: Buffer) => {
                  this.writeEmitter.fire(data.toString().replace(/\n/g, '\r\n'));
                })
                .on('close', () => {
                  this.handleConnectionLost();
                });

              stream.stderr.on('data', (data: Buffer) => {
                this.writeEmitter.fire(data.toString().replace(/\n/g, '\r\n'));
              });

              resolve();
            });
          })().catch((error: unknown) => {
            reject(this.toError(error, 'Failed to upload SSH script.'));
          });
        })
        .on('error', (err) => {
          reject(new Error(`SSH error: ${err.message}`));
        })
        .on('close', () => {
          this.handleConnectionLost();
        })
        .connect(
          withSshSecurity(
            client,
            'device',
            {
              host,
              port,
              username,
              sock,
              ...authentication,
            },
            endpoint
          )
        );
    });
  }

  private handleConnectionLost(): void {
    if (this.closed) {
      return;
    }

    if (this.userRequestedClose) {
      this.close();
      return;
    }

    if (this.isReconnecting) {
      return;
    }

    this.disposeClients();
    this.isReconnecting = true;
    this.reconnectNoticeShown = false;
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) {
      return;
    }

    if (!this.reconnectNoticeShown) {
      const timestamp = new Date().toLocaleString();
      const message = `\r\n\r\n\u001b[1m\u001b[41mSSH Connection lost at ${timestamp}. Retrying in 5 seconds...\u001b[0m\r\n\r\n`;
      this.writeEmitter.fire(message);
      this.reconnectNoticeShown = true;
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed) {
        return;
      }
      void this.start(this.lastDimensions);
    }, 5000);
  }

  private disposeClients(): void {
    this.shell?.removeAllListeners();
    this.shell?.end();
    this.shell = undefined;

    this.client?.removeAllListeners();
    this.client?.end();
    this.client = undefined;

    this.bastionClient?.removeAllListeners();
    this.bastionClient?.end();
    this.bastionClient = undefined;

    this.clearReconnectTimer();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private async loadPrivateKey(filePath: string): Promise<Buffer> {
    const expanded = this.expandPath(filePath);
    try {
      const content = await fs.readFile(expanded);
      if (!content.length) {
        throw new Error('The private key file is empty.');
      }
      return content;
    } catch (err: unknown) {
      const reason = this.getErrorMessage(err) || 'unknown error';
      const wrappedError = new Error(
        `Failed to read private key from ${expanded}: ${reason}`
      ) as Error & { cause?: unknown };
      wrappedError.cause = err;
      throw wrappedError;
    }
  }

  private expandPath(value: string): string {
    const envExpanded = value.replace(
      /\$\{env:([^}]+)\}/g,
      (_, name: string) => process.env[name] ?? ''
    );
    const tildeExpanded = envExpanded.startsWith('~')
      ? path.join(os.homedir(), envExpanded.slice(1))
      : envExpanded;
    return path.resolve(tildeExpanded);
  }

  private quotePath(value: string): string {
    return quoteShellArg(value);
  }

  private normalizeInitialCommand(value: string | undefined): string | undefined {
    return sanitizeRunnableCommand(value);
  }

  private isExitCommand(input: string): boolean {
    const normalized = input
      .replace(/\r?\n/g, '')
      .replace(ANSI_ESCAPE_SEQUENCE, '')
      .replace(CONTROL_CHARACTERS, '')
      .trim()
      .toLowerCase();

    if (normalized === 'exit' || normalized === 'logout') {
      return true;
    }

    return /^exit\s+\d+$/.test(normalized);
  }

  private isCleanExit(code?: number | null, signal?: string | null): boolean {
    return (code === 0 || code === null || code === undefined) && !signal;
  }
}
