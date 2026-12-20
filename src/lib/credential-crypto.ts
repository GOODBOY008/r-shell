import { clearInteractiveCredentials, resolveSharedCredentials } from './credential-links';
import type { SshJumpHost } from './ssh-options';
import { APP_SETTINGS_STORAGE_KEY } from './keyboard-shortcut-model';
import i18n from './i18n';
import { notify } from './notifications';
/**
 * Credential encryption for locally stored connection secrets.
 *
 * Secrets (SSH passwords, key passphrases, proxy/VNC passwords, the sudo
 * password) are encrypted
 * with AES-256-GCM on the Rust side using an app master key that lives in the
 * OS keychain (created on first use, one keychain entry for the whole app).
 * Dev/e2e builds never touch the keychain — every rebuild changes the ad-hoc
 * code signature and macOS would re-prompt, stalling unattended automation —
 * so `master_key()` keeps the key in `dev-master-key.dat` under the app-data
 * dir instead (`RSHELL_DISABLE_KEYCHAIN=1` forces this in packaged builds).
 * Only the ciphertext is ever persisted to localStorage — plaintext secrets
 * exist in memory transiently at connect time.
 *
 * Sealed format: `v1:<base64 nonce>:<base64 ciphertext>` (produced by the
 * `credential_seal` Tauri command; `credential_open` reverses it).
 */
import { invoke } from '@tauri-apps/api/core';

/** Only an explicit false in Security settings disables saving new credentials. */
export function isPasswordSavingAllowed(): boolean {
  try {
    const raw = localStorage.getItem(APP_SETTINGS_STORAGE_KEY);
    if (!raw) return true;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return true;
    return (parsed as Record<string, unknown>).allowPasswordSaving !== false;
  } catch {
    return true;
  }
}

/** Secret field names on a connection object that are encrypted at rest. */
export const SECRET_FIELDS = [
  'password',
  'passphrase',
  'proxyPassword',
  'vncPassword',
  'tunnelPassword',
  'tunnelPassphrase',
  'sudoPassword',
] as const;

export type SecretField = (typeof SECRET_FIELDS)[number];

export type SecretValues = Partial<Record<SecretField, string>>;

/** Connection secrets, with jump-host entries kept in route order. */
export type ConnectionSecrets = SecretValues & { jumpHosts?: SecretValues[] };

/**
 * Secrets a connect request carries. The sudo password is typed into the
 * terminal on demand, so connect flows leave it sealed: the record they
 * decrypt is also what the edit dialog gets after a failed connect, and a
 * plaintext value there would be written back and then stripped as such.
 */
export const CONNECT_SECRET_FIELDS: readonly SecretField[] = SECRET_FIELDS.filter(
  (f) => f !== 'sudoPassword'
);

/** True when the value is an encrypted-at-rest secret (v1 sealed format). */
export function isSealed(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('v1:') && value.split(':').length === 3;
}

/** True when the value is legacy plaintext (anything non-empty that is not sealed). */
export function isLegacyPlaintext(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !isSealed(value);
}

/** Encrypt a plaintext secret for storage. */
export async function sealSecret(plaintext: string): Promise<string> {
  return invoke<string>('credential_seal', { secret: plaintext });
}

/** Decrypt a stored secret back to plaintext (connect time only). */
export async function openSecret(sealed: string): Promise<string> {
  return invoke<string>('credential_open', { sealed });
}

/**
 * Encrypt every legacy-plaintext secret on a connection object in place.
 * Returns true when at least one field was migrated.
 */
export async function sealLegacySecrets(
  connection: Record<string, unknown> & { id: string }
): Promise<boolean> {
  let migrated = false;
  for (const field of SECRET_FIELDS) {
    const value = connection[field];
    if (isLegacyPlaintext(value)) {
      connection[field] = await sealSecret(value);
      migrated = true;
    }
  }
  if (Array.isArray(connection.jumpHosts)) {
    for (const hop of connection.jumpHosts as Record<string, unknown>[]) {
      if (await sealLegacySecrets(hop as Record<string, unknown> & { id: string })) migrated = true;
    }
  }
  return migrated;
}

/** Text field of a loosely typed stored record. */
function text(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  return typeof value === 'string' ? value : '';
}

