import { withoutSecrets } from './credential-crypto';
import { transferLinks, LINK_FIELDS } from './credential-transfer';
import { CREDENTIALS_KEY, displayCredentials, getCredentials, parseCredentials, withCredentialNames, stripLinkedSecrets, type SharedCredential } from './credential-links';
/**
 * Config Export / Import
 *
 * Bundles every piece of user-configurable state (connections, folders,
 * profiles, terminal appearance, editor config, app settings, language)
 * into a single JSON file so the user can move their setup to another
 * machine with one click. Opt-in, a passphrase-encrypted credentials block
 * that also carries the cloud sync storage settings.
 */

import { invoke } from '@tauri-apps/api/core';
import { save, open as tauriOpen } from '@tauri-apps/plugin-dialog';
import { version as packageVersion } from '../../package.json';
import { readLocalTextFile, writeLocalTextFile } from './local-file-access';
import {
  ConnectionStorageManager,
  serializeConnections,
  type ConnectionData,
  type ConnectionFolder,
} from './connection-storage';
import { importLoginPolicyChanges, LoginPolicyReviewError, type LoginPolicyChange } from './login-policy-review';
import { isConnectionVersion, minimumConnectionVersion, validateArchivedPolicy, validateArchivedVnc } from './connection-format';
import { normalizeWebConnection, rejectWebData } from './web-connection';
import {
  SECRET_FIELDS,
  isBackupSealed,
  isPasswordSavingAllowed,
  isSealed,
  openFromBackup,
  openSecret,
  sealForBackup,
  sealSecret,
  type ConnectionSecrets,
  type SecretValues,
} from './credential-crypto';
import { ConnectionProfileManager, serializeProfiles, type ConnectionProfile } from './connection-profiles';
import {
  loadAppearanceSettings,
  saveAppearanceSettings,
  normalizeAppearanceSettings,
  type TerminalAppearanceSettings,
} from './terminal-config';
import {
  loadEditorConfig,
  saveEditorConfig,
  dispatchEditorConfigChanged,
  type EditorConfig,
} from './editor-config';
import {
  APP_SETTINGS_STORAGE_KEY,
  APP_SETTINGS_CHANGED_EVENT,
  stripRemovedSettingsKeys,
} from './keyboard-shortcuts';
import type { StorageImage } from './config-sync/storage';
import { migrateLegacyShortcutBindings } from './shortcut-registry';

// ── Constants ────────────────────────────────────────────────────────────────

const SCHEMA_VERSION = 1;
const LANGUAGE_STORAGE_KEY = 'r-shell-language';
const CREDENTIALS_FORMAT = 'r-shell-credentials-v2';

// ── Types ────────────────────────────────────────────────────────────────────

export interface ConfigBundle {
  version: number;
  exportedAt: string;
  appVersion: string;
  data: {
    connections?: {
      connections: ConnectionData[];
      folders: ConnectionFolder[];
    };
    profiles?: ConnectionProfile[];
    terminalAppearance?: TerminalAppearanceSettings;
    editorConfig?: EditorConfig;
    appSettings?: Record<string, unknown>;
    language?: string;
    /**
     * Opt-in: every stored secret, keyed by connection id, encrypted under a
     * passphrase the user chose at export time (`b1:` block).
     * `syncStorage` is the cloud sync storage target with its access keys,
     * sealed by the backend under the same passphrase. The sync encryption
     * passphrase is never exported.
     */
    managedKeys?: string;
    credentials?: { format: string; sealed: string; syncStorage?: string };
  };
}

/** Plaintext layout of the credentials block. */
interface CredentialsBlock {
  /** Canonical public configuration, authenticated inside the encrypted block. */
  metadata: string;
  connections: Record<string, ConnectionSecrets>;
  /** One entry per account, with IDs scoped to this authenticated archive. */
  shared?: SharedCredential[];
}

export interface ExportOptions {
  managedKeys?: { passphrase: string; expectedIds: string[] };
  /** Include the credentials block, encrypted under this passphrase. */
  credentialsPassphrase?: string;
}

