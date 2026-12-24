import { forwardingRouteKey, savedForwardingRoute } from './ssh-route';
import { pruneTmuxPreference, pruneTmuxPreferences, readTmuxPreference, TMUX_RESTORE_PREFIX } from './tmux-restore';
import { allowsBackgroundLogin } from './login-policy';
import { normalizeWebConnection, rejectWebData, webOrigin, type WebConfig } from './web-connection';
import { requireImportConsent, type ConfirmLoginPolicy } from './login-policy-review';
import { CURRENT_CONNECTION_VERSION, isConnectionVersion, minimumConnectionVersion, validateArchivedPolicy, validateArchivedVnc } from './connection-format';
import { credentialError, displayCredentials, stripLinkedSecrets, withCredentialNames } from './credential-links';
import { removeFolderCredentials } from './folder-credentials';
import { transferLinks } from './credential-transfer';
import { mergeSshImport, SshImportError, type SshImportPreview, type ImportSelection } from './ssh-config-import';
import type { SshExtendedOptions } from '@/lib/ssh-options';
import type { ForwardRule } from './port-forwarding';
import { normalizeRdpScalingPreference, type DesktopScalingMode, type RdpScalingPreference } from './desktop-utils';
import { isStreamProtocol } from './protocol-config';
import { isMacScreenSharing, validMacCredential } from './vnc-auth';
/**
 * Connection Storage Management
 * Handles saving, loading, and managing SSH connections with hierarchical organization
 */
import { SECRET_FIELDS, isSealed, withoutSecrets, type ConnectionSecrets } from './credential-crypto';

/**
 * X11 forwarding options for an SSH connection. Mirrors the Rust-side
 * `X11Config` and the `ConnectionConfig.x11` shape in connection-dialog.tsx.
 *
 * Forwarding is always trusted (-Y): the real local xauth cookie is passed.
 * Untrusted mode was removed because the fake cookie it requires is rejected
 * by standard local X servers (XQuartz, native Linux Xorg, Xwayland),
 * causing forwarded X clients to disconnect immediately.
 */
export interface X11Config {
  enabled: boolean;
  /** DISPLAY override; undefined => auto-detect from `$DISPLAY`. */
  display?: string;
}

export interface ConnectionData extends SshExtendedOptions {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  protocol: string;
  /** WEB destinations open outside the native session manager. */
  web?: WebConfig;
  serialDevice?: string;
  baudRate?: number;
  folder?: string; // Path to parent folder (e.g., 'All Connections/Work')
  profileId?: string; // Link to connection profile if created from one
  createdAt: string;
  lastConnected?: string;
  favorite?: boolean;
  color?: string;
  tags?: string[];
  description?: string;
  /** Free text kept for the host; plain, travels with exports and imports. */
  notes?: string;
  // Authentication details
  authMethod?: 'password' | 'publickey' | 'auto' | 'keyboard-interactive' | 'anonymous';
  password?: string; // Independent password, sealed at rest. Absent for linked logins.
  privateKeyPath?: string;
  passphrase?: string;
  /** Typed into the terminal on request (right-click menu); sealed at rest. */
  sudoPassword?: string;
  // FTP-specific
  ftpsEnabled?: boolean;
  /** Verify the FTPS certificate; treated as true when absent. */
  ftpsVerifyCert?: boolean;
  // Proxy
  proxyType?: 'none' | 'http' | 'socks4' | 'socks5';
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  proxyPassword?: string;
  // SSH tunnel (jump host)
  tunnelEnabled?: boolean;
  tunnelHost?: string;
  tunnelPort?: number;
  tunnelUsername?: string;
  tunnelAuthMethod?: 'password' | 'publickey' | 'keyboard-interactive';
  tunnelPassword?: string;
  tunnelKeyPath?: string;
  tunnelPassphrase?: string;
  // RDP-specific
  domain?: string;
  rdpResolution?: string;
  rdpScalingMode?: RdpScalingPreference;
  /** Play remote audio locally. Off unless explicitly enabled. */
  rdpAudio?: boolean;
  /** Local opt-in to clipboard sharing with this RDP host. */
  rdpClipboard?: boolean;
  /** The most recent toolbar selection in Remember Last Used mode. */
  rdpLastScalingMode?: DesktopScalingMode;
  // VNC-specific
  vncAuth?: 'macos';
  vncColorDepth?: string;
  vncPassword?: string;
  // SSH-specific advanced options
  compression?: boolean;
  keepAlive?: boolean;
  keepAliveInterval?: number;
  serverAliveCountMax?: number;
  /** SSH X11 forwarding options. Absent => X11 disabled. */
  x11?: X11Config;
  /** Explicit preferences only. Listener state and ownership live in Rust. */
  forwardRules?: ForwardRule[];
  // Ordering
  sortOrder?: number;
}

export interface ConnectionFolder {
  id: string;
  name: string;
  path: string; // Full path (e.g., 'All Connections/Work/Production')
  parentPath?: string; // Parent folder path
  createdAt: string;
  sortOrder?: number;
}

export function connectionHasCredentials(data: ConnectionData): boolean {
  if (data.protocol === 'WEB') return false;
  if (isStreamProtocol(data.protocol)) return true;
  if (data.askForPassword && data.authMethod !== 'keyboard-interactive') return false;
  const authMethod = data.authMethod || 'password';

  // Before unlocking the vault, an account reference or sealed password
  // suffices. The desktop request also validates the resolved credentials.
  if (isMacScreenSharing(data)) {
    return !!data.credentialId || (validMacCredential(data.username) && !!data.username.trim()
      && (isSealed(data.password) || validMacCredential(data.password)));
  }
  // RDP and standard VNC may connect without stored credentials.
  if (data.protocol === 'RDP' || data.protocol === 'VNC') {
    return true;
  }

  // File browsers (SFTP/FTP) support anonymous auth.
  const isFileBrowser = data.protocol === 'SFTP' || data.protocol === 'FTP';
  if (isFileBrowser && authMethod === 'anonymous') {
    return true;
  }

  // Password auth: a present password field counts as a credential even when
  // blank — hosts that allow passwordless login (PermitEmptyPasswords or the
  // SSH "none" method) store an empty string. An *absent* field (undefined or
  // null in hand-edited or imported records) is unconfigured: connecting would
  // serialize it to null and the backend would reject it outright.
  if (authMethod === 'password') {
    return data.password != null || !!data.credentialId;
  }

  // Keyboard-interactive asks every factor at connect time (a bastion's
  // password and one-time code), so the record is complete without secrets.
  if (authMethod === 'keyboard-interactive') {
    return true;
  }

  // Public-key auth can fall back to the user's default SSH key.
  return authMethod === 'publickey' || authMethod === 'auto';
}

