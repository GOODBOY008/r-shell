import { isSealed, usedSecretFields, type SecretField } from './credential-crypto';
import { clearInteractiveCredentials } from './credential-links';
import { assertLocalKeyBindings } from './config-sync/key-bindings';
import { type SshExtendedOptions, type SshIdentityRequest, sshIdentityRequest } from './ssh-options';
import { getHostKeyPolicy, type HostKeyPolicy } from './host-key';
import type { X11Config } from './connection-storage';
import { APP_SETTINGS_STORAGE_KEY } from './keyboard-shortcuts';
import i18n from './i18n';
/**
 * Builds the `ssh_connect` and `sftp_connect` invoke request payloads.
 *
 * The connection dialog stores advanced SSH options (compression, keepalive),
 * proxy options, and the SSH tunnel (jump host) on ConnectionConfig /
 * ConnectionData, but the backend only applies them if they are actually sent
 * across IPC. These helpers centralise the mapping so every connect path
 * (dialog, quick connect, restore, duplicate, reconnect) carries the same
 * fields.
 */

/**
 * Connection timeout (seconds) from the Settings "Connection Timeout" slider.
 * `null` when unset or unparsable — the backend then keeps its own default
 * (3 s for SSH, 10 s for standalone SFTP), so only an explicit setting
 * changes today's behaviour.
 */