export interface ImportResult {
  connections: number;
  profiles: number;
  /** Connections whose secrets were restored from the credentials block. */
  credentials: number;
  /**
   * Cloud sync storage settings from the file: `restored` (left off, without
   * a passphrase), `kept` when this device has its own, `null` when the file
   * had none or they could not be read.
   */
  syncStorage: 'restored' | 'kept' | null;
  terminalAppearance: boolean;
  editorConfig: boolean;
  appSettings: boolean;
  language: boolean;
}

// ── Export ────────────────────────────────────────────────────────────────────

/**
 * Collect all config from localStorage, show a save-dialog, and write the
 * JSON bundle to disk.  Returns `true` when the file was written, `false`
 * when the user cancelled the dialog.
 */
// Secret fields that never end up in an exported config bundle as stored —
// not even as ciphertext. Exported files are meant to be shareable; a stolen
// master key would otherwise decrypt every exported credential. The opt-in
// credentials block carries them under the user's own passphrase instead.
const EXPORT_STRIPPED_FIELDS = SECRET_FIELDS;

function credentialMetadata(bundle: ConfigBundle): string {
  const { credentials: _credentials, managedKeys: _managedKeys, ...data } = bundle.data;
  const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (!isRecord(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  };
  // Bind the complete public configuration, including profiles, proxies and
  // routes, so credentials cannot be redirected through an indirect setting.
  // Public secret fields are ignored here and always stripped during import.
  return JSON.stringify(canonicalize(withoutSecrets({ ...bundle, data })));
}

async function readBackupSecrets(record: SecretValues): Promise<SecretValues> {
  const secrets: SecretValues = {};
  for (const field of SECRET_FIELDS) {
    const value = record[field];
    if (isSealed(value)) {
      // An opted-in credential backup must never silently omit a saved secret.
      secrets[field] = await openSecret(value);
    } else if (typeof value === 'string') {
      // Empty passwords are configured credentials too, unlike absent fields.
      secrets[field] = value;
    }
  }
  return secrets;
}

function referencesManagedKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(referencesManagedKey);
  if (!isRecord(value)) return false;
  return !!value.managedKeyId || !!value.tunnelManagedKeyId || referencesManagedKey(value.jumpHosts);
}

// Only top-level connections in a v4+ archive can launch a browser. Validate
// before staging any changes, including when a caller skips the file picker.
// Keep the original public metadata intact until the archive is authenticated.
function validateBundle(bundle: ConfigBundle): ConfigBundle {
  const { version, data } = bundle;
  if (!isConnectionVersion(version)) throw new Error('Unsupported configuration backup.');
  if (data.connections) {
    if (!Array.isArray(data.connections.connections)) throw new Error('Invalid connections list.');
    for (const row of data.connections.connections) {
      validateArchivedPolicy(row, version);
      validateArchivedVnc(row, version);
      if (version >= 4 && row?.protocol === 'WEB') normalizeWebConnection(row);
      else rejectWebData(row);
    }
  }
  if (data.profiles !== undefined && !Array.isArray(data.profiles)) throw new Error('Invalid profiles list.');
  for (const profile of data.profiles ?? []) {
    validateArchivedPolicy(profile, version);
    validateArchivedVnc(profile, version);
    rejectWebData(profile);
  }
  return bundle;
}

// v3.4.2 accepts any numeric version with a data field. The new envelope
// makes it reject an unsupported backup before applying any configuration.
function serializeBundle(bundle: ConfigBundle): string {
  if (bundle.version === 1) return JSON.stringify(bundle, null, 2);
  const { data, ...header } = bundle;
  return JSON.stringify({ ...header, kind: 'r-shell-config', configuration: data }, null, 2);
}