/**
 * Whether a tab can come back on its own at startup.
 *
 * Keyboard-interactive logins are complete credentials-wise, but they need a
 * one-time code typed by the user, so an unattended restore would sit on a
 * prompt nobody is looking at. Those tabs restore to a placeholder instead.
 */
export function connectionRestoresUnattended(data: ConnectionData): boolean {
  if (isStreamProtocol(data.protocol)) return true;
  return connectionHasCredentials(data) && allowsBackgroundLogin(data);
}

const CONNECTIONS_STORAGE_KEY = 'r-shell-connections';
const FOLDERS_STORAGE_KEY = 'r-shell-connection-folders';

/**
 * Storage keys whose current value could not be parsed. A failed parse makes
 * the UI see an empty list, so the next write would otherwise replace the
 * user's data — still often recoverable by hand — with that empty list. Once a
 * key has been read and found corrupt it is listed here and every write to it
 * is refused, so the original value survives; a later successful read (after
 * the value is repaired) clears the flag again.
 *
 * The guard is therefore read-triggered: callers that write without reading
 * first (import, migration) must read the store explicitly before writing.
 */
const corruptedKeys = new Set<string>();

/** Whether an identical backup of `sanitized` already exists for `key`. */
function hasIdenticalBackup(key: string, sanitized: string): boolean {
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const candidate = localStorage.key(i);
      if (
        candidate?.startsWith(`${key}.corrupt.`) &&
        localStorage.getItem(candidate) === sanitized
      ) {
        return true;
      }
    }
  } catch {
    // Storage unavailable: let the write report the error.
  }
  return false;
}

/**
 * Strip unencrypted secrets from a copy before it becomes a long-lived backup.
 * The live value can be a migrated legacy record set that still holds
 * plaintext credentials; the backup must not extend their lifetime.
 */
function sanitizeForBackup(raw: string): string | null {
  try {
    return JSON.stringify(stripSecretsDeep(JSON.parse(raw) as unknown));
  } catch {
    // Malformed JSON may still contain plaintext credentials. Leave the live
    // value intact for recovery, without creating an unsanitized second copy.
    return null;
  }
}

/**
 * Recursively remove unencrypted secret fields from a parsed value, whatever
 * its shape (array, single record, or a nested wrapper). Unlike
 * `stripUnencryptedSecrets` this ignores `sealFailedIds`: a backup is never the
 * place to keep a plaintext fallback alive.
 */
function stripSecretsDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecretsDeep);
  if (value === null || typeof value !== 'object') return value;

  const clone: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const field of SECRET_FIELDS) {
    const current = clone[field];
    // Keep an empty string (a valid "no password" value) and sealed values;
    // drop anything else, whatever its type — malformed stores may hold
    // numbers or objects in these fields.
    const isEmptyOrSealed =
      typeof current === 'string' && (current.length === 0 || isSealed(current));
    if (current !== undefined && current !== null && !isEmptyOrSealed) {
      delete clone[field];
    }
  }
  for (const [nestedKey, nestedValue] of Object.entries(clone)) {
    clone[nestedKey] = stripSecretsDeep(nestedValue);
  }
  return clone;
}

function backupCorruptValue(key: string, raw: string): void {
  const sanitized = sanitizeForBackup(raw);
  if (sanitized === null) return;
  // Reloads must not pile up copies (and eat the quota) of the same value. A
  // different corrupt value still gets its own backup.
  if (hasIdenticalBackup(key, sanitized)) return;
  try {
    let backupKey = `${key}.corrupt.${Date.now()}`;
    // Same-millisecond writes of different values must not overwrite each other.
    for (let suffix = 1; localStorage.getItem(backupKey) !== null; suffix += 1) {
      backupKey = `${key}.corrupt.${Date.now()}-${suffix}`;
    }
    localStorage.setItem(backupKey, sanitized);
  } catch (error) {
    console.error(`[storage] Could not back up corrupt '${key}':`, error);
  }
}

function removeCorruptBackups(key: string): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const candidate = localStorage.key(i);
      if (candidate?.startsWith(`${key}.corrupt.`)) localStorage.removeItem(candidate);
    }
  } catch {
    // Nothing to clean up when storage is unavailable.
  }
}

/**
 * Read and validate a JSON array. A corrupt or non-array value is reported as
 * empty for rendering, but the key is marked so no write can replace it.
 */
function readStoredArray<T>(key: string, label: string): T[] {
  let stored: string | null;
  try {
    stored = localStorage.getItem(key);
  } catch (error) {
    // Storage is unavailable (e.g. disabled in the webview). Treat it as
    // read-only — there is nothing to back up.
    corruptedKeys.add(key);
    console.error(`[storage] ${label} is unavailable:`, error);
    return [];
  }
  if (!stored) {
    corruptedKeys.delete(key);
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) {
      throw new Error(`expected an array, got ${parsed === null ? 'null' : typeof parsed}`);
    }
    corruptedKeys.delete(key);
    return parsed as T[];
  } catch (error) {
    if (!corruptedKeys.has(key)) {
      corruptedKeys.add(key);
      backupCorruptValue(key, stored);
      console.error(
        `[storage] ${label} could not be parsed; preserving the stored value and refusing writes until it is repaired:`,
        error,
      );
    }
    return [];
  }
}

