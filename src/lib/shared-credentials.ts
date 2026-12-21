import { useMemo, useSyncExternalStore } from 'react';
import { isPasswordSavingAllowed, isSealed, openSecret, sealSecret } from './credential-crypto';
import { getFolderCredential } from './folder-credentials';
import { ConnectionStorageManager, getStorageCorruption, type ConnectionData } from './connection-storage';
import { CREDENTIALS_KEY, credentialError, getCredentials, parseCredentials, stripLinkedSecrets, validTargetCredentialLinks, withCredentialNames, type SharedCredential } from './credential-links';
import { CREDENTIAL_LINKS, LINK_FIELDS } from './credential-transfer';
import { isMacScreenSharing } from './vnc-auth';
import { pruneTmuxPreferences } from './tmux-restore';

export { CREDENTIALS_KEY, getCredentials, parseCredentials, stripLinkedSecrets, withCredentialNames, type SharedCredential };
const CHANGED = 'rshell-shared-credentials-changed';
const CONNECTIONS = 'r-shell-connections';
const PROFILES = 'r-shell-connection-profiles';
type DirectRole = typeof CREDENTIAL_LINKS[keyof typeof CREDENTIAL_LINKS];
export type CredentialRole = DirectRole | 'folder' | `jump:${number}`;
export interface CredentialUsage {
  id: string;
  name: string;
  protocol: string;
  folder?: string;
  profile: boolean;
  role: CredentialRole;
  credentialId?: string;
  username?: string;
  domain?: string;
  hasSecret: boolean;
  host: string;
  port?: number;
}

function subscribe(listener: () => void) {
  window.addEventListener(CHANGED, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(CHANGED, listener);
    window.removeEventListener('storage', listener);
  };
}

function snapshot() {
  try { return localStorage.getItem(CREDENTIALS_KEY); }
  catch { return null; }
}

export function useSharedCredentials(): SharedCredential[] {
  const raw = useSyncExternalStore(subscribe, snapshot);
  return useMemo(() => {
    try { return parseCredentials(raw); } catch { return []; }
  }, [raw]);
}

// Read both indexes strictly. An unreadable owner must never look like zero uses.
function readOwners(key: string): ConnectionData[] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(rows)) throw credentialError('corrupt');
    const seen = new Set<string>();
    for (const row of rows as ConnectionData[]) {
      if (!row || typeof row.id !== 'string' || seen.has(row.id) || typeof row.name !== 'string'
        || (row.jumpHosts !== undefined && (!Array.isArray(row.jumpHosts) || row.jumpHosts.some(h => !h || typeof h !== 'object')))) {
        throw credentialError('corrupt');
      }
      seen.add(row.id);
    }
    return rows as ConnectionData[];
  } catch { throw credentialError('corrupt'); }
}

function usages(row: ConnectionData, profile: boolean): CredentialUsage[] {
  const protocol = profile ? 'SSH' : row.protocol;
  const result: CredentialUsage[] = [];
  const add = (role: CredentialRole, credentialId: string | undefined, secret: string | undefined,
    endpoint: Pick<CredentialUsage, 'host' | 'port' | 'username' | 'domain'> = { host: row.host, port: row.port }) => {
    // Each role targets its own service, even when several share one hostname.
    const { host, port, username, domain } = endpoint;
    result.push({ id: row.id, name: row.name, folder: row.folder, protocol, profile, role, credentialId,
      username, domain, host, port, hasSecret: !credentialId && typeof secret === 'string' });
  };
  const ssh = protocol === 'SSH' || protocol === 'SFTP';
  const mac = !profile && isMacScreenSharing(row);
  if (row.credentialId || ((ssh || protocol === 'RDP' || protocol === 'FTP' || mac) && (row.authMethod ?? 'password') === 'password')) {
    add('password', row.credentialId, row.password, {
      host: row.host, port: row.port, username: row.username, domain: protocol === 'RDP' ? row.domain : undefined,
    });
  }
  if (row.vncCredentialId || (protocol === 'VNC' && !mac)) add('vncPassword', row.vncCredentialId, row.password || row.vncPassword);
  if (row.sudoCredentialId || (!profile && protocol === 'SSH')) add('sudoPassword', row.sudoCredentialId, row.sudoPassword || undefined);
  if (row.proxyCredentialId || ((protocol === 'SSH' || protocol === 'VNC') && row.proxyType && row.proxyType !== 'none')) {
    add('proxyPassword', row.proxyCredentialId, row.proxyPassword || undefined, {
      host: row.proxyHost ?? '', port: row.proxyPort, username: row.proxyUsername,
    });
  }
  if (row.tunnelCredentialId || (ssh && row.tunnelEnabled && (row.tunnelAuthMethod ?? 'password') === 'password' && !row.jumpHosts?.length)) {
    add('tunnelPassword', row.tunnelCredentialId, row.tunnelPassword, {
      host: row.tunnelHost ?? '', port: row.tunnelPort, username: row.tunnelUsername,
    });
  }
  row.jumpHosts?.forEach((hop, index) => {
    if (hop.credentialId || (ssh && hop.authMethod === 'password')) add(`jump:${index}`, hop.credentialId, hop.password, hop);
  });
  return result;
}