export async function exportAllConfig(options: ExportOptions = {}): Promise<boolean> {
  try {
    // 1. Build the bundle -------------------------------------------------------
    const bundle: ConfigBundle = {
      version: SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      appVersion: getAppVersion(),
      data: {},
    };

    // Resolve current login metadata before dropping links. Plain exports never
    // decrypt passwords. Only encrypted backups require a readable vault.
    const shared = options.credentialsPassphrase ? getCredentials() : displayCredentials();
    // File-scoped IDs neither disclose live IDs nor authorize local credentials.
    const archiveIds = options.credentialsPassphrase
      ? new Map(shared.map(entry => [entry.id, crypto.randomUUID()])) : undefined;
    const connections = ConnectionStorageManager.getConnections()
      .map(connection => connection.protocol === 'WEB'
        ? normalizeWebConnection(connection)
        : withCredentialNames(stripLinkedSecrets(connection), shared));
    const folders = ConnectionStorageManager.getFolders();
    if (connections.length || folders.length) {
      bundle.data.connections = {
        connections: connections.map((c) => {
          const clone = transferLinks(withoutSecrets({ ...c }), archiveIds) as Record<string, unknown>;
          if (c.protocol === 'WEB') delete clone.lastConnected;
          delete clone.rdpClipboard;
          for (const field of EXPORT_STRIPPED_FIELDS) {
            delete clone[field];
          }
          return clone as unknown as typeof c;
        }),
        folders,
      };
    }

    // Connection profiles — strip secrets the same way.
    const profiles = ConnectionProfileManager.getProfiles()
      .map(profile => withCredentialNames(stripLinkedSecrets(profile), shared));
    if (profiles.length) {
      bundle.data.profiles = profiles.map((p) => {
        const clone = transferLinks(withoutSecrets({ ...p }), archiveIds) as Record<string, unknown>;
        for (const field of EXPORT_STRIPPED_FIELDS) {
          delete clone[field];
        }
        return clone as unknown as typeof p;
      });
    }

    // Terminal appearance
    const termAppearance = loadAppearanceSettings();
    bundle.data.terminalAppearance = termAppearance;

    // Editor config
    const editorCfg = loadEditorConfig();
    bundle.data.editorConfig = editorCfg;

    // App settings (raw localStorage blob)
    try {
      const raw = localStorage.getItem(APP_SETTINGS_STORAGE_KEY);
      if (raw) bundle.data.appSettings = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      /* ignore */
    }

    // Language preference
    const lang = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (lang) bundle.data.language = lang;

    if (options.managedKeys || referencesManagedKey(connections) || referencesManagedKey(profiles)) {
      bundle.version = 2;
    }

    if (archiveIds?.size || [...connections, ...profiles].some(c => c.askForPassword || LINK_FIELDS.some(field => c[field]) || c.jumpHosts?.some(h => h.credentialId))) {
      bundle.version = 3;
    }
    for (const owner of [...connections, ...profiles]) {
      bundle.version = Math.max(bundle.version, minimumConnectionVersion(owner));
    }
    validateBundle(bundle);

    // 2. Ask where to save -----------------------------------------------------
    const dateStr = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const filePath = await save({
      defaultPath: `r-shell-config-${dateStr}.json`,
      filters: [{ name: 'R-Shell Config', extensions: ['json'] }],
    });

    if (!filePath) return false; // cancelled

    // 2b. Credentials (opt-in) ---------------------------------------------------
    // Every stored secret, decrypted and re-encrypted under the passphrase,
    // so the file stays portable yet unreadable without it.
    if (options.credentialsPassphrase) {
      const secrets: CredentialsBlock['connections'] = {};
      for (const connection of connections) {
        const own: ConnectionSecrets = await readBackupSecrets(connection);
        const hops: SecretValues[] = [];
        for (const hop of connection.jumpHosts ?? []) {
          hops.push(await readBackupSecrets(hop));
        }
        if (hops.some((hop) => Object.keys(hop).length > 0)) {
          own.jumpHosts = hops;
        }
        if (Object.keys(own).length > 0) secrets[connection.id] = own;
      }
      // Cloud sync storage settings ride along when sync is set up. The
      // backend seals them itself, so the access keys never pass through the
      // webview in the clear. A sync state that cannot be read must not stop
      // the backup of everything else.
      let syncStorage: string | null = null;
      try {
        syncStorage = await invoke<string | null>('config_sync_export_storage', {
          passphrase: options.credentialsPassphrase,
        });
      } catch (error) {
        console.error('[config-export] Sync storage settings were left out:', error);
      }
      if (Object.keys(secrets).length > 0 || syncStorage || shared.length) {
        const block: CredentialsBlock = { metadata: credentialMetadata(bundle), connections: secrets };
        if (shared.length && archiveIds) {
          block.shared = [];
          for (const entry of shared) {
            block.shared.push({ ...entry, id: archiveIds.get(entry.id)!, password: await openSecret(entry.password) });
          }
        }
        bundle.data.credentials = {
          format: CREDENTIALS_FORMAT,
          sealed: await sealForBackup(options.credentialsPassphrase, JSON.stringify(block)),
          ...(syncStorage ? { syncStorage } : {}),
        };
      }
    }

    if (options.managedKeys) {
      const { passphrase, expectedIds } = options.managedKeys;
      if (!passphrase || (options.credentialsPassphrase && options.credentialsPassphrase !== passphrase)) {
        throw new Error('A single export passphrase is required.');
      }
      bundle.data.managedKeys = await invoke<string>('managed_backup_export', {
        passphrase, expectedIds, metadata: credentialMetadata(bundle),
        includePassphrases: !!options.credentialsPassphrase && isPasswordSavingAllowed(),
      });
    }

    // 3. Write ------------------------------------------------------------------
    // The fs plugin may only touch files the user picked, so grant this one.
    await writeLocalTextFile(filePath, serializeBundle(bundle));
    return true;
  } catch (error) {
    console.error('[config-export] Failed:', error);
    throw error;
  }
}

