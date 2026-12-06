import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => import('../mocks/vscode'));

import type { EmbeddedDevice } from '../../src/deviceTree';
import { FingerprintPersistence } from '../../src/logSession/fingerprintPersistence';
import { ConfigurationTarget, resetWorkspaceConfiguration, workspace } from '../mocks/vscode';

const baseDevice: EmbeddedDevice = {
  id: 'device-1',
  name: 'Persisted Device',
  host: 'device.local',
  username: 'root',
  bastion: {
    host: 'bastion.local',
    username: 'jump',
  },
};

describe('FingerprintPersistence', () => {
  afterEach(() => vi.restoreAllMocks());

  it('persists missing primary and bastion fingerprints to config and local state', async () => {
    resetWorkspaceConfiguration();
    await workspace.getConfiguration('embeddedLogger').update('devices', [{ ...baseDevice }]);
    const updateSpy = vi.spyOn(workspace.getConfiguration('embeddedLogger'), 'update');
    const device = { ...baseDevice };
    const persistence = new FingerprintPersistence(device);
    const endpoint = { host: 'device.local', label: 'primary' as const };

    await persistence.persistIfMissing(endpoint, { display: 'SHA256:primary', hex: '1111' });

    expect(updateSpy).toHaveBeenCalledWith(
      'devices',
      [
        expect.objectContaining({
          id: 'device-1',
          hostFingerprint: 'SHA256:primary',
        }),
      ],
      ConfigurationTarget.Workspace
    );
    expect(device.hostFingerprint).toBe('SHA256:primary');
    expect(endpoint.fingerprint).toBe('SHA256:primary');

    const bastionEndpoint = { host: 'bastion.local', label: 'bastion' as const };
    await persistence.updateDeviceHostFingerprint('SHA256:bastion', bastionEndpoint);

    expect(device.bastion).toEqual(
      expect.objectContaining({
        host: 'bastion.local',
        hostFingerprint: 'SHA256:bastion',
      })
    );
  });

  it('updates secondary fingerprints and adds the device when it is missing from configuration', async () => {
    resetWorkspaceConfiguration();
    await workspace.getConfiguration('embeddedLogger').update('devices', []);
    const device = {
      ...baseDevice,
      secondaryHost: 'backup.local',
    };
    const persistence = new FingerprintPersistence(device);
    const endpoint = {
      host: 'backup.local',
      label: 'secondary' as const,
    };

    await persistence.updateDeviceHostFingerprint('SHA256:secondary', endpoint);

    expect(workspace.getConfiguration('embeddedLogger').get('devices', [])).toEqual([
      expect.objectContaining({
        id: 'device-1',
        secondaryHostFingerprint: 'SHA256:secondary',
      }),
    ]);
    expect(device.secondaryHostFingerprint).toBe('SHA256:secondary');
    expect(endpoint.fingerprint).toBe('SHA256:secondary');
  });

  it('does nothing when persistence prerequisites are not met', async () => {
    resetWorkspaceConfiguration();
    const device = { ...baseDevice, hostFingerprint: 'SHA256:existing' };
    const persistence = new FingerprintPersistence(device);
    const updateSpy = vi.spyOn(workspace.getConfiguration('embeddedLogger'), 'update');
    updateSpy.mockClear();

    await persistence.persistIfMissing(undefined, { display: 'SHA256:new', hex: '1111' });
    await persistence.persistIfMissing(
      { host: 'device.local', label: 'primary', fingerprint: 'SHA256:configured' },
      { display: 'SHA256:new', hex: '1111' }
    );
    await persistence.persistIfMissing({ host: 'device.local', label: 'primary' }, undefined);

    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('chooses available configuration scopes and saves the configured bastion', async () => {
    resetWorkspaceConfiguration();
    const config = workspace.getConfiguration('embeddedLogger');
    await config.update('devices', [{ ...baseDevice }]);
    vi.spyOn(config, 'inspect').mockReturnValueOnce({
      key: 'devices',
      defaultValue: [{ ...baseDevice }],
      globalValue: [{ ...baseDevice }],
    });
    const updateSpy = vi.spyOn(config, 'update');
    const device = { ...baseDevice };
    const persistence = new FingerprintPersistence(device);
    const bastionEndpoint = { host: 'bastion.local', label: 'bastion' as const };

    await persistence.updateDeviceHostFingerprint('SHA256:bastion', bastionEndpoint);

    const savedBastion = { ...baseDevice.bastion, hostFingerprint: 'SHA256:bastion' };
    expect(updateSpy).toHaveBeenCalledWith(
      'devices',
      [expect.objectContaining({ bastion: savedBastion })],
      ConfigurationTarget.Global
    );
    expect(device.bastion).toEqual(savedBastion);
    expect(bastionEndpoint.fingerprint).toBe('SHA256:bastion');

    vi.spyOn(config, 'inspect').mockReturnValueOnce({
      key: 'devices',
      defaultValue: [{ ...baseDevice }],
      workspaceFolderValue: [{ ...baseDevice }],
    });
    await persistence.updateDeviceHostFingerprint('SHA256:primary-folder', {
      host: 'device.local',
      label: 'primary',
    });

    expect(updateSpy).toHaveBeenLastCalledWith(
      'devices',
      [expect.objectContaining({ hostFingerprint: 'SHA256:primary-folder' })],
      ConfigurationTarget.WorkspaceFolder
    );
  });

  it('preserves an accepted replacement when another session saves a first-use fingerprint', async () => {
    resetWorkspaceConfiguration();
    const config = workspace.getConfiguration('embeddedLogger');
    const first = { ...baseDevice, hostFingerprint: 'SHA256:old' };
    const second = { ...baseDevice, id: 'device-2', host: 'other.local' };
    await config.update('devices', [first, second]);
    const update = config.update.bind(config);
    vi.spyOn(config, 'update').mockImplementation(async (key, value, target) => {
      await Promise.resolve();
      await update(key, value, target);
    });

    await Promise.all([
      new FingerprintPersistence({ ...first }).updateDeviceHostFingerprint('SHA256:accepted', {
        host: first.host,
        label: 'primary',
        fingerprint: first.hostFingerprint,
      }),
      new FingerprintPersistence({ ...second }).persistIfMissing(
        { host: second.host, label: 'primary' },
        { display: 'SHA256:learned', hex: '2222' }
      ),
    ]);

    expect(config.get<EmbeddedDevice[]>('devices')).toMatchObject([
      { id: first.id, hostFingerprint: 'SHA256:accepted' },
      { id: second.id, hostFingerprint: 'SHA256:learned' },
    ]);
  });

  it('reports when a write leaves the old fingerprint active', async () => {
    resetWorkspaceConfiguration();
    const config = workspace.getConfiguration('embeddedLogger');
    const device = { ...baseDevice, hostFingerprint: 'SHA256:old' };
    await config.update('devices', [{ ...device }]);
    vi.spyOn(config, 'update').mockResolvedValue(undefined);
    const endpoint = {
      host: device.host,
      label: 'primary' as const,
      fingerprint: device.hostFingerprint,
    };
    const persistence = new FingerprintPersistence(device);

    await expect(
      persistence.updateDeviceHostFingerprint('SHA256:accepted', endpoint)
    ).rejects.toThrow('Could not save the SSH host fingerprint');
    expect(device.hostFingerprint).toBe('SHA256:old');
    expect(endpoint.fingerprint).toBe('SHA256:old');
  });
});