export function getCredentialUsages(): CredentialUsage[] {
  const folders = ConnectionStorageManager.getFolders();
  if (getStorageCorruption().folders) throw credentialError('corrupt');
  const credentials = getCredentials();
  const defaults: CredentialUsage[] = [];
  for (const folder of folders) {
    const credentialId = getFolderCredential(folder.id);
    if (!credentialId || !credentials.some(c => c.id === credentialId)) continue;
    defaults.push({ id: folder.id, name: folder.path, protocol: '', host: '', profile: false,
      role: 'folder', credentialId, hasSecret: false });
  }
  return [
    ...defaults,
    ...readOwners(CONNECTIONS).flatMap(row => usages(withCredentialNames(row, credentials), false)),
    ...readOwners(PROFILES).flatMap(row => usages(withCredentialNames(row, credentials), true)),
  ];
}

function findOwner(rows: ConnectionData[], usage: CredentialUsage, credentials = getCredentials()): ConnectionData {
  const row = rows.find(r => r.id === usage.id);
  const current = row && usages(withCredentialNames(row, credentials), usage.profile).find(u => u.role === usage.role);
  if (!row || !current || current.credentialId !== usage.credentialId || current.host !== usage.host || current.port !== usage.port
    || current.username !== usage.username || current.domain !== usage.domain || current.protocol !== usage.protocol) {
    throw credentialError('stale');
  }
  return row;
}

function sourcePassword(source: CredentialUsage): string {
  const row = findOwner(readOwners(source.profile ? PROFILES : CONNECTIONS), source);
  const role = source.role;
  const value = role === 'vncPassword' ? row.password || row.vncPassword
    : role.startsWith('jump:') ? row.jumpHosts?.[Number(role.slice(5))]?.password
    : row[role as DirectRole];
  if (source.credentialId || !source.hasSecret || typeof value !== 'string') throw credentialError('stale');
  return value;
}

function persist(entries: SharedCredential[]) {
  const raw = JSON.stringify(entries);
  parseCredentials(raw);
  localStorage.setItem(CREDENTIALS_KEY, raw);
  window.dispatchEvent(new Event(CHANGED));
  window.dispatchEvent(new Event('rshell-connections-changed'));
}

interface CredentialInput {
  id?: string;
  name: string;
  username?: string;
  domain?: string;
  notes?: string;
  password?: string;
  source?: CredentialUsage;
}

export async function saveCredential(input: CredentialInput): Promise<SharedCredential> {
  if (!isPasswordSavingAllowed()) throw credentialError('disabled');
  const before = localStorage.getItem(CREDENTIALS_KEY);
  const entries = parseCredentials(before);
  const old = entries.find(c => c.id === input.id);
  if (input.id !== undefined && !old) throw credentialError('stale');
  let password = old?.password;
  if (input.source) {
    const source = sourcePassword(input.source);
    try {
      password = await sealSecret(isSealed(source) ? await openSecret(source) : source);
    } catch { throw credentialError('unavailable'); }
    if (sourcePassword(input.source) !== source) throw credentialError('stale');
  } else if (input.password !== undefined) {
    // A typed password resembling v1: ciphertext is still literal user input.
    try { password = await sealSecret(input.password); } catch { throw credentialError('unavailable'); }
  }
  if (!password || !input.name.trim() || (input.username !== undefined && !input.username.trim())
    || (input.domain?.trim() && !input.username)) throw credentialError('invalid');
  if (old && !!old.username !== !!input.username && getCredentialUsages().some(u => u.credentialId === old.id)) {
    throw credentialError('inUse');
  }
  if (localStorage.getItem(CREDENTIALS_KEY) !== before || !isPasswordSavingAllowed()) throw credentialError('stale');
  const entry: SharedCredential = {
    id: old?.id ?? crypto.randomUUID(), name: input.name.trim(), username: input.username?.trim(),
    domain: input.domain?.trim() || undefined, notes: input.notes?.trim() || undefined,
    password, updatedAt: new Date().toISOString(),
  };
  persist(old ? entries.map(c => c === old ? entry : c) : [...entries, entry]);
  // The login account can change without writing any saved connection.
  if (old && old.username !== entry.username) pruneTmuxPreferences(localStorage.getItem(CONNECTIONS));
  return entry;
}

export function deleteCredential(id: string): void {
  const entries = getCredentials();
  if (getCredentialUsages().some(u => u.credentialId === id)) throw credentialError('inUse');
  persist(entries.filter(c => c.id !== id));
}

/** Re-read and validate every selected role before committing a single write. */
export function bindCredential(id: string, selected: CredentialUsage[]): void {
  const credentials = getCredentials();
  const entry = credentials.find(c => c.id === id);
  if (!entry || !selected.length) throw credentialError('missingSelection');
  const rows = readOwners(CONNECTIONS);
  const changes = new Map<string, ConnectionData>();
  for (const usage of selected) {
    const role = usage.role;
    if (usage.profile || role === 'folder' || (role !== 'sudoPassword' && (role === 'vncPassword' ? !!entry.username : !entry.username))) {
      throw credentialError('invalid');
    }
    const original = findOwner(rows, usage, credentials);
    const row = changes.get(original.id) ?? structuredClone(original);
    if (role.startsWith('jump:')) {
      const hop = row.jumpHosts?.[Number(role.slice(5))];
      if (!hop) throw credentialError('stale');
      hop.credentialId = id;
    } else {
      const field = LINK_FIELDS.find(f => CREDENTIAL_LINKS[f] === role);
      if (!field) throw credentialError('invalid');
      row[field] = id;
      if (role === 'password' || role === 'vncPassword') delete row.askForPassword;
      if (!validTargetCredentialLinks(row)) throw credentialError('invalid');
    }
    changes.set(row.id, row);
  }
  ConnectionStorageManager.applyCredentialBindings([...changes.values()].map(c => stripLinkedSecrets(withCredentialNames(c, [entry]))));
}