/**
 * Secret fields a login built from this record will actually send.
 *
 * A stored field the request builders never read must not decide whether the
 * connection can be used: switching auth method or key source leaves values
 * behind in storage (a sealed password from an old password login, a
 * passphrase after moving to a managed key, a tunnel secret after disabling
 * the tunnel) and the editor renders no field for them, so the user has no way
 * to clear them. The rules mirror `buildSshConnectRequest` /
 * `buildSftpConnectRequest` / the desktop request:
 *
 * - `password` is the first factor of a password (or `auto`) login. Public-key
 *   auth ignores it and keyboard-interactive clears it before the request.
 * - `passphrase` unlocks a private-key file; a managed key holds the secret in
 *   the keychain and the request drops the passphrase.
 * - proxy and tunnel secrets are only sent while that route is configured, and
 *   the tunnel passphrase is dropped for a tunnel managed key.
 * - `vncPassword` is the legacy VNC password field: records saved before VNC
 *   used the shared `password` field keep the secret there and leave
 *   `password` empty. Ignoring it would dial with no password at all, while the
 *   editor renders a password field for a VNC connection. Mac screen sharing
 *   is the exception: it logs in with an account, and `credential-links.ts`
 *   strips `vncPassword` for it.
 *
 * sudoPassword is absent: it is typed into the terminal on demand.
 */
export function usedSecretFields(record: Record<string, unknown>): SecretField[] {
  const authMethod = text(record, 'authMethod') || 'password';
  const tunnelAuthMethod = text(record, 'tunnelAuthMethod') || 'password';
  const fields: SecretField[] = [];
  if (authMethod === 'password' || authMethod === 'auto') fields.push('password');
  if ((authMethod === 'publickey' || authMethod === 'auto') && !record.managedKeyId) {
    fields.push('passphrase');
  }
  const proxyType = text(record, 'proxyType');
  if (proxyType && proxyType !== 'none') fields.push('proxyPassword');
  if (text(record, 'protocol') === 'VNC' && text(record, 'vncAuth') !== 'macos') {
    fields.push('vncPassword');
  }
  if (record.tunnelEnabled === true) {
    if (tunnelAuthMethod === 'password' || tunnelAuthMethod === 'auto') fields.push('tunnelPassword');
    if ((tunnelAuthMethod === 'publickey' || tunnelAuthMethod === 'auto') && !record.tunnelManagedKeyId) {
      fields.push('tunnelPassphrase');
    }
  }
  return fields;
}

/**
 * Secrets whose stored value could not be decrypted this session, keyed by
 * connection and field. The failure is reported to the user once; a second
 * restore attempt must not stack an identical notification.
 */
const reportedUnreadableSecrets = new Set<string>();

/**
 * Tell the user a stored secret is unusable, once per connection and field.
 *
 * `owner` is the saved connection, not the record being opened: jump hosts
 * carry neither an id nor a name, and reporting from a hop without the owner
 * would produce one nameless toast for every connection that shares it.
 */
function reportUnreadableSecret(
  owner: Record<string, unknown>, field: SecretField, notifyUser: boolean,
): void {
  if (!notifyUser) return;
  const name = text(owner, 'name').trim();
  const key = `${text(owner, 'id') || name}:${field}`;
  if (reportedUnreadableSecrets.has(key)) return;
  reportedUnreadableSecrets.add(key);
  notify.error(i18n.t('sharedCredentials.unreadableSecret'), name ? { description: name } : undefined);
}

/**
 * A stored secret that could not be decrypted. Its message is the user-facing
 * "enter the password again" prompt, so callers do not wrap it in a generic
 * "credentials" error or repeat it as a second notification.
 */
export class UnreadableSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnreadableSecretError';
  }
}

export interface OpenSecretsOptions {
  /**
   * Report an unreadable secret as a notification. False for an unattended
   * restore: the caller summarizes the launch instead of raising one toast per
   * stored connection that needs a password typed again.
   */
  notify?: boolean;
}

/**
 * Decrypt the connect-time secret fields on a connection object in place, so
 * the values can be used to build a connect request.
 *
 * A sealed field that fails to decrypt is *not* a credential: the ciphertext
 * would be sent as the password and the server would reject it with a generic
 * "check your credentials" error. Every field the login will send therefore
 * fails closed — the same path as a missing or unusable linked credential — so
 * the connect flow asks for the password again and reports why. On failure the
 * caller's record keeps its sealed values (it is not a plaintext leak).
 *
 * A field this login will not send (see `usedSecretFields`) is only warned
 * about and stays sealed: the request builders drop it, so an old method's
 * residue can no longer block a connection the user fixed in the editor.
 */