/** Single guarded write path for the connections and folders arrays. */
function writeStoredArray<T>(key: string, value: T[]): boolean {
  if (corruptedKeys.has(key)) {
    console.error(`[storage] Refusing to overwrite corrupt '${key}'`);
    return false;
  }
  localStorage.setItem(key, JSON.stringify(value));
  return true;
}

/**
 * Stores that the last read found unreadable and that are therefore marked
 * read-only. A store that has not been read yet reports `false`.
 */
export function getStorageCorruption(): { connections: boolean; folders: boolean } {
  return {
    connections: corruptedKeys.has(CONNECTIONS_STORAGE_KEY),
    folders: corruptedKeys.has(FOLDERS_STORAGE_KEY),
  };
}

/** Test-only: clear the corruption flags between cases. */
export function resetStorageCorruptionForTests(): void {
  corruptedKeys.clear();
}

// Legacy keys for migration
const LEGACY_SESSIONS_STORAGE_KEY = 'r-shell-sessions';
const LEGACY_FOLDERS_STORAGE_KEY = 'r-shell-session-folders';

/**
 * Secret fields that must never be persisted as plaintext. Values in `v1:`
 * sealed format (encrypted via the Rust credential_seal command) are fine;
 * anything else non-empty is legacy plaintext and is stripped before writing.
 */

/**
 * Connections whose legacy plaintext secrets failed to seal (e.g. the OS
 * keychain was unavailable). Their plaintext is the only surviving copy, so
 * persistence must not strip it until sealing succeeds — otherwise any
 * unrelated write (updateLastConnected, a folder move) would destroy it.
 * Rewritten by `markSealFailed` / `clearSealFailed`.
 */
const sealFailedIds = new Set<string>();

/** Mark a connection's plaintext as "do not strip until sealed". */
export function markSealFailed(connectionId: string): void {
  sealFailedIds.add(connectionId);
}

/** Remove the protection once the connection's secrets are sealed. */
export function clearSealFailed(connectionId: string): void {
  sealFailedIds.delete(connectionId);
}

function stripUnencryptedSecrets(connection: ConnectionData): ConnectionData {
  if (connection.id !== undefined && sealFailedIds.has(connection.id)) return { ...connection };
  return stripSecretsDeep(connection) as ConnectionData;
}

/**
 * Single write path for the connections array: strips any unencrypted secret
 * before it can reach localStorage. Sealed (encrypted) values pass through.
 */
function persistConnections(connections: ConnectionData[]): void {
  writeStoredArray(CONNECTIONS_STORAGE_KEY, connections.map(row => stripUnencryptedSecrets(stripLinkedSecrets(row))));
  window.dispatchEvent(new Event('rshell-connections-changed'));
}

export { forwardingRouteKey, savedForwardingRoute, type ForwardRoute } from './ssh-route';

function sameForwardingRoute(previous: ConnectionData, next: ConnectionData): boolean {
  const before = savedForwardingRoute(previous);
  const after = savedForwardingRoute(next);
  return !!before && !!after && forwardingRouteKey(before) === forwardingRouteKey(after);
}

// Stored JSON is untyped. Project only definition fields, and never coerce a
// string such as "false" to an instruction to start a listener.
function readForwardRules(value: unknown): ForwardRule[] {
  if (!Array.isArray(value)) return [];
  const rules: ForwardRule[] = [];
  const seen = new Set<string>();
  const port = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 65535;
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object') continue;
    const { ruleId, kind, name, bindAddress, bindPort, targetHost, targetPort, startOnConnect } = item as Partial<ForwardRule>;
    if (typeof ruleId !== 'string' || !ruleId || seen.has(ruleId) ||
        typeof name !== 'string' || typeof bindAddress !== 'string' || !bindAddress || !port(bindPort) ||
        (kind !== 'local' && kind !== 'remote' && kind !== 'dynamic')) continue;
    const rule: ForwardRule = { ruleId, name, kind, bindAddress, bindPort, startOnConnect: startOnConnect === true };
    if (kind !== 'dynamic') {
      if (typeof targetHost !== 'string' || !targetHost || !port(targetPort)) continue;
      rule.targetHost = targetHost;
      rule.targetPort = targetPort;
    }
    seen.add(ruleId);
    rules.push(rule);
  }
  return rules;
}

type ConnectionArchive = { connections: ConnectionData[]; folders?: ConnectionFolder[] };

function checkedConnection(row: ConnectionData, version = CURRENT_CONNECTION_VERSION): ConnectionData {
  validateArchivedPolicy(row, version);
  validateArchivedVnc(row, version);
  if (row.protocol === 'WEB') return normalizeWebConnection(row);
  rejectWebData(row);
  return row;
}

// Older importers accept any top-level connections array. Wrap records
// whose destinations or preferences they cannot safely interpret.
export function serializeConnections(payload: ConnectionArchive): string {
  const connections = payload.connections.map(row => {
    const { rdpClipboard: _clipboard, ...checked } = checkedConnection(row);
    if (checked.protocol === 'WEB') delete checked.lastConnected;
    return checked;
  });
  const data = { ...payload, connections };
  const version = connections.reduce((max, row) => Math.max(max, minimumConnectionVersion(row)), 1);
  return JSON.stringify(version > 1
    ? { kind: 'r-shell-connections', version, configuration: data } : data, null, 2);
}

function parseConnections(json: string): ConnectionArchive {
  const bundle = JSON.parse(json) as Partial<ConnectionArchive> & {
    kind?: string; version?: number; configuration?: ConnectionArchive;
  };
  const current = bundle?.kind === 'r-shell-connections' && isConnectionVersion(bundle.version) && bundle.version >= 4
    && !('connections' in bundle);
  const payload = current ? bundle.configuration : bundle;
  if (!Array.isArray(payload?.connections) || (!current && (
    bundle.kind !== undefined || bundle.version !== undefined || payload.connections.some(c => c.protocol === 'WEB')
  ))) throw new Error('Invalid connection archive');
  return { ...payload, connections: payload.connections.map(row => checkedConnection(row, bundle.version ?? 1)) };
}