// ── Import ────────────────────────────────────────────────────────────────────

/** The credentials block did not open: wrong passphrase or damaged data. */
export class WrongPassphraseError extends Error {
  constructor() {
    super('Wrong passphrase or damaged credentials block');
    this.name = 'WrongPassphraseError';
  }
}

export interface ImportOptions {
  /** Omission always refuses a relaxation. Never reuse a prior answer. */
  confirmLoginPolicy?: (changes: LoginPolicyChange[]) => Promise<boolean>;
  merge?: boolean;
  /** Passphrase for the bundle's credentials block; absent = skip the block. */
  credentialsPassphrase?: string;
  /** Explicit user choice to skip credentials, including a damaged block. */
  skipCredentials?: boolean;
}

/**
 * Open a file-dialog and parse the JSON bundle. Returns `null` when the user
 * cancelled. Nothing is written yet: the caller may first have to ask for
 * the credentials passphrase (see `bundleHasCredentials`).
 */
export async function pickConfigBundle(): Promise<ConfigBundle | null> {
  try {
    const filePath = await tauriOpen({
      filters: [{ name: 'R-Shell Config', extensions: ['json'] }],
      multiple: false,
      directory: false,
    });

    if (!filePath) return null; // cancelled

    // The fs plugin may only touch files the user picked, so grant this one.
    const raw = await readLocalTextFile(filePath);
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) throw new Error('Invalid config file');
    if (typeof value.version === 'number' && value.version >= 2 && value.kind === 'r-shell-config' && isRecord(value.configuration) && !('data' in value)) {
      return validateBundle({ version: value.version, exportedAt: String(value.exportedAt), appVersion: String(value.appVersion),
        data: value.configuration });
    }
    if (typeof value.version !== 'number' || !isRecord(value.data)) {
      throw new Error('Invalid config file: missing version or data block.');
    }
    if (value.version !== 1 || 'managedKeys' in value.data ||
        referencesManagedKey((value.data.connections as ConfigBundle['data']['connections'])?.connections) ||
        referencesManagedKey(value.data.profiles)) {
      throw new Error('Unsupported configuration backup.');
    }
    return validateBundle(value as unknown as ConfigBundle);
  } catch (error) {
    console.error('[config-import] Failed:', error);
    throw error;
  }
}

/** Presence triggers the prompt even when the credentials block is damaged. */
export function bundleHasCredentials(bundle: ConfigBundle): boolean {
  return 'credentials' in bundle.data || 'managedKeys' in bundle.data;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseSecretValues(value: unknown): SecretValues {
  if (!isRecord(value)) throw new WrongPassphraseError();
  const secrets: SecretValues = {};
  for (const field of SECRET_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) continue;
    if (typeof value[field] !== 'string') throw new WrongPassphraseError();
    secrets[field] = value[field];
  }
  return secrets;
}