export async function openConnectionSecrets(
  connection: Record<string, unknown>,
  options: OpenSecretsOptions = {},
): Promise<void> {
  await openSecrets(connection, connection, options.notify !== false);
}

/**
 * `owner` is the saved connection that owns `connection`: a jump host has no
 * id or name of its own, so a failure there is reported against the connection
 * the user can actually repair.
 */
async function openSecrets(
  connection: Record<string, unknown>,
  owner: Record<string, unknown>,
  notifyUser: boolean,
): Promise<void> {
  clearInteractiveCredentials(connection);
  if (Array.isArray(connection.jumpHosts)) {
    const hops = (connection.jumpHosts as Record<string, unknown>[]).map((h) => ({ ...h }));
    for (const hop of hops) await openSecrets(hop, owner, notifyUser);
    connection.jumpHosts = hops;
  }
  const used = usedSecretFields(connection);
  for (const field of CONNECT_SECRET_FIELDS) {
    if ((field === 'password' && (connection.credentialId || connection.vncCredentialId))
      || (field === 'proxyPassword' && connection.proxyCredentialId)
      || (field === 'tunnelPassword' && connection.tunnelCredentialId)) continue;
    const value = connection[field];
    if (isSealed(value)) {
      try {
        connection[field] = await openSecret(value);
      } catch (error) {
        if (!used.includes(field)) {
          // Left in storage form on purpose: it is not part of this login, and
          // a later edit that switches back to it must find the value intact.
          console.warn(`[Credential] Failed to decrypt unused ${field}; keeping it sealed:`, error);
          continue;
        }
        console.error(`[Credential] Failed to decrypt ${field}; treating the credential as unavailable:`, error);
        reportUnreadableSecret(owner, field, notifyUser);
        throw new UnreadableSecretError(i18n.t('sharedCredentials.unreadableSecret'));
      }
    }
  }
  await resolveSharedCredentials(connection, openSecret);
}

/**
 * True when the value is a passphrase-protected backup block
 * (`b1:<salt>:<nonce>:<ciphertext>`, produced by the `backup_seal` command).
 */
export function isBackupSealed(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('b1:') && value.split(':').length === 4;
}

/** Encrypt text under a passphrase so it can travel in a config export. */
export async function sealForBackup(passphrase: string, plaintext: string): Promise<string> {
  return invoke<string>('backup_seal', { passphrase, secret: plaintext });
}

/** Decrypt a `b1:` block; rejects on a wrong passphrase or damaged data. */
export async function openFromBackup(passphrase: string, sealed: string): Promise<string> {
  return invoke<string>('backup_open', { passphrase, sealed });
}

/** Export strips credentials recursively, including ciphertext bound to this machine. */
export function withoutSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withoutSecrets) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !SECRET_FIELDS.includes(key as SecretField))
      .map(([key, nested]) => [key, withoutSecrets(nested)])
  ) as T;
}

export async function sealJumpHosts(
  hops: SshJumpHost[] | undefined,
  previous: SshJumpHost[] | undefined,
  allowed: boolean
): Promise<SshJumpHost[] | undefined> {
  if (!hops) return undefined;
  return Promise.all(
    hops.map(async (hop) => {
      const saved = previous?.find(
        (h) => h.host === hop.host && h.port === hop.port && h.username === hop.username
      );
      const result = { ...hop };
      for (const field of ['password', 'passphrase'] as const) {
        if (field === 'password' && hop.credentialId) {
          delete result.password;
          continue;
        }
        if (field === 'passphrase' && hop.managedKeyId) {
          delete result.passphrase;
          continue;
        }
        const typed = hop[field];
        if (!allowed) result[field] = saved?.[field];
        else if (!typed)
          result[field] =
            saved?.[field] ??
            (field === 'password' && hop.authMethod === 'password' ? '' : undefined);
        else result[field] = isSealed(typed) ? typed : await sealSecret(typed);
      }
      return result;
    })
  );
}
