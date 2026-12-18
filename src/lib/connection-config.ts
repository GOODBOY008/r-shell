import { sshExtendedOptions } from './ssh-options';
/**
 * Mapping helpers between the persisted connection model (ConnectionData)
 * and the dialog form model (ConnectionConfig).
 */
import type { ConnectionData } from './connection-storage';
import type { ConnectionConfig } from '../components/connection-dialog';

/**
 * Build a ConnectionConfig from a persisted ConnectionData.
 *
 * Carries every field the edit dialog can display — including the proxy
 * settings — so that saved proxy config survives a round-trip through
 * storage and is shown again when the connection is edited.
 */
export function toConnectionConfig(data: ConnectionData): ConnectionConfig {
  return {
    ...sshExtendedOptions(data),
    id: data.id,
    name: data.name,
    protocol: data.protocol as ConnectionConfig['protocol'],
    serialDevice: data.serialDevice,
    baudRate: data.baudRate,
    host: data.host,
    port: data.port,
    username: data.username,
    authMethod: data.authMethod || 'password',
    password: data.password,
    privateKeyPath: data.privateKeyPath,
    passphrase: data.passphrase,
    sudoPassword: data.sudoPassword,
    notes: data.notes,
    ftpsEnabled: data.ftpsEnabled,
    ftpsVerifyCert: data.ftpsVerifyCert,
    domain: data.domain,
    rdpResolution: data.rdpResolution as ConnectionConfig['rdpResolution'],
    rdpScalingMode: data.rdpScalingMode,
    rdpAudio: data.rdpAudio,
    rdpClipboard: data.rdpClipboard,
    rdpLastScalingMode: data.rdpLastScalingMode,
    vncAuth: data.vncAuth,
    vncColorDepth: data.vncColorDepth as ConnectionConfig['vncColorDepth'],
    proxyType: data.proxyType ?? 'none',
    proxyHost: data.proxyHost,
    proxyPort: data.proxyPort ?? 8080,
    proxyUsername: data.proxyUsername,
    proxyPassword: data.proxyPassword,
    tunnelEnabled: data.tunnelEnabled,
    tunnelHost: data.tunnelHost,
    tunnelPort: data.tunnelPort ?? 22,
    tunnelUsername: data.tunnelUsername,
    tunnelAuthMethod: data.tunnelAuthMethod ?? 'password',
    tunnelPassword: data.tunnelPassword,
    tunnelKeyPath: data.tunnelKeyPath,
    tunnelPassphrase: data.tunnelPassphrase,
    compression: data.compression,
    keepAlive: data.keepAlive,
    keepAliveInterval: data.keepAliveInterval,
    serverAliveCountMax: data.serverAliveCountMax,
    x11: data.x11,
    forwardRules: data.forwardRules,
  };
}