function parseCredentialsBlock(json: string): CredentialsBlock {
  const value: unknown = JSON.parse(json);
  if (!isRecord(value) || typeof value.metadata !== 'string' || !isRecord(value.connections)) {
    throw new WrongPassphraseError();
  }
  if ('shared' in value && (!Array.isArray(value.shared) ||
      value.shared.some(entry => !isRecord(entry) || typeof entry.password !== 'string'))) {
    throw new WrongPassphraseError();
  }
  return {
    shared: value.shared as SharedCredential[] | undefined,
    metadata: value.metadata,
    connections: Object.fromEntries(Object.entries(value.connections).map(([id, entry]) => {
      const secrets: ConnectionSecrets = parseSecretValues(entry);
      if (isRecord(entry) && Object.prototype.hasOwnProperty.call(entry, 'jumpHosts')) {
        if (!Array.isArray(entry.jumpHosts)) throw new WrongPassphraseError();
        secrets.jumpHosts = entry.jumpHosts.map(parseSecretValues);
      }
      return [id, secrets];
    })),
  };
}

async function sealBackupSecrets(secrets: SecretValues): Promise<SecretValues> {
  const localSecrets: SecretValues = {};
  for (const field of SECRET_FIELDS) {
    const value = secrets[field];
    // Storage keeps an empty value unsealed: a sealed '' reads as a saved secret.
    if (typeof value === 'string') localSecrets[field] = value === '' ? '' : await sealSecret(value);
  }
  return localSecrets;
}

function hasSecret(secrets: SecretValues): boolean {
  return SECRET_FIELDS.some((field) => !!secrets[field]);
}

// Only stage stores the file will change. Background dashboard writes can
// continue while the settings window is open.
const BACKUP_STORES = {
  connections: ['r-shell-connections', 'r-shell-connection-folders'],
  profiles: ['r-shell-connection-profiles'],
  terminalAppearance: ['terminalAppearance'],
  editorConfig: ['rshell-editor-config'],
  appSettings: [APP_SETTINGS_STORAGE_KEY],
  language: [LANGUAGE_STORAGE_KEY],
  credentials: [CREDENTIALS_KEY],
} as const;
function backupBeforeImage(data: ConfigBundle['data']): StorageImage {
  return Object.fromEntries(Object.entries(BACKUP_STORES)
    .filter(([field]) => Object.prototype.hasOwnProperty.call(data, field))
    .flatMap(([, names]) => names.map(name => [name, localStorage.getItem(name)])));
}

/** Run before mounting the app, and after a failed managed-key import. */
export async function recoverManagedBackup(): Promise<boolean> {
  const recovery = await invoke<{ id: string; image: StorageImage; committed: boolean } | null>('managed_backup_recovery');
  if (!recovery) return false;
  // Free space before growing another store. A near-quota image may fit
  // as a whole while writing its largest restored value first does not.
  const changed = Object.values(BACKUP_STORES).flat().filter(name =>
    recovery.image[name] !== undefined && recovery.image[name] !== localStorage.getItem(name));
  for (const name of changed) localStorage.removeItem(name);
  for (const name of changed) {
    const value = recovery.image[name];
    if (typeof value === 'string') localStorage.setItem(name, value);
  }
  await invoke('managed_backup_finish', { id: recovery.id });
  // Also refresh already mounted consumers when recovering a failed live import.
  window.dispatchEvent(new Event('rshell-connections-changed'));
  window.dispatchEvent(new Event('rshell-shared-credentials-changed'));
  window.dispatchEvent(new Event(APP_SETTINGS_CHANGED_EVENT));
  dispatchEditorConfigChanged();
  return recovery.committed;
}

/**
 * Write every category of a parsed bundle into localStorage, optionally
 * merging connections, then hand the cloud sync storage settings to the
 * backend. Returns a summary of what was imported. Throws
 * `WrongPassphraseError` before touching storage when the credentials block
 * does not open with the given passphrase.
 */