export function getConnectionTimeoutSetting(): number | null {
  try {
    const raw = localStorage.getItem(APP_SETTINGS_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const value = (parsed as Record<string, unknown>).connectionTimeout;
    // Accept only values within the Settings slider range (5–120); anything
    // else — stale, hand-edited or imported — falls back to the backend
    // default instead of quietly reconfiguring the connector.
    return typeof value === 'number' && Number.isInteger(value) && value >= 5 && value <= 120
      ? value
      : null;
  } catch {
    return null;
  }
}

export interface ProxyConnectSource {
  proxyType?: string;
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  proxyPassword?: string;
}

export interface ProxyConnectFields {
  proxy_type: string;
  proxy_host: string | null;
  proxy_port: number | null;
  proxy_username: string | null;
  proxy_password: string | null;
}

export function buildProxyConnectFields(source: ProxyConnectSource): ProxyConnectFields {
  const proxyType = source.proxyType ?? 'none';
  const proxyEnabled = proxyType !== 'none';
  return {
    proxy_type: proxyType,
    proxy_host: proxyEnabled ? (source.proxyHost || null) : null,
    proxy_port: proxyEnabled ? (source.proxyPort ?? null) : null,
    proxy_username: proxyEnabled ? (source.proxyUsername || null) : null,
    proxy_password: proxyEnabled ? (source.proxyPassword || null) : null,
  };
}

/** Subset of ConnectionConfig / ConnectionData that the SSH connect request needs. */
export interface SshConnectRequestSource extends SshExtendedOptions, ProxyConnectSource {
  protocol?: string;
  host: string;
  port: number;
  username: string;
  authMethod?: string;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  compression?: boolean;
  keepAlive?: boolean;
  keepAliveInterval?: number;
  serverAliveCountMax?: number;
  // SSH tunnel (jump host)
  tunnelEnabled?: boolean;
  tunnelHost?: string;
  tunnelPort?: number;
  tunnelUsername?: string;
  tunnelAuthMethod?: string;
  tunnelPassword?: string;
  tunnelKeyPath?: string;
  tunnelPassphrase?: string;
  // X11 forwarding (always trusted, -Y); absent/undefined => disabled
  x11?: X11Config;
}

export interface SshConnectRequest extends SshIdentityRequest, ProxyConnectFields {
  connection_id: string;
  /** Lease a matching authenticated SSH transport for dashboard channels. */
  reuse_existing?: boolean;
  terminal_only: boolean;
  host: string;
  port: number;
  username: string;
  auth_method: string;
  password: string | null;
  key_path: string | null;
  passphrase: string | null;
  /** See `HostKeyPolicy`; derived from Settings unless overridden for a retry. */
  host_key_policy: HostKeyPolicy;
  require_known_host_key?: boolean;
  /** With `accept-new`: the endpoint (target or jump host) whose changed key the user confirmed. */
  accept_new_for?: { host: string; port: number };
  /** Seconds; `null` keeps the backend default (see `getConnectionTimeoutSetting`). */
  connect_timeout: number | null;
  compression: boolean;
  keepalive_enabled: boolean;
  keepalive_interval: number | null;
  keepalive_max: number | null;
  tunnel_enabled: boolean;
  tunnel_host: string | null;
  tunnel_port: number | null;
  tunnel_username: string | null;
  tunnel_auth_method: string | null;
  tunnel_password: string | null;
  tunnel_key_path: string | null;
  tunnel_passphrase: string | null;
  /** X11 forwarding config; `null` keeps X11 disabled. Always trusted (-Y). */
  x11: X11Config | null;
}

/**
 * A sealed value is storage form, not a secret. `openConnectionSecrets` turns
 * it into one before a connect request is built; anything still sealed means
 * the secret could not be decrypted, so it must never travel as a credential —
 * the server would reject the ciphertext and report a misleading login error.
 */
function openedSecret(value: string | undefined): string | undefined {
  return isSealed(value) ? undefined : value;
}

/** Drop sealed hop secrets so no ciphertext reaches the backend. */
function openedJumpHosts(identity: SshIdentityRequest): SshIdentityRequest {
  if (!identity.jump_hosts) return identity;
  return {
    ...identity,
    jump_hosts: identity.jump_hosts.map((hop) => {
      const opened = { ...hop };
      if (isSealed(opened.password)) delete opened.password;
      if (isSealed(opened.passphrase)) delete opened.passphrase;
      return opened;
    }),
  };
}

/**
 * Credentials this request would send that are still in storage form (`v1:`
 * sealed), i.e. fields `openConnectionSecrets` could not decrypt.
 *
 * A connect flow must ask for the password again instead of dialing: the
 * request builder strips these values, so the server would either receive no
 * credential (a misleading "check your credentials") or, in a build without the
 * strip, the ciphertext as the password.
 *
 * `usedSecretFields` decides which fields the login sends at all, so a stale
 * sealed password on a managed-key login, a passphrase with a managed key or a
 * disabled tunnel's secret is not reported here either.
 */
export function unopenedCredentialFields(source: SshConnectRequestSource): SecretField[] {
  const fields = sealedFieldsOf(source as unknown as Record<string, unknown>);
  for (const hop of source.jumpHosts ?? []) {
    fields.push(...sealedFieldsOf(hop as unknown as Record<string, unknown>));
  }
  return fields;
}

/** Used secret fields of one record that are still sealed. */
function sealedFieldsOf(record: Record<string, unknown>): SecretField[] {
  return usedSecretFields(record).filter((field) => isSealed(record[field]));
}

/**
 * Build the `ssh_connect` request payload from a connection config.
 *
 * Defaults mirror the connection dialog UI: compression and keepalive enabled
 * (60 s interval, 3 max), no proxy, no SSH tunnel. When keepalive, proxy, or
 * tunnel is disabled the corresponding fields are sent as null so the backend
 * disables them.
 */
export function buildSshConnectRequest(
  connectionId: string,
  input: SshConnectRequestSource,
): SshConnectRequest {
  // The IPC request carries no protocol, so reject mismatches before building it.
  if (input.protocol !== undefined && input.protocol !== 'SSH') {
    throw new Error(i18n.t('connectionDialog.sshProtocolMismatch', { protocol: input.protocol }));
  }
  const source = { ...input };
  clearInteractiveCredentials(source);
  assertLocalKeyBindings(source);
  const keepAlive = source.keepAlive !== false;
  const tunnelEnabled = source.tunnelEnabled === true;

  return {
    ...openedJumpHosts(sshIdentityRequest(source)),
    connection_id: connectionId,
    terminal_only: source.terminalOnly === true,
    host: source.host,
    port: source.port || 22,
    username: source.username,
    auth_method: source.authMethod || 'password',
    // Nullish coalescing so an intentionally empty password stays `""` instead
    // of becoming `null` (the backend rejects `null` with "Password required").
    password: openedSecret(source.password) ?? null,
    ...(source.managedKeyId && { managed_key_id: source.managedKeyId }),
    key_path: source.managedKeyId ? null : source.privateKeyPath || null,
    passphrase: source.managedKeyId ? null : openedSecret(source.passphrase) || null,
    host_key_policy: getHostKeyPolicy(),
    require_known_host_key: source.requireKnownHostKey,
    connect_timeout: source.connectTimeout ?? getConnectionTimeoutSetting(),
    compression: source.compression !== false,
    keepalive_enabled: keepAlive,
    keepalive_interval: keepAlive ? (source.keepAliveInterval ?? 60) : null,
    keepalive_max: keepAlive ? (source.serverAliveCountMax ?? 3) : null,
    ...buildProxyConnectFields(source),
    tunnel_enabled: tunnelEnabled,
    tunnel_host: tunnelEnabled ? (source.tunnelHost || null) : null,
    tunnel_port: tunnelEnabled ? (source.tunnelPort ?? null) : null,
    tunnel_username: tunnelEnabled ? (source.tunnelUsername || null) : null,
    tunnel_auth_method: tunnelEnabled ? (source.tunnelAuthMethod || 'password') : null,
    tunnel_password: tunnelEnabled ? openedSecret(source.tunnelPassword) || null : null,
    ...(tunnelEnabled && source.tunnelManagedKeyId && { tunnel_managed_key_id: source.tunnelManagedKeyId }),
    tunnel_key_path: tunnelEnabled && !source.tunnelManagedKeyId ? (source.tunnelKeyPath || null) : null,
    tunnel_passphrase: tunnelEnabled && !source.tunnelManagedKeyId ? openedSecret(source.tunnelPassphrase) || null : null,
    x11: source.x11 ?? null,
  };
}

/** Subset of ConnectionConfig / ConnectionData that the SFTP connect request needs. */
export interface SftpConnectRequestSource extends SshExtendedOptions {
  compression?: boolean;
  keepAlive?: boolean;
  keepAliveInterval?: number;
  serverAliveCountMax?: number;
  host: string;
  port: number;
  username: string;
  authMethod?: string;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  // SSH tunnel (jump host)
  tunnelEnabled?: boolean;
  tunnelHost?: string;
  tunnelPort?: number;
  tunnelUsername?: string;
  tunnelAuthMethod?: string;
  tunnelPassword?: string;
  tunnelKeyPath?: string;
  tunnelPassphrase?: string;
}

export interface SftpConnectRequest extends SshIdentityRequest {
  compression?: boolean;
  keepalive_enabled?: boolean;
  keepalive_interval?: number;
  keepalive_max?: number;
  accept_new_for?: { host: string; port: number };
  connection_id: string;
  host: string;
  port: number;
  username: string;
  auth_method: string;
  password: string | null;
  key_path: string | null;
  passphrase: string | null;
  /** Same policy as SSH sessions; derived from the Settings switch. */
  host_key_policy: HostKeyPolicy;
  require_known_host_key?: boolean;
  /** Seconds; `null` keeps the backend default (see `getConnectionTimeoutSetting`). */
  connect_timeout: number | null;
  tunnel_enabled: boolean;
  tunnel_host: string | null;
  tunnel_port: number | null;
  tunnel_username: string | null;
  tunnel_auth_method: string | null;
  tunnel_password: string | null;
  tunnel_key_path: string | null;
  tunnel_passphrase: string | null;
}

/**
 * Build the `sftp_connect` request payload from a connection config.
 *
 * The standalone SFTP (file browser) connection carries its own tunnel fields
 * so the file browser connects through the same jump host as the terminal.
 */
export function buildSftpConnectRequest(
  connectionId: string,
  input: SftpConnectRequestSource,
): SftpConnectRequest {
  const source = { ...input };
  clearInteractiveCredentials(source);
  assertLocalKeyBindings(source);
  const tunnelEnabled = source.tunnelEnabled === true;

  return {
    ...openedJumpHosts(sshIdentityRequest(source)),
    compression: source.compression,
    keepalive_enabled: source.keepAlive,
    keepalive_interval: source.keepAliveInterval,
    keepalive_max: source.serverAliveCountMax,
    connection_id: connectionId,
    host: source.host,
    port: source.port || 22,
    username: source.username,
    auth_method: source.authMethod || 'password',
    password: source.authMethod === 'keyboard-interactive' ? null : openedSecret(source.password) || '',
    ...(source.managedKeyId && { managed_key_id: source.managedKeyId }),
    key_path: source.managedKeyId ? null : source.privateKeyPath || null,
    passphrase: source.managedKeyId ? null : openedSecret(source.passphrase) || null,
    host_key_policy: getHostKeyPolicy(),
    require_known_host_key: source.requireKnownHostKey,
    connect_timeout: source.connectTimeout ?? getConnectionTimeoutSetting(),
    tunnel_enabled: tunnelEnabled,
    tunnel_host: tunnelEnabled ? (source.tunnelHost || null) : null,
    tunnel_port: tunnelEnabled ? (source.tunnelPort ?? null) : null,
    tunnel_username: tunnelEnabled ? (source.tunnelUsername || null) : null,
    tunnel_auth_method: tunnelEnabled ? (source.tunnelAuthMethod || 'password') : null,
    tunnel_password: tunnelEnabled ? openedSecret(source.tunnelPassword) || null : null,
    ...(tunnelEnabled && source.tunnelManagedKeyId && { tunnel_managed_key_id: source.tunnelManagedKeyId }),
    tunnel_key_path: tunnelEnabled && !source.tunnelManagedKeyId ? (source.tunnelKeyPath || null) : null,
    tunnel_passphrase: tunnelEnabled && !source.tunnelManagedKeyId ? openedSecret(source.tunnelPassphrase) || null : null,
  };
}