export class ConnectionStorageManager {
  static applyCredentialBindings(updates: ConnectionData[]): void {
    const rows = this.getConnections();
    for (const update of updates) {
      const index = rows.findIndex(c => c.id === update.id);
      if (index < 0) throw credentialError('stale');
      const previous = rows[index];
      if (previous.forwardRules && !sameForwardingRoute(previous, update)) {
        update.forwardRules = previous.forwardRules.map(rule => ({ ...rule, startOnConnect: false }));
      } else {
        update.forwardRules = previous.forwardRules;
      }
      rows[index] = update;
    }
    persistConnections(rows);
    updates.forEach(pruneTmuxPreference);
  }

  static importSshConfig(preview: SshImportPreview, selections: ImportSelection[], folder: string): number {
    const connections = this.getConnections();
    const folders = this.getFolders();
    const corruption = getStorageCorruption();
    if (corruption.connections || corruption.folders) throw new SshImportError('corruptStorage');
    if (folder !== 'All Connections' && !folders.some(f => f.path === folder)) throw new SshImportError('missingFolder');
    const merged = mergeSshImport(connections, preview, selections, folder);
    persistConnections(merged);
    pruneTmuxPreferences(merged);
    window.dispatchEvent(new Event('storage'));
    return selections.length;
  }

  /**
   * Migrate data from old session storage to new connection storage
   */
  private static migrateFromSessionStorage(): void {
    try {
      // Check if migration is needed
      const hasNewData = localStorage.getItem(CONNECTIONS_STORAGE_KEY);
      const hasLegacyData = localStorage.getItem(LEGACY_SESSIONS_STORAGE_KEY);
      
      if (!hasNewData && hasLegacyData) {
        console.log('[Migration] Migrating session data to connection data...');
        
        // Migrate sessions to connections
        const legacySessions = localStorage.getItem(LEGACY_SESSIONS_STORAGE_KEY);
        if (legacySessions) {
          const sessions = JSON.parse(legacySessions) as Array<
            Record<string, unknown> & { folder?: string }
          >;
          // Update folder paths from "All Sessions" to "All Connections"
          const connections = sessions.map((session) => ({
            ...session,
            folder: session.folder?.replace(/All Sessions/g, 'All Connections')
          }));
          // Write the migrated records verbatim — including plaintext secrets.
          // `persistConnections` would strip them here, before the startup
          // credential migration (App.tsx) ever sees them, destroying the only
          // copy. The plaintext lands in the seal migration's path instead.
          writeStoredArray(CONNECTIONS_STORAGE_KEY, connections);
          console.log(`[Migration] Migrated ${connections.length} sessions to connections`);
        }
        
        // Migrate folders
        const legacyFolders = localStorage.getItem(LEGACY_FOLDERS_STORAGE_KEY);
        if (legacyFolders) {
          // Detect a corrupt folders store before writing over it.
          this.getFolders();
          const folders = JSON.parse(legacyFolders) as Array<
            Record<string, unknown> & { name: string; path: string; parentPath?: string }
          >;
          // Update folder names and paths
          const connectionFolders = folders.map((folder) => ({
            ...folder,
            name: folder.name.replace(/All Sessions/g, 'All Connections'),
            path: folder.path.replace(/All Sessions/g, 'All Connections'),
            parentPath: folder.parentPath?.replace(/All Sessions/g, 'All Connections')
          }));
          writeStoredArray(FOLDERS_STORAGE_KEY, connectionFolders);
          console.log(`[Migration] Migrated ${connectionFolders.length} session folders to connection folders`);
        }
        
        console.log('[Migration] Migration completed successfully');
      }
    } catch (error) {
      console.error('[Migration] Failed to migrate session data:', error);
    }
  }

  /**
   * Initialize default folder structure if not exists
   */
  static initialize(): void {
    // First, try to migrate legacy data
    this.migrateFromSessionStorage();
    
    const folders = this.getFolders();
    if (folders.length === 0) {
      // Create default folder structure
      this.createFolder('All Connections', undefined);
      this.createFolder('Personal', 'All Connections');
      this.createFolder('Work', 'All Connections');
    }
  }

  /**
   * Get all saved connections
   */
  static getConnections(): ConnectionData[] {
    const connections = readStoredArray<ConnectionData>(CONNECTIONS_STORAGE_KEY, 'Saved connections');
    for (const connection of connections) {
      if (connection?.protocol === 'WEB') {
        // An invalid entry stays visible for repair, but cannot be launched.
        try { Object.assign(connection, normalizeWebConnection(connection)); }
        catch { connection.host = ''; connection.port = 0; }
      } else if (connection?.forwardRules !== undefined) {
        connection.forwardRules = readForwardRules(connection.forwardRules);
      }
    }
    return connections;
  }

  /**
   * Get a single connection by ID
   */
  static getConnection(id: string): ConnectionData | undefined {
    const connections = this.getConnections();
    return connections.find(c => c.id === id);
  }

  /** Local opt-in only. Never trust an imported profile to request a remote command. */
  static getTmuxSession(id: string, authenticatedRoute?: string): string | undefined {
    const preference = readTmuxPreference(id);
    if (!preference?.enabled || (authenticatedRoute && preference.route !== authenticatedRoute)) return undefined;
    const saved = this.getConnection(id);
    if (saved?.protocol !== 'SSH' || saved.terminalOnly) return undefined;
    const route = savedForwardingRoute(saved);
    return route && preference.route === forwardingRouteKey(route) ? preference.session : undefined;
  }

  static setTmuxRestore(id: string, enabled: boolean, expectedRoute?: string): boolean {
    const saved = this.getConnection(id);
    if (saved?.protocol !== 'SSH' || saved.terminalOnly) return false;
    const resolved = savedForwardingRoute(saved);
    if (!resolved) return false;
    const route = forwardingRouteKey(resolved);
    // A credential can change while the dialog seals secrets asynchronously.
    if (expectedRoute !== undefined && route !== expectedRoute) return false;
    const old = readTmuxPreference(id);
    // Toggling off must not orphan a session the user may later want to resume.
    const session = old?.route === route ? old.session : crypto.randomUUID().replace(/-/g, '');
    localStorage.setItem(TMUX_RESTORE_PREFIX + id, JSON.stringify({ route, session, enabled }));
    return true;
  }

