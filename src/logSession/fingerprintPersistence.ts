/**
 * Persists SSH host fingerprints into workspace configuration and local device state.
 *
 * @copyright Copyright (c) 2025-2027 A. Scillato
 * @packageDocumentation
 */

import * as vscode from 'vscode';
import type { EmbeddedDevice } from '../deviceTree';
import { ensureUniqueDeviceIds } from '../deviceIdentity';
import { getHostEndpoints, type HostEndpoint } from '../hostEndpoints';

/**
 * Writes newly seen fingerprints back to configuration while keeping the in-memory device updated.
 */
export class FingerprintPersistence {
  // Every update replaces the devices array, including updates from other log sessions.
  private static pendingWrite = Promise.resolve();

  constructor(private readonly device: EmbeddedDevice) {}

  /**
   * Saves the fingerprint when none exists for the endpoint.
   */
  async persistIfMissing(
    endpoint: HostEndpoint | undefined,
    lastSeen: { display: string; hex: string } | undefined
  ): Promise<void> {
    if (!endpoint || endpoint.fingerprint || !lastSeen) {
      return;
    }

    await this.saveFingerprint(lastSeen.display, endpoint);
  }

  /**
   * Updates the relevant device fingerprint in configuration and local state.
   */
  updateDeviceHostFingerprint(fingerprint: string, endpoint: HostEndpoint): Promise<void> {
    return this.saveFingerprint(fingerprint, endpoint);
  }

  private saveFingerprint(fingerprint: string, endpoint: HostEndpoint): Promise<void> {
    const write = FingerprintPersistence.pendingWrite.then(() =>
      this.writeFingerprint(fingerprint, endpoint)
    );
    FingerprintPersistence.pendingWrite = write.catch(() => undefined);
    return write;
  }

  private async writeFingerprint(fingerprint: string, endpoint: HostEndpoint): Promise<void> {
    const config = vscode.workspace.getConfiguration('embeddedLogger');
    const inspected = config.inspect<EmbeddedDevice[]>('devices');
    const target = this.getConfigurationTarget(inspected);
    const devices = ensureUniqueDeviceIds(config.get<EmbeddedDevice[]>('devices', []));
    const index = devices.findIndex((device) => device.id === this.device.id);
    const configuredDevice = devices[index] ?? this.device;
    const configuredEndpoint = this.getEndpoint(configuredDevice, endpoint);

    if (
      configuredEndpoint?.host !== endpoint.host ||
      (configuredEndpoint.fingerprint !== endpoint.fingerprint &&
        configuredEndpoint.fingerprint !== fingerprint)
    ) {
      throw new Error(
        `SSH host settings changed for ${endpoint.host}. Reopen the log panel to try again.`
      );
    }

    if (configuredEndpoint.fingerprint !== fingerprint || index === -1) {
      devices[index === -1 ? devices.length : index] = {
        ...configuredDevice,
        ...this.getFingerprintUpdate(configuredDevice, endpoint, fingerprint),
      };
      await config.update('devices', devices, target);

      const savedDevice = ensureUniqueDeviceIds(
        vscode.workspace.getConfiguration('embeddedLogger').get<EmbeddedDevice[]>('devices', [])
      ).find((device) => device.id === this.device.id);
      const savedEndpoint = savedDevice && this.getEndpoint(savedDevice, endpoint);
      if (savedEndpoint?.host !== endpoint.host || savedEndpoint.fingerprint !== fingerprint) {
        throw new Error(
          `Could not save the SSH host fingerprint for ${endpoint.host} in the active device settings.`
        );
      }
    }

    endpoint.fingerprint = fingerprint;
    Object.assign(this.device, this.getFingerprintUpdate(this.device, endpoint, fingerprint));
  }

  private getEndpoint(device: EmbeddedDevice, endpoint: HostEndpoint): HostEndpoint | undefined {
    if (endpoint.label === 'bastion') {
      return (
        device.bastion && {
          host: device.bastion.host.trim(),
          fingerprint: device.bastion.hostFingerprint?.trim() || undefined,
          label: 'bastion',
        }
      );
    }
    return getHostEndpoints(device).find((candidate) => candidate.label === endpoint.label);
  }

  /**
   * Chooses the correct configuration scope for updating device fingerprints.
   */
  private getConfigurationTarget(
    inspected:
      | {
          workspaceFolderValue?: EmbeddedDevice[];
          workspaceValue?: EmbeddedDevice[];
          globalValue?: EmbeddedDevice[];
        }
      | undefined
  ): vscode.ConfigurationTarget {
    if (inspected?.workspaceFolderValue !== undefined) {
      return vscode.ConfigurationTarget.WorkspaceFolder;
    }
    if (inspected?.workspaceValue !== undefined) {
      return vscode.ConfigurationTarget.Workspace;
    }
    if (inspected?.globalValue !== undefined) {
      return vscode.ConfigurationTarget.Global;
    }
    return vscode.ConfigurationTarget.Workspace;
  }

  /**
   * Builds the settings update for a single endpoint.
   */
  private getFingerprintUpdate(
    device: EmbeddedDevice,
    endpoint: HostEndpoint,
    fingerprint: string
  ): Partial<EmbeddedDevice> {
    switch (endpoint.label) {
      case 'primary':
        return { hostFingerprint: fingerprint };
      case 'secondary':
        return { secondaryHostFingerprint: fingerprint };
      case 'bastion':
        return device.bastion
          ? { bastion: { ...device.bastion, hostFingerprint: fingerprint } }
          : {};
    }
  }
}
