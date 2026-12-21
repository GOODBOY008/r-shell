import i18n from 'i18next';
import { validVncFields } from './connection-format';
import { CREDENTIAL_LINKS, LINK_FIELDS } from './credential-transfer';
import { isMacScreenSharing } from './vnc-auth';

export const CREDENTIALS_KEY = 'r-shell-shared-credentials';
export type CredentialLinks = Partial<Record<keyof typeof CREDENTIAL_LINKS, string>> & { askForPassword?: boolean };

export interface SharedCredential {
  id: string;
  name: string;
  username?: string;
  domain?: string;
  notes?: string;
  /** Machine-sealed, including intentionally empty passwords. */
  password: string;
  updatedAt: string;
}

export function credentialError(key: keyof typeof import('../locales/en.json').sharedCredentials): Error {
  return new Error(i18n.t(`sharedCredentials.${key}` as const));
}

const nonempty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
export function parseCredentials(raw: string | null): SharedCredential[] {
  if (raw === null) return [];
  const ids = new Set<string>();
  let rows: unknown;
  try { rows = JSON.parse(raw); } catch { throw credentialError('corrupt'); }
  if (!Array.isArray(rows)) throw credentialError('corrupt');
  for (const row of rows as SharedCredential[]) {
    if (!row || !nonempty(row.id) || !/^[a-zA-Z0-9_$:.-]{1,128}$/.test(row.id) || ids.has(row.id)
      || !nonempty(row.name) || !nonempty(row.updatedAt)
      || (row.username !== undefined && !nonempty(row.username))
      || (row.domain !== undefined && (!row.username || !nonempty(row.domain)))
      || (row.notes !== undefined && typeof row.notes !== 'string')
      || typeof row.password !== 'string' || !/^v1:[^:]+:[^:]+$/.test(row.password)
      || Object.keys(row).some(k => !['id', 'name', 'username', 'domain', 'notes', 'password', 'updatedAt'].includes(k))) {
      throw credentialError('corrupt');
    }
    ids.add(row.id);
  }
  return rows as SharedCredential[];
}

export function getCredentials(): SharedCredential[] {
  return parseCredentials(localStorage.getItem(CREDENTIALS_KEY));
}

// A damaged vault must not prevent the sidebar from opening for repairs.
// Authentication always uses the strict loader above.
export function displayCredentials(): SharedCredential[] {
  try { return getCredentials(); } catch { return []; }
}

interface Target extends CredentialLinks {
  authMethod?: string;
  passphrase?: string;
  managedKeyId?: string;
  privateKeyPath?: string;
  tunnelAuthMethod?: string;
  tunnelPassphrase?: string;
  tunnelKeyPath?: string;
  tunnelManagedKeyId?: string;
  protocol?: string;
  vncAuth?: string;
  username?: string;
  domain?: string;
  proxyUsername?: string;
  tunnelUsername?: string;
  password?: string;
  vncPassword?: string;
  proxyPassword?: string;
  tunnelPassword?: string;
  sudoPassword?: string;
  jumpHosts?: Target[];
}

/** Keyboard-interactive collects the login factors from the server's prompts.
 * Old/imported records may still carry a password or linked key from a prior
 * method. Drop it before opening the vault or building a native request. */
export function clearInteractiveCredentials(row: Target): void {
  if (row.authMethod === 'keyboard-interactive') {
    delete row.password;
    delete row.credentialId;
    delete row.vncCredentialId;
    delete row.vncPassword;
    delete row.askForPassword;
    delete row.passphrase;
    delete row.privateKeyPath;
    delete row.managedKeyId;
  }
  if (row.tunnelAuthMethod === 'keyboard-interactive') {
    delete row.tunnelPassword;
    delete row.tunnelCredentialId;
    delete row.tunnelPassphrase;
    delete row.tunnelKeyPath;
    delete row.tunnelManagedKeyId;
  }
}

/** Never shadow a reference with an independent secret, even if the caller
 * passes a resolved connection. */
export function stripLinkedSecrets<T extends object>(row: T): T {
  const copy: T & Target = { ...row };
  clearInteractiveCredentials(copy);
  for (const field of LINK_FIELDS) {
    if (copy[field] !== undefined) delete copy[CREDENTIAL_LINKS[field]];
  }
  if (copy.askForPassword || copy.vncCredentialId !== undefined) {
    delete copy.password;
    delete copy.vncPassword;
  }
  if (isMacScreenSharing(copy)) delete copy.vncPassword;
  if (Array.isArray(copy.jumpHosts)) copy.jumpHosts = copy.jumpHosts.map(stripLinkedSecrets);
  return copy;
}

/** Account names on connections are display snapshots. The credential is
 * authoritative for the actual login name and RDP domain. */
export function withCredentialNames<T extends object>(row: T, credentials: SharedCredential[]): T {
  const result: T & Target = { ...row };
  clearInteractiveCredentials(result);
  const account = credentials.find(c => c.id === result.credentialId);
  if (account?.username) {
    result.username = account.username;
    if (result.protocol === 'RDP') result.domain = account.domain;
  }
  const proxy = credentials.find(c => c.id === result.proxyCredentialId);
  if (proxy?.username) result.proxyUsername = proxy.username;
  const tunnel = credentials.find(c => c.id === result.tunnelCredentialId);
  if (tunnel?.username) result.tunnelUsername = tunnel.username;
  if (Array.isArray(result.jumpHosts)) result.jumpHosts = result.jumpHosts.map(h => withCredentialNames(h, credentials));
  return result;
}

export function linkedCredential(row: Target, field: keyof typeof CREDENTIAL_LINKS, credentials: SharedCredential[]): SharedCredential {
  const entry = credentials.find(c => c.id === row[field]);
  if (!entry || (field !== 'sudoCredentialId' && (field === 'vncCredentialId' ? !!entry.username : !entry.username))) {
    throw credentialError('missingSelection');
  }
  return entry;
}

/** Standard VNC takes a password-only reference. A Mac consumes a login
 * account instead, even when the server advertises both authentication types. */
export function validTargetCredentialLinks(row: Target): boolean {
  if (row.askForPassword && (row.credentialId !== undefined || row.vncCredentialId !== undefined)) return false;
  if (row.vncCredentialId !== undefined && row.protocol !== 'VNC') return false;
  return validVncFields(row);
}

/** The VNC client consumes password, not vncPassword. sudo stays sealed
 * until the explicit terminal command. Hops are opened by openConnectionSecrets. */
export async function resolveSharedCredentials(
  row: Target, open: (sealed: string, field: string) => Promise<string>,
): Promise<void> {
  const fields = LINK_FIELDS.filter(field => field !== 'sudoCredentialId' && row[field] !== undefined);
  if (!fields.length) return;
  if (!validTargetCredentialLinks(row)) {
    throw credentialError('missingSelection');
  }
  const credentials = getCredentials();
  const resolved = withCredentialNames(row, credentials);
  for (const field of fields) {
    const entry = linkedCredential(row, field, credentials);
    const target = field === 'vncCredentialId' ? 'password' : CREDENTIAL_LINKS[field];
    try { resolved[target] = await open(entry.password, target); }
    catch { throw credentialError('unavailable'); }
  }
  Object.assign(row, resolved);
}