  /**
   * Get connections by folder path
   */
  static getConnectionsByFolder(folderPath: string): ConnectionData[] {
    const connections = this.getConnections();
    return connections.filter(c => c.folder === folderPath);
  }

  /**
   * Get all connections in a folder and its subfolders (recursive)
   */
  static getConnectionsByFolderRecursive(folderPath: string): ConnectionData[] {
    const connections = this.getConnections();
    return connections.filter(c => c.folder === folderPath || c.folder?.startsWith(folderPath + '/'));
  }

  /**
   * Get all subfolders recursively
   */
  static getSubfoldersRecursive(folderPath: string): ConnectionFolder[] {
    const folders = this.getFolders();
    return folders.filter(f => f.path.startsWith(folderPath + '/'));
  }

  /**
   * Save a new connection
   */
  static saveConnection(connection: Omit<ConnectionData, 'id' | 'createdAt'>): ConnectionData {
    const connections = this.getConnections();

    const newConnection: ConnectionData = {
      ...connection,
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      folder: connection.folder || 'All Connections',
    };

    const saved = checkedConnection(newConnection);
    if (saved.protocol === 'WEB') {
      if (getStorageCorruption().connections) throw new Error('Cannot write saved connections');
      delete saved.lastConnected;
    }
    connections.push(saved);
    persistConnections(connections);

    return saved;
  }

  /**
   * Save a new connection with a specific ID
   * This is used to ensure the connection ID matches the tab ID for proper tracking
   */
  static saveConnectionWithId(id: string, connection: Omit<ConnectionData, 'id' | 'createdAt'>): ConnectionData {
    const connections = this.getConnections();

    // This method is reserved for sessions that have already connected.
    const existingIndex = connections.findIndex(c => c.id === id);
    if (connection.protocol === 'WEB' || connection.web !== undefined || connections[existingIndex]?.protocol === 'WEB') {
      throw new Error('Web entries cannot own a session');
    }

    const newConnection: ConnectionData = {
      ...connection,
      id,
      createdAt: new Date().toISOString(),
      lastConnected: new Date().toISOString(),
      folder: connection.folder || 'All Connections',
    };

    if (existingIndex !== -1) {
      // Update existing connection
      connections[existingIndex] = newConnection;
    } else {
      // Add new connection
      connections.push(newConnection);
    }

    persistConnections(connections);
    pruneTmuxPreference(newConnection);

    return newConnection;
  }

  /**
   * Update an existing connection
   */
  static updateConnection(id: string, updates: Partial<Omit<ConnectionData, 'id' | 'createdAt'>>): ConnectionData | null {
    const connections = this.getConnections();
    const index = connections.findIndex(c => c.id === id);

    if (index === -1) return null;

    const previous = connections[index];
    const next = checkedConnection({ ...previous, ...updates });
    if ((previous.protocol === 'WEB') !== (next.protocol === 'WEB')) {
      throw new Error('Cannot convert a session to or from a web entry');
    }
    if (previous.web?.url !== next.web?.url) delete next.lastConnected;
    // A new SSH route must not inherit permission to open listeners for
    // the previous target, including during a save-and-reconnect.
    if (previous.forwardRules?.length && next.forwardRules && !sameForwardingRoute(previous, next)) {
      const inherited = new Set(previous.forwardRules.map(rule => rule.ruleId));
      next.forwardRules = next.forwardRules.map(rule => inherited.has(rule.ruleId) ? { ...rule, startOnConnect: false } : rule);
    }
    connections[index] = next;

    persistConnections(connections);
    pruneTmuxPreference(next);
    return connections[index];
  }

  static rememberRdpScalingMode(id: string, mode: DesktopScalingMode): void {
    const connections = this.getConnections();
    const connection = connections.find(item => item.id === id);
    if (
      connection?.protocol !== 'RDP' ||
      normalizeRdpScalingPreference(connection.rdpScalingMode) !== 'remember' ||
      connection.rdpLastScalingMode === mode
    ) return;

    connection.rdpLastScalingMode = mode;
    persistConnections(connections);
  }

  /**
   * Update last connected timestamp
   */
  static updateLastConnected(id: string): void {
    this.updateConnection(id, {
      lastConnected: new Date().toISOString(),
    });
  }

  /**
   * Delete a connection
   */
  static deleteConnection(id: string): boolean {
    const connections = this.getConnections();
    const filtered = connections.filter(c => c.id !== id);

    if (filtered.length === connections.length) return false;

    persistConnections(filtered);
    localStorage.removeItem(TMUX_RESTORE_PREFIX + id);
    return true;
  }

  /**
   * Move connection to a different folder
   */
  static moveConnection(connectionId: string, newFolderPath: string): boolean {
    return this.updateConnection(connectionId, { folder: newFolderPath }) !== null;
  }

