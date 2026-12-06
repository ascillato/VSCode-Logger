import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => import('../mocks/vscode'));
vi.mock('../../src/passwordManager', () => ({
  PasswordManager: class {
    getPassword = vi.fn(async () => 'mock-password');
    getPassphrase = vi.fn(async () => undefined);
  },
}));

import { getEmbeddedLoggerConfiguration } from '../../src/configuration';
import type { EmbeddedDevice } from '../../src/deviceTree';
import { LogSession } from '../../src/logSession';
import {
  createExtensionContext,
  resetWorkspaceConfiguration,
  setWarningMessageResponse,
  window,
  workspace,
} from '../mocks/vscode';
import { createMockClient } from '../mocks/ssh';
import type { MockSshChannel } from '../mocks/ssh';

describe('LogSession (integration)', () => {
  it('reuses an accepted fingerprint when reopening logs with password authentication', async () => {
    resetWorkspaceConfiguration();
    setWarningMessageResponse('Update fingerprint and connect');
    await workspace.getConfiguration('embeddedLogger').update('devices', [
      {
        id: 'password-device',
        name: 'Password Device',
        host: 'password.example.com',
        username: 'root',
        hostFingerprint: `SHA256:${Buffer.alloc(32).toString('base64')}`,
      },
    ]);
    const context = createExtensionContext();
    const onError = vi.fn();
    const onConnectedEndpoint = vi.fn();
    const createClient = vi.fn(() => createMockClient());
    const openLogs = (): LogSession =>
      new LogSession(
        getEmbeddedLoggerConfiguration().devices[0],
        context,
        { onError, onConnectedEndpoint, onLine: vi.fn(), onStatus: vi.fn(), onClose: vi.fn() },
        { createClient }
      );

    const firstSession = openLogs();
    await firstSession.start();
    firstSession.dispose();

    const expected = `SHA256:${createHash('sha256').update('mock-host-key').digest('base64')}`;
    expect(getEmbeddedLoggerConfiguration().devices[0].hostFingerprint).toBe(expected);
    expect(window.showWarningMessage).toHaveBeenCalledTimes(1);

    const reopenedSession = openLogs();
    await reopenedSession.start();
    reopenedSession.dispose();

    expect(window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(createClient).toHaveBeenCalledTimes(3);
    expect(createClient.mock.results[2].value.lastConnectConfig).toMatchObject({
      username: 'root',
      password: 'mock-password',
    });
    expect(createClient.mock.results[2].value.lastConnectConfig?.privateKey).toBeUndefined();
    expect(onConnectedEndpoint).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it('streams log lines and captures host fingerprints', async () => {
    resetWorkspaceConfiguration();
    const context = createExtensionContext();
    const device: EmbeddedDevice = {
      id: 'log-device',
      name: 'Log Device',
      host: 'logs.example.com',
      username: 'root',
      logCommand: 'journalctl -f',
    };

    const lines: string[] = [];
    const statuses: string[] = [];
    let closed = 0;
    const client = createMockClient({
      onExec: (_command, stream: MockSshChannel) => {
        stream.emitData('first line\nsecond line\npartial');
        stream.emitExit(0, null);
        stream.emitClose();
      },
    });

    const session = new LogSession(
      device,
      context,
      {
        onLine: (line): void => {
          lines.push(line);
        },
        onError: (msg): void => {
          statuses.push(`error:${msg}`);
        },
        onStatus: (msg): void => {
          statuses.push(msg);
        },
        onClose: (): void => {
          closed += 1;
        },
      },
      {
        createClient: () => client,
      }
    );

    await session.start();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(lines).toEqual(['first line', 'second line']);
    expect(closed).toBe(1);
    expect(statuses.some((status) => status.includes('Streaming logs'))).toBe(true);
    expect(client.lastConnectConfig?.keepaliveInterval).toBe(5000);
    expect(client.lastConnectConfig?.keepaliveCountMax).toBe(3);
    const configuration = workspace.getConfiguration('embeddedLogger');
    const devices = configuration.get<EmbeddedDevice[]>('devices', []);
    expect(devices.find((entry) => entry.id === device.id)?.hostFingerprint).toBeDefined();
  });
});