export async function applyConfigBundle(
  bundle: ConfigBundle,
  { merge = false, credentialsPassphrase, skipCredentials = false, confirmLoginPolicy }: ImportOptions = {},
): Promise<ImportResult> {
  let managedImportId: string | undefined;
  try {
    const result: ImportResult = {
      connections: 0,
      profiles: 0,
      credentials: 0,
      syncStorage: null,
      terminalAppearance: false,
      editorConfig: false,
      appSettings: false,
      language: false,
    };

    // Keep the exact file and merge mode being reviewed across async prompts.
    bundle = structuredClone(bundle);
    const { data } = validateBundle(bundle);
    // Manual imports allocate new profile IDs. Rebind the host reference so
    // this restored configuration can subsequently join a cloud space.
    const profileIds = new Map<string, string>();
    if (bundle.version >= 2) {
      for (const profile of data.profiles ?? []) {
        if (!profile.id || profileIds.has(profile.id)) throw new Error('Invalid profile identity');
        profileIds.set(profile.id, crypto.randomUUID());
      }
    }
    // Appearance lives in its own storage key but shares the settings-changed
    // broadcast with app settings. Track whether either was imported so the
    // event fires once, after every write has landed.
    let settingsChanged = false;

    // 2. Credentials block first: a wrong passphrase must fail before any write.
    let restored: CredentialsBlock['connections'] = {};
    let shared: SharedCredential[] = [];
    const block = data.credentials;
    if ('credentials' in data && !skipCredentials) {
      if (!isRecord(block) || block.format !== CREDENTIALS_FORMAT || !isBackupSealed(block.sealed)) {
        throw new WrongPassphraseError();
      }
      if (credentialsPassphrase) {
        try {
          const decrypted = parseCredentialsBlock(await openFromBackup(credentialsPassphrase, block.sealed));
          if (decrypted.metadata !== credentialMetadata(bundle)) throw new WrongPassphraseError();
          if (data.connections?.connections.some(c => c.protocol === 'WEB' &&
              Object.prototype.hasOwnProperty.call(decrypted.connections, c.id))) {
            throw new WrongPassphraseError();
          }
          if (decrypted.shared && (bundle.version < 3 ||
              decrypted.shared.some(entry => typeof entry.id !== 'string' || !/^[a-zA-Z0-9_$:.-]{1,128}$/.test(entry.id)))) {
            throw new WrongPassphraseError();
          }
          if (decrypted.shared && isPasswordSavingAllowed() && data.appSettings?.allowPasswordSaving !== false) {
            shared = decrypted.shared;
          }
          restored = decrypted.connections;
        } catch (error) {
          console.error('[config-import] Credentials block did not open:', error);
          throw new WrongPassphraseError();
        }
      }
    }

    // Validate the complete authenticated graph before touching any stores.
    // Never match credential names or reuse external IDs, even on merge.
    const importedIds = shared.length ? new Map<string, string>() : undefined;
    const incoming: SharedCredential[] = [];
    if (importedIds) {
      for (const entry of shared) {
        if (importedIds.has(entry.id)) throw new WrongPassphraseError();
        const id = crypto.randomUUID();
        importedIds.set(entry.id, id);
        incoming.push({ ...entry, id, password: await sealSecret(entry.password) });
      }
      parseCredentials(JSON.stringify(incoming));
      parseCredentials(localStorage.getItem(CREDENTIALS_KEY));
      for (const owner of [...(data.connections?.connections ?? []), ...(data.profiles ?? [])]) {
        transferLinks(owner, importedIds);
      }
    }

    // 3a. Connections + folders -------------------------------------------------
    const locallySealedCredentials = new Map<string, ConnectionSecrets>();
    if (data.connections) {
      // Re-seal restored secrets with this machine's master key separately
      // from the untrusted JSON, whose secret fields are stripped on import.
      if (Object.keys(restored).length > 0 && Array.isArray(data.connections.connections)) {
        // Complete key initialization and every seal before writing anything.
        for (const connection of data.connections.connections) {
          if (!Object.prototype.hasOwnProperty.call(restored, connection.id)) continue;
          const secrets = restored[connection.id];
          const localSecrets: ConnectionSecrets = await sealBackupSecrets(secrets);
          if (secrets.jumpHosts) {
            if (secrets.jumpHosts.length !== connection.jumpHosts?.length) {
              throw new WrongPassphraseError();
            }
            const hops: SecretValues[] = [];
            for (const hop of secrets.jumpHosts) hops.push(await sealBackupSecrets(hop));
            if (hops.some((hop) => Object.keys(hop).length > 0)) localSecrets.jumpHosts = hops;
          }
          if (Object.keys(localSecrets).length > 0) {
            locallySealedCredentials.set(connection.id, localSecrets);
            // Empty fields alone (the dialog stores every blank one) restore nothing.
            if (hasSecret(localSecrets) || localSecrets.jumpHosts?.some(hasSecret)) result.credentials += 1;
          }
        }
      }
      if (importedIds) {
        for (const c of data.connections.connections) {
          const values = locallySealedCredentials.get(c.id);
          if (values && (hasSecret(values) || values.jumpHosts?.some(hasSecret))) continue;
          if (LINK_FIELDS.some(field => c[field]) || c.jumpHosts?.some(hop => hop.credentialId)) result.credentials += 1;
        }
      }
    }

    // Review both stores as one decision before opening a journal or writing
    // any category. The two standalone importers repeat their own checks.
    const before = backupBeforeImage(data);
    const credentialState = localStorage.getItem(CREDENTIALS_KEY);
    const stale = () => Object.entries(before).some(([key, value]) => localStorage.getItem(key) !== value)
      || localStorage.getItem(CREDENTIALS_KEY) !== credentialState;
    const connectionChanges = data.connections
      ? importLoginPolicyChanges(ConnectionStorageManager.getConnections(), data.connections.connections, merge) : [];
    const profileChanges = data.profiles
      ? importLoginPolicyChanges(ConnectionProfileManager.getProfiles(), data.profiles, merge) : [];
    const changes = [...connectionChanges, ...profileChanges];
    if (changes.length) {
      if (!confirmLoginPolicy) throw new LoginPolicyReviewError('required');
      if (await confirmLoginPolicy(structuredClone(changes)) !== true) throw new LoginPolicyReviewError('cancelled');
      if (stale()) throw new LoginPolicyReviewError('stale');
    }
    const reviewed = (expected: LoginPolicyChange[]) => (actual: LoginPolicyChange[]) =>
      JSON.stringify(expected) === JSON.stringify(actual);

    if (bundle.version >= 2) {
      const include = 'managedKeys' in data && !skipCredentials;
      if (include && (!credentialsPassphrase || !isBackupSealed(data.managedKeys))) {
        throw new WrongPassphraseError();
      }
      const id = crypto.randomUUID();
      try {
        await invoke('managed_backup_stage', {
          id, before, metadata: credentialMetadata(bundle),
          sealed: include ? data.managedKeys : null, passphrase: include ? credentialsPassphrase : null,
          remember: isPasswordSavingAllowed() && data.appSettings?.allowPasswordSaving !== false,
        });
      } catch (error) {
        if (String(error).includes('BACKUP_AUTH')) throw new WrongPassphraseError();
        throw error;
      }
      // No local write has happened yet. Discard a stale journal instead
      // of recovering its before-image over a concurrent edit.
      if (stale()) {
        await invoke('managed_backup_finish', { id });
        throw new LoginPolicyReviewError('stale');
      }
      managedImportId = id;
    }

    if (data.connections) {
      const payload = profileIds.size ? {
        ...data.connections,
        connections: data.connections.connections.map(connection => connection.profileId && profileIds.has(connection.profileId)
          ? { ...connection, profileId: profileIds.get(connection.profileId) } : connection),
      } : data.connections;
      result.connections = ConnectionStorageManager.importConnections(
        serializeConnections(payload),
        merge,
        locallySealedCredentials,
        importedIds,
        reviewed(connectionChanges),
      );
    }

    // 3b. Connection profiles ---------------------------------------------------
    if (data.profiles && Array.isArray(data.profiles)) {
      const importedCount = ConnectionProfileManager.importProfiles(
        serializeProfiles(data.profiles),
        merge,
        profileIds,
        importedIds,
        reviewed(profileChanges),
      );
      result.profiles = importedCount;
    }

    if (incoming.length) {
      // Independent entries may still be used by profiles not included in a
      // partial backup. Restore under fresh IDs without deleting those entries.
      const current = parseCredentials(localStorage.getItem(CREDENTIALS_KEY));
      localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([...current, ...incoming]));
    }

    // 3c. Terminal appearance ---------------------------------------------------
    if (data.terminalAppearance) {
      if (managedImportId) {
        // The ordinary appearance helper treats storage errors as best-effort.
        // Transactional imports must surface quota errors and roll back.
        localStorage.setItem('terminalAppearance', JSON.stringify(normalizeAppearanceSettings(data.terminalAppearance)));
      } else {
        saveAppearanceSettings(data.terminalAppearance);
      }
      settingsChanged = true;
      result.terminalAppearance = true;
    }

    // 3d. Editor config ---------------------------------------------------------
    if (data.editorConfig) {
      saveEditorConfig(data.editorConfig);
      dispatchEditorConfigChanged();
      result.editorConfig = true;
    }

    // 3e. App settings ----------------------------------------------------------
    if (data.appSettings) {
      // Fold the pre-registry flat shortcut keys into `shortcutBindings`
      // BEFORE stripping them, so an export from an older version keeps the
      // user's custom bindings. Then drop keys whose controls were removed
      // (issue #163) so importing an older config cannot resurrect dead
      // settings that nothing consumes.
      // Preserve this device's disabled background entry points.
      const previousSettings = JSON.parse(before[APP_SETTINGS_STORAGE_KEY] ?? '{}') as Record<string, unknown>;
      for (const key of ['restoreSessionsOnStartup', 'autoReconnect']) {
        if (previousSettings?.[key] === false) data.appSettings[key] = false;
      }
      migrateLegacyShortcutBindings(data.appSettings);
      stripRemovedSettingsKeys(data.appSettings);
      localStorage.setItem(
        APP_SETTINGS_STORAGE_KEY,
        JSON.stringify(data.appSettings),
      );
      settingsChanged = true;
      result.appSettings = true;
    }

    // 3f. Language --------------------------------------------------------------
    if (data.language) {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, data.language);
      result.language = true;
    }

    if (managedImportId) {
      try {
        await invoke('managed_backup_commit', { id: managedImportId, after: backupBeforeImage(data) });
        await invoke('managed_backup_finish', { id: managedImportId });
      } catch (error) {
        // The native vault's operation receipt decides which image is valid,
        // including when the commit completed but its IPC reply was lost.
        managedImportId = undefined;
        if (!await recoverManagedBackup()) throw error;
      }
      managedImportId = undefined;
    }

    // 3g. Cloud sync storage settings -------------------------------------------
    // Last and never fatal: everything else is already imported. The backend
    // takes them only on a device that has no sync storage of its own.
    const syncStorage = block?.syncStorage;
    if (credentialsPassphrase && !skipCredentials && isBackupSealed(syncStorage)) {
      try {
        const restored = await invoke<boolean>('config_sync_import_storage', {
          passphrase: credentialsPassphrase,
          sealed: syncStorage,
        });
        result.syncStorage = restored ? 'restored' : 'kept';
      } catch (error) {
        console.error('[config-import] Sync storage settings were not restored:', error);
      }
    }

    // The shell, welcome screen and terminals re-read appearance/app settings
    // on this event. Dispatch once for the whole import, including bundles
    // that carry only terminalAppearance (no appSettings).
    if (settingsChanged) {
      window.dispatchEvent(new Event(APP_SETTINGS_CHANGED_EVENT));
    }

    if (incoming.length) window.dispatchEvent(new Event('rshell-shared-credentials-changed'));
    return result;
  } catch (error) {
    if (managedImportId) await recoverManagedBackup();
    if (error instanceof LoginPolicyReviewError) throw error;
    console.error('[config-import] Failed:', error);
    throw error;
  }
}

/**
 * Pick a bundle and apply it in one go. Returns the import summary, or
 * `null` when the user cancelled the file dialog.
 */
export async function importAllConfig(
  merge: boolean = false,
  credentialsPassphrase?: string,
): Promise<ImportResult | null> {
  const bundle = await pickConfigBundle();
  if (!bundle) return null;
  return applyConfigBundle(bundle, { merge, credentialsPassphrase });
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function getAppVersion(): string {
  // The package version is the app version: tauri.conf.json and Cargo.toml
  // are bumped together with it. The previous implementation read
  // `import.meta.env.PACKAGE_VERSION`, which nothing ever defined, so every
  // exported bundle said "unknown".
  return packageVersion;
}