  /**
   * Reorder an item (folder or connection) to a specific position among same-type
   * siblings in the target parent. Also handles moving between parents.
   * The tree renders folders first, then connections — each group ordered by sortOrder.
   * @param itemId - ID of the folder or connection
   * @param itemType - 'folder' or 'connection'
   * @param targetParentPath - Parent folder path for the new position (undefined = root level)
   * @param newIndex - Position among same-type siblings in the target parent
   */
  static reorderItem(
    itemId: string,
    itemType: 'folder' | 'connection',
    targetParentPath: string | undefined,
    newIndex: number
  ): boolean {
    const folders = this.getFolders();
    const connections = this.getConnections();
    const corruption = getStorageCorruption();
    if (corruption.connections || corruption.folders) return false;

    // Find the dragged item
    const folderIndex = itemType === 'folder' ? folders.findIndex(f => f.id === itemId) : -1;
    const connectionIndex = itemType === 'connection' ? connections.findIndex(c => c.id === itemId) : -1;

    if (folderIndex === -1 && connectionIndex === -1) return false;

    // Determine current parent path
    const currentParentPath = itemType === 'folder'
      ? folders[folderIndex].parentPath
      : connections[connectionIndex].folder || 'All Connections';

    const sameParent = currentParentPath === targetParentPath;

    // Get same-type siblings at a parent, sorted by sortOrder, optionally excluding an item
    const getTypeSiblings = (parentPath: string | undefined, type: 'folder' | 'connection', excludeId?: string) => {
      if (type === 'folder') {
        return folders
          .filter(f => f.parentPath === parentPath && f.id !== excludeId)
          .sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity));
      }
      return connections
        .filter(c => (c.folder || 'All Connections') === (parentPath ?? 'All Connections') && c.id !== excludeId)
        .sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity));
    };

    // Re-assign sortOrder 0..n for a list of items
    const reindex = (items: { id: string }[], type: 'folder' | 'connection') => {
      items.forEach((entry, index) => {
        if (type === 'folder') {
          const f = folders.find(fo => fo.id === entry.id);
          if (f) f.sortOrder = index;
        } else {
          const c = connections.find(co => co.id === entry.id);
          if (c) c.sortOrder = index;
        }
      });
    };

    // Build target sibling list (excluding dragged item if same parent) and insert
    const siblings = getTypeSiblings(targetParentPath, itemType, sameParent ? itemId : undefined);
    const clampedIndex = Math.max(0, Math.min(newIndex, siblings.length));
    const ordered: { id: string }[] = [...siblings];
    ordered.splice(clampedIndex, 0, { id: itemId });
    reindex(ordered, itemType);

    // Update the dragged item's parent reference
    if (itemType === 'folder') {
      const folderName = folders[folderIndex].name;
      folders[folderIndex].parentPath = targetParentPath;
      folders[folderIndex].path = targetParentPath ? `${targetParentPath}/${folderName}` : folderName;
    } else {
      connections[connectionIndex].folder = targetParentPath ?? 'All Connections';
    }

    // If moved between parents, re-index the source parent's same-type group
    if (!sameParent) {
      const sourceSiblings = getTypeSiblings(currentParentPath, itemType, itemId);
      reindex(sourceSiblings, itemType);
    }

    writeStoredArray(FOLDERS_STORAGE_KEY, folders);
    persistConnections(connections);
    return true;
  }

  /**
   * Move or rename a folder, preserving the IDs that own local defaults.
   * @param folderPath - Current full path of the folder to move
   * @param newParentPath - New parent folder path (undefined = root level)
   * @returns true if the move succeeded
   */
  static moveFolderRecursive(folderPath: string, newParentPath: string | undefined, newName?: string): boolean {
    // Cannot move root folder
    if (folderPath === 'All Connections') return false;

    // Cannot move into itself or own subtree
    if (newParentPath === folderPath || newParentPath?.startsWith(folderPath + '/')) return false;

    const folders = this.getFolders();
    const connections = this.getConnections();
    const corruption = getStorageCorruption();
    if (corruption.connections || corruption.folders) return false;

    const folder = folders.find(f => f.path === folderPath);
    if (!folder) return false;

    const name = newName?.trim() ?? folder.name;
    if (!name || name.includes('/')) return false;
    const newPath = newParentPath ? `${newParentPath}/${name}` : name;
    if (newPath === folderPath) return true;
    // Never merge two folders and their different local credential choices.
    if (folders.some(f => f.path === newPath)) return false;

    // Rewrite paths for all subfolders
    for (const f of folders) {
      if (f.path === folderPath) {
        f.name = name;
        f.path = newPath;
        f.parentPath = newParentPath;
      } else if (f.path.startsWith(folderPath + '/')) {
        f.path = newPath + f.path.substring(folderPath.length);
        if (f.parentPath === folderPath) {
          f.parentPath = newPath;
        } else if (f.parentPath?.startsWith(folderPath + '/')) {
          f.parentPath = newPath + f.parentPath.substring(folderPath.length);
        }
      }
    }

    // Rewrite folder references for all nested connections
    for (const c of connections) {
      if (c.folder === folderPath) {
        c.folder = newPath;
      } else if (c.folder?.startsWith(folderPath + '/')) {
        c.folder = newPath + c.folder.substring(folderPath.length);
      }
    }

    writeStoredArray(FOLDERS_STORAGE_KEY, folders);
    persistConnections(connections);
    return true;
  }

  /**
   * Get all folders
   */
  static getFolders(): ConnectionFolder[] {
    return readStoredArray<ConnectionFolder>(FOLDERS_STORAGE_KEY, 'Connection folders');
  }

  /**
   * Create a new folder
   */
  static createFolder(name: string, parentPath?: string): ConnectionFolder {
    const folders = this.getFolders();

    const path = parentPath ? `${parentPath}/${name}` : name;

    // Check if folder already exists
    const existing = folders.find(f => f.path === path);
    if (existing) return existing;

    const newFolder: ConnectionFolder = {
      id: crypto.randomUUID(),
      name,
      path,
      parentPath,
      createdAt: new Date().toISOString(),
    };

    folders.push(newFolder);
    writeStoredArray(FOLDERS_STORAGE_KEY, folders);

    return newFolder;
  }

  /**
   * Delete a folder and all its connections
   */
  static deleteFolder(path: string, deleteSubfolders: boolean = false): boolean {
    // Don't allow deleting root folder
    if (path === 'All Connections') return false;

    const folders = this.getFolders();
    const connections = this.getConnections();
    const corruption = getStorageCorruption();
    if (corruption.connections || corruption.folders) return false;

    // Filter out the folder and optionally subfolders
    const filteredFolders = folders.filter(f => {
      if (f.path === path) return false;
      if (deleteSubfolders && f.path.startsWith(path + '/')) return false;
      return true;
    });

    // Filter out connections in the folder and optionally subfolders
    const filteredConnections = connections.filter(c => {
      if (c.folder === path) return false;
      if (deleteSubfolders && c.folder?.startsWith(path + '/')) return false;
      return true;
    });

    if (filteredFolders.length === folders.length) return false;

    writeStoredArray(FOLDERS_STORAGE_KEY, filteredFolders);
    const keptIds = new Set(filteredFolders.map(f => f.id));
    removeFolderCredentials(folders.filter(f => !keptIds.has(f.id)).map(f => f.id));
    persistConnections(filteredConnections);
    pruneTmuxPreferences(filteredConnections);

    return true;
  }

  /**
   * Get subfolders of a parent path
   */
  static getSubfolders(parentPath: string): ConnectionFolder[] {
    const folders = this.getFolders();
    return folders.filter(f => f.parentPath === parentPath);
  }

  /**
   * Get all valid folders that are part of the tree hierarchy
   * This excludes orphaned folders that don't have a valid parent chain
   */
  static getValidFolders(): ConnectionFolder[] {
    const allFolders = this.getFolders();
    const validPaths = new Set<string>();

    // Recursively collect valid folder paths starting from root
    const collectValidPaths = (parentPath?: string) => {
      const children = allFolders.filter(f => f.parentPath === parentPath);
      for (const child of children) {
        validPaths.add(child.path);
        collectValidPaths(child.path);
      }
    };

    collectValidPaths(undefined);

    return allFolders.filter(f => validPaths.has(f.path));
  }

  /**
   * Build hierarchical connection tree
   */
  static buildConnectionTree(activeConnections: Set<string> = new Set()): ConnectionTreeNode[] {
    const folders = this.getFolders();
    const credentials = displayCredentials();
    const connections = this.getConnections().map(c => withCredentialNames(c, credentials));

    const bySortOrder = <T extends { sortOrder?: number }>(items: T[]): T[] =>
      [...items].sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity));

    // Build folder hierarchy
    const buildFolderTree = (parentPath?: string): ConnectionTreeNode[] => {
      const result: ConnectionTreeNode[] = [];

      // Get direct subfolders sorted by sortOrder (stable)
      const subfolders = bySortOrder(folders.filter(f => f.parentPath === parentPath));

      for (const folder of subfolders) {
        const folderNode: ConnectionTreeNode = {
          id: folder.id,
          name: folder.name,
          type: 'folder',
          path: folder.path,
          isExpanded: true,
          children: [
            ...buildFolderTree(folder.path),
            ...bySortOrder(connections.filter(c => c.folder === folder.path))
              .map(c => ({
                id: c.id,
                name: c.name,
                type: 'connection' as const,
                protocol: c.protocol,
                ftpsEnabled: c.ftpsEnabled,
                webOrigin: webOrigin(c),
                host: c.protocol === 'Serial' ? c.serialDevice ?? c.host : c.host,
                baudRate: c.baudRate,
                username: c.username,
                port: c.port,
                profileId: c.profileId,
                lastConnected: c.lastConnected,
                isConnected: activeConnections.has(c.id),
                favorite: c.favorite,
                color: c.color,
                tags: c.tags,
                notes: c.notes,
              }))
          ],
        };
        result.push(folderNode);
      }

      return result;
    };

    // Start from root
    return buildFolderTree(undefined);
  }

  /**
   * Get favorite connections
   */
  static getFavorites(): ConnectionData[] {
    return this.getConnections().filter(c => c.favorite);
  }

  /**
   * Get recent connections (sorted by lastConnected)
   */
  static getRecentConnections(limit: number = 10): ConnectionData[] {
    const credentials = displayCredentials();
    const connections = this.getConnections();
    return connections
      .filter(c => c.lastConnected)
      .sort((a, b) => {
        const dateA = a.lastConnected ? new Date(a.lastConnected).getTime() : 0;
        const dateB = b.lastConnected ? new Date(b.lastConnected).getTime() : 0;
        return dateB - dateA;
      })
      .slice(0, limit)
      .map(c => withCredentialNames(c, credentials));
  }

  /**
   * Export connections as JSON
   */
  static exportConnections(): string {
    const credentials = displayCredentials();
    const connections = this.getConnections().map(connection =>
      connection.protocol === 'WEB' ? connection : transferLinks(withoutSecrets(withCredentialNames(connection, credentials)))
    );
    const folders = this.getFolders();
    return serializeConnections({ connections, folders });
  }

  /**
   * Import connections from JSON. Optional credentials must already have been
   * decrypted from a backup and re-sealed for this machine by the caller.
   */
  static importConnections(
    json: string,
    merge: boolean = false,
    locallySealedCredentials?: ReadonlyMap<string, ConnectionSecrets>,
    importedCredentialIds?: ReadonlyMap<string, string>,
    confirmLoginPolicy?: ConfirmLoginPolicy,
  ): number {
    try {
      // Read before writing: this detects a corrupt store and gives merge its
      // base, so a replace-import cannot overwrite the value the guard keeps.
      const existingConnections = this.getConnections();
      const existingFolders = this.getFolders();
      const corruption = getStorageCorruption();
      if (corruption.connections || corruption.folders) {
        throw new Error(
          'Stored connection data is unreadable; import aborted to avoid overwriting it.',
        );
      }

      const imported = parseConnections(json);
      requireImportConsent(existingConnections, imported.connections, merge, confirmLoginPolicy);

      const connections = merge ? [...existingConnections] : [];
      const folders = merge ? [...existingFolders] : [];

      // Import folders with new IDs
      if (imported.folders) {
        imported.folders.forEach(folder => {
          if (!folders.find(f => f.path === folder.path)) {
            folders.push({
              ...folder,
              id: crypto.randomUUID(),
              createdAt: new Date().toISOString(),
            });
          }
        });
      }

      // Import connections with new IDs
      imported.connections.forEach(connection => {
        if (connection.protocol === 'WEB') {
          if (locallySealedCredentials?.has(connection.id)) throw new Error('Unexpected web credentials');
          const { lastConnected: _last, ...entry } = connection;
          connections.push({ ...entry, folder: entry.folder || 'All Connections', id: crypto.randomUUID(), createdAt: new Date().toISOString() });
          return;
        }
        const importedConnection = transferLinks(withoutSecrets(connection), importedCredentialIds);
        // A backup may describe a listener but cannot authorize it on this machine.
        if (importedConnection.forwardRules !== undefined) {
          importedConnection.forwardRules = readForwardRules(importedConnection.forwardRules)
            .map(rule => ({ ...rule, startOnConnect: false }));
        }
        // A connection file cannot grant access to this device's clipboard.
        delete importedConnection.rdpClipboard;
        const localSecrets = locallySealedCredentials?.get(connection.id);
        for (const field of SECRET_FIELDS) {
          const value = localSecrets?.[field];
          if (value === '' || isSealed(value)) importedConnection[field] = value;
        }
        importedConnection.jumpHosts?.forEach((hop, index) => {
          for (const field of ['password', 'passphrase'] as const) {
            const value = localSecrets?.jumpHosts?.[index]?.[field];
            if (value === '' || isSealed(value)) hop[field] = value;
          }
        });
        connections.push({
          ...importedConnection,
          id: crypto.randomUUID(),
          createdAt: new Date().toISOString(),
        });
      });

      persistConnections(connections);
      writeStoredArray(FOLDERS_STORAGE_KEY, folders);
      if (!merge) pruneTmuxPreferences(connections);

      return imported.connections.length;
    } catch (error) {
      console.error('Failed to import connections:', error);
      throw error;
    }
  }

  /**
   * Clear all connections and folders (use with caution!)
   */
  static clearAll(): void {
    pruneTmuxPreferences([]);
    localStorage.removeItem(CONNECTIONS_STORAGE_KEY);
    localStorage.removeItem(FOLDERS_STORAGE_KEY);
    removeCorruptBackups(CONNECTIONS_STORAGE_KEY);
    removeCorruptBackups(FOLDERS_STORAGE_KEY);
    corruptedKeys.delete(CONNECTIONS_STORAGE_KEY);
    corruptedKeys.delete(FOLDERS_STORAGE_KEY);
    this.initialize();
  }
}

/**
 * Connection tree node structure for UI rendering
 */
export interface ConnectionTreeNode {
  id: string;
  name: string;
  type: 'folder' | 'connection';
  path?: string;
  protocol?: string;
  ftpsEnabled?: boolean;
  webOrigin?: string;
  host?: string;
  port?: number;
  baudRate?: number;
  username?: string;
  profileId?: string;
  lastConnected?: string;
  isConnected?: boolean;
  isExpanded?: boolean;
  favorite?: boolean;
  color?: string;
  tags?: string[];
  notes?: string;
  children?: ConnectionTreeNode[];
}

/**
 * Active Connections Manager
 * Tracks currently open tabs for connection persistence
 */
const ACTIVE_CONNECTIONS_KEY = 'r-shell-active-connections';
const LEGACY_ACTIVE_SESSIONS_KEY = 'r-shell-active-sessions';

export interface ActiveConnectionState {
  tabId: string;
  connectionId: string;
  order: number;
  originalConnectionId?: string; // For duplicated tabs, reference to the original connection
  tabType?: 'terminal' | 'file-browser' | 'desktop' | 'editor'; // Tab type for SFTP/FTP, RDP/VNC, SSH, or remote file editing
  protocol?: string; // Protocol used (SSH, SFTP, FTP)
}

function migrateActiveSession(session: unknown, index: number): ActiveConnectionState | null {
  if (!session || typeof session !== 'object'
    || !('tabId' in session) || typeof session.tabId !== 'string'
    || !('sessionId' in session) || typeof session.sessionId !== 'string') return null;
  const order = 'order' in session ? session.order : undefined;
  const originalId = 'originalSessionId' in session ? session.originalSessionId : undefined;
  return {
    tabId: session.tabId,
    connectionId: session.sessionId,
    order: typeof order === 'number' && Number.isFinite(order) ? order : index,
    originalConnectionId: typeof originalId === 'string' ? originalId : undefined,
  };
}

export class ActiveConnectionsManager {
  /**
   * Migrate active sessions to active connections
   */
  private static migrateFromActiveSessions(): void {
    try {
      const hasNewData = localStorage.getItem(ACTIVE_CONNECTIONS_KEY);
      const hasLegacyData = localStorage.getItem(LEGACY_ACTIVE_SESSIONS_KEY);
      
      if (!hasNewData && hasLegacyData) {
        console.log('[Migration] Migrating active sessions to active connections...');
        const legacySessions: unknown = JSON.parse(hasLegacyData);
        if (!Array.isArray(legacySessions)) return;
        const activeConnections = legacySessions.map(migrateActiveSession).filter(entry => entry !== null);
        
        localStorage.setItem(ACTIVE_CONNECTIONS_KEY, JSON.stringify(activeConnections));
        console.log(`[Migration] Migrated ${activeConnections.length} active sessions to active connections`);
      }
    } catch (error) {
      console.error('[Migration] Failed to migrate active sessions:', error);
    }
  }

  /**
   * Get active connection states
   */
  static getActiveConnections(): ActiveConnectionState[] {
    try {
      // Try migration first
      this.migrateFromActiveSessions();
      
      const stored = localStorage.getItem(ACTIVE_CONNECTIONS_KEY);
      if (!stored) return [];
      return JSON.parse(stored) as ActiveConnectionState[];
    } catch (error) {
      console.error('Failed to load active connections:', error);
      return [];
    }
  }

  /**
   * Save active connection states
   */
  static saveActiveConnections(connections: ActiveConnectionState[]): void {
    localStorage.setItem(ACTIVE_CONNECTIONS_KEY, JSON.stringify(connections));
  }

  /**
   * Clear active connections
   */
  static clearActiveConnections(): void {
    localStorage.removeItem(ACTIVE_CONNECTIONS_KEY);
  }
}

// Initialize on module load
ConnectionStorageManager.initialize();
