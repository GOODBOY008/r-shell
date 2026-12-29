/**
 * Config Export / Import — unit tests
 *
 * Validates the full round-trip of exporting all configuration to a JSON
 * file and importing it back, as well as edge cases (cancellation, invalid
 * files, merge mode, selective data).
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { version as packageVersion } from '../../package.json';
import {
  ConnectionStorageManager,
  connectionHasCredentials,
  type ConnectionData,
} from '../lib/connection-storage';
import { openConnectionSecrets } from '../lib/credential-crypto';
import type { ConfigBundle } from '../lib/config-export-import';
import { ConnectionProfileManager } from '../lib/connection-profiles';
import {
  loadAppearanceSettings,
  saveAppearanceSettings,
  defaultAppearanceSettings,
} from '../lib/terminal-config';
import {
  loadEditorConfig,
  saveEditorConfig,
  DEFAULT_EDITOR_CONFIG,
} from '../lib/editor-config';
import { APP_SETTINGS_STORAGE_KEY } from '../lib/keyboard-shortcuts';

// ── Tauri mocks ──────────────────────────────────────────────────────────────

const mockSave = vi.fn();
const mockOpen = vi.fn();
const mockWriteTextFile = vi.fn();
const mockReadTextFile = vi.fn();
const mockInvoke = vi.fn(async () => {});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: (...args: unknown[]) => mockSave(...args),
  open: (...args: unknown[]) => mockOpen(...args),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  writeTextFile: (...args: unknown[]) => mockWriteTextFile(...args),
  readTextFile: (...args: unknown[]) => mockReadTextFile(...args),
}));

// ── Helpers ──────────────────────────────────────────────────────────────────

const LANGUAGE_KEY = 'r-shell-language';
const web = {
  name: 'Proxmox VE', protocol: 'WEB', host: 'pve.lan', port: 8006, username: '',
  web: { url: 'https://pve.lan:8006/ui?view=nodes#cluster', route: { kind: 'direct' } },
} as const;

/** Seed localStorage with sample data so export has something to bundle. */
function seedLocalStorage(): void {
  localStorage.clear();
  ConnectionStorageManager.initialize();

  // Connections + folders
  ConnectionStorageManager.saveConnection({
    name: 'Work SSH',
    host: '10.0.0.1',
    port: 22,
    username: 'deploy',
    protocol: 'SSH',
    authMethod: 'publickey',
    privateKeyPath: '~/.ssh/id_ed25519',
  });
  ConnectionStorageManager.saveConnection({
    name: 'FTP Backup',
    host: '192.168.1.10',
    port: 21,
    username: 'ftp_user',
    protocol: 'FTP',
    authMethod: 'password',
    password: 'secret',
    ftpsEnabled: true,
  });

  // Connection profiles
  ConnectionProfileManager.saveProfile({
    name: 'Dev Profile',
    host: '10.0.0.5',
    port: 22,
    username: 'dev',
    authMethod: 'key',
  });

  // Terminal appearance
  saveAppearanceSettings({
    ...defaultAppearanceSettings,
    fontSize: 16,
    theme: 'dracula',
    cursorStyle: 'bar',
  });

  // Editor config
  saveEditorConfig({
    ...DEFAULT_EDITOR_CONFIG,
    fontSize: 13,
    tabSize: 4,
    wordWrap: false,
  });

  // App settings
  localStorage.setItem(
    APP_SETTINGS_STORAGE_KEY,
    JSON.stringify({ theme: 'dark', autoReconnect: true }),
  );

  // Language
  localStorage.setItem(LANGUAGE_KEY, 'zh-CN');
}

// ── Tests ────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  seedLocalStorage();
});

afterEach(() => {
  localStorage.clear();
});

// ── exportAllConfig ──────────────────────────────────────────────────────────

describe('exportAllConfig', () => {
  it('records the real app version in the exported bundle', async () => {
    mockSave.mockResolvedValue('/tmp/r-shell-config.json');
    mockWriteTextFile.mockResolvedValue(undefined);

    const { exportAllConfig } = await import('../lib/config-export-import');
    await exportAllConfig();

    const bundle = JSON.parse(mockWriteTextFile.mock.calls[0][1] as string);
    // The bundle used to say "unknown": the version came from an
    // import.meta.env entry that nothing ever defined.
    expect(bundle.appVersion).toBe(packageVersion);
    expect(bundle.appVersion).not.toBe('unknown');
  });

  it('collects all config data and writes a JSON bundle', async () => {
    mockSave.mockResolvedValue('/tmp/r-shell-config-2026-06-28.json');
    mockWriteTextFile.mockResolvedValue(undefined);

    const { exportAllConfig } = await import('../lib/config-export-import');
    const result = await exportAllConfig();

    expect(result).toBe(true);

    // save() dialog was called with correct defaults
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: [{ name: 'R-Shell Config', extensions: ['json'] }],
      }),
    );

    // writeTextFile was called
    expect(mockWriteTextFile).toHaveBeenCalledTimes(1);
    const [path, content] = mockWriteTextFile.mock.calls[0];
    expect(path).toBe('/tmp/r-shell-config-2026-06-28.json');

    // The fs plugin may only touch files the user picked, so the picked file
    // is granted before it is written.
    expect(mockInvoke).toHaveBeenCalledWith('authorize_local_file', {
      path: '/tmp/r-shell-config-2026-06-28.json',
    });

    // Parse the written JSON and verify structure
    const bundle = JSON.parse(content as string);
    expect(bundle.version).toBe(1);
    expect(bundle.exportedAt).toBeDefined();
    expect(bundle.data).toBeDefined();

    // Connections
    expect(bundle.data.connections).toBeDefined();
    expect(bundle.data.connections.connections).toHaveLength(2);
    const names = bundle.data.connections.connections.map((c: ConnectionData) => c.name);
    expect(names).toContain('Work SSH');
    expect(names).toContain('FTP Backup');

    // Folders (at least the default ones)
    expect(bundle.data.connections.folders.length).toBeGreaterThan(0);

    // Profiles
    expect(bundle.data.profiles).toHaveLength(1);
    expect(bundle.data.profiles[0].name).toBe('Dev Profile');

    // Terminal appearance
    expect(bundle.data.terminalAppearance.fontSize).toBe(16);
    expect(bundle.data.terminalAppearance.theme).toBe('dracula');

    // Editor config
    expect(bundle.data.editorConfig.fontSize).toBe(13);
    expect(bundle.data.editorConfig.tabSize).toBe(4);

    // App settings
    expect(bundle.data.appSettings).toEqual({ theme: 'dark', autoReconnect: true });

    // Language
    expect(bundle.data.language).toBe('zh-CN');
  });

  it('strips secret fields — plaintext and sealed ciphertext — from the bundle', async () => {
    // Seed a connection whose secrets are already sealed (v1: format, the
    // normal encrypted-at-rest state) directly into storage.
    const sealed = ConnectionStorageManager.getConnections();
    sealed.push({
      id: 'conn-sealed',
      name: 'Sealed Server',
      host: '10.0.0.9',
      port: 22,
      username: 'root',
      protocol: 'SSH',
      authMethod: 'password',
      createdAt: '2026-01-01T00:00:00.000Z',
      password: 'v1:QUJDREVGR0hJSktMTU5P:QUJDREVGR0hJSktMTU5PUVJTVFVW',
    } as ConnectionData);
    localStorage.setItem('r-shell-connections', JSON.stringify(sealed));

    mockSave.mockResolvedValue('/tmp/config.json');
    mockWriteTextFile.mockResolvedValue(undefined);

    const { exportAllConfig } = await import('../lib/config-export-import');
    await exportAllConfig();

    const bundle = JSON.parse(mockWriteTextFile.mock.calls[0][1] as string);
    for (const c of bundle.data.connections.connections as ConnectionData[]) {
      expect(c.password).toBeUndefined();
      expect(c.passphrase).toBeUndefined();
      expect(c.proxyPassword).toBeUndefined();
      expect(c.vncPassword).toBeUndefined();
      // Non-secret fields survive the strip.
      expect(c.host).toBeDefined();
    }
  });

  it('returns false when user cancels the save dialog', async () => {
    mockSave.mockResolvedValue(null); // cancelled

    const { exportAllConfig } = await import('../lib/config-export-import');
    const result = await exportAllConfig();

    expect(result).toBe(false);
    expect(mockWriteTextFile).not.toHaveBeenCalled();
  });

  it('omits connections block when no connections exist', async () => {
    // Clear connections
    localStorage.removeItem('r-shell-connections');
    localStorage.removeItem('r-shell-connection-folders');

    mockSave.mockResolvedValue('/tmp/config.json');
    mockWriteTextFile.mockResolvedValue(undefined);

    const { exportAllConfig } = await import('../lib/config-export-import');
    await exportAllConfig();

    const bundle = JSON.parse(mockWriteTextFile.mock.calls[0][1] as string);
    expect(bundle.data.connections).toBeUndefined();
  });

  it('omits profiles block when no profiles exist', async () => {
    localStorage.removeItem('r-shell-connection-profiles');

    mockSave.mockResolvedValue('/tmp/config.json');
    mockWriteTextFile.mockResolvedValue(undefined);

    const { exportAllConfig } = await import('../lib/config-export-import');
    await exportAllConfig();

    const bundle = JSON.parse(mockWriteTextFile.mock.calls[0][1] as string);
    expect(bundle.data.profiles).toBeUndefined();
  });

  it('propagates writeTextFile errors', async () => {
    mockSave.mockResolvedValue('/tmp/config.json');
    mockWriteTextFile.mockRejectedValue(new Error('disk full'));

    const { exportAllConfig } = await import('../lib/config-export-import');
    await expect(exportAllConfig()).rejects.toThrow('disk full');
  });
});

describe('versioned connection backups', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    mockSave.mockResolvedValue('/tmp/config.json');
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockWriteTextFile.mockResolvedValue(undefined);
  });

  const serial = { protocol: 'Serial', host: 'COM4', port: 0, username: '' };
  const rdp = { protocol: 'RDP', host: 'desktop.test', port: 3389, username: 'ops' };

  const gate = { host: 'gate', port: 22, username: 'ops', authMethod: 'password', loginPolicy: 'manual' } as const;
  const route = { name: 'App', host: 'app', port: 22, username: 'ops', protocol: 'SSH' };
  it('uses v6 envelopes for explicit login settings only, including standalone templates', async () => {
    const { exportAllConfig, importAllConfig } = await import('../lib/config-export-import');
    const saved = { ...route, loginPolicy: 'auto', tunnelLoginPolicy: 'manual', jumpHosts: [gate] } as const;
    expect(Array.isArray(JSON.parse(ConnectionProfileManager.exportProfiles()))).toBe(true);
    ConnectionProfileManager.saveProfile({ ...route, authMethod: 'password', jumpHosts: [{ ...gate, password: 'hidden' }] });
    const profiles = ConnectionProfileManager.exportProfiles();
    expect(JSON.parse(profiles)).toMatchObject({ kind: 'r-shell-profiles', version: 6 });
    expect(profiles).not.toContain('hidden');
    await exportAllConfig();
    expect(JSON.parse(mockWriteTextFile.mock.calls[0][1]).version).toBe(6);
    mockWriteTextFile.mockClear();
    ConnectionStorageManager.saveConnection({ ...saved, jumpHosts: [gate] });
    await exportAllConfig();
    const raw = mockWriteTextFile.mock.calls[0][1];
    const full = JSON.parse(raw);
    expect(full).toMatchObject({ version: 6, kind: 'r-shell-config' });
    expect(full).not.toHaveProperty('data');
    const standalone = ConnectionStorageManager.exportConnections();
    expect(JSON.parse(standalone)).toEqual({ version: 6, kind: 'r-shell-connections', configuration: full.configuration.connections });
    localStorage.clear();
    ConnectionStorageManager.importConnections(standalone);
    ConnectionProfileManager.importProfiles(profiles);
    expect(ConnectionStorageManager.getConnections().at(-1)).toMatchObject(saved);
    expect(ConnectionProfileManager.getProfiles().at(-1)).toMatchObject({ jumpHosts: [gate] });
    localStorage.clear();
    mockReadTextFile.mockResolvedValue(raw);
    await importAllConfig();
    expect(ConnectionStorageManager.getConnections().at(-1)).toMatchObject(saved);
    expect(ConnectionProfileManager.getProfiles().at(-1)).toMatchObject({ jumpHosts: [gate] });
  });

  it('preserves a constrained first hop in standalone and full v7 backups', async () => {
    const { exportAllConfig, importAllConfig } = await import('../lib/config-export-import');
    const hop = { ...gate, addressFamily: 'inet6' } as const;
    ConnectionProfileManager.saveProfile({ ...route, authMethod: 'password', jumpHosts: [hop] });
    const profiles = ConnectionProfileManager.exportProfiles();
    expect(JSON.parse(profiles)).toMatchObject({ kind: 'r-shell-profiles', version: 7 });
    await exportAllConfig();
    expect(JSON.parse(mockWriteTextFile.mock.calls[0][1]).version).toBe(7);
    mockWriteTextFile.mockClear();
    ConnectionStorageManager.saveConnection({ ...route, jumpHosts: [hop] });
    const connections = ConnectionStorageManager.exportConnections();
    expect(JSON.parse(connections)).toMatchObject({ kind: 'r-shell-connections', version: 7 });
    await exportAllConfig();
    const check = () => {
      expect(ConnectionStorageManager.getConnections().at(-1)?.jumpHosts).toEqual([hop]);
      expect(ConnectionProfileManager.getProfiles().at(-1)?.jumpHosts).toEqual([hop]);
    };
    localStorage.clear();
    ConnectionStorageManager.importConnections(connections);
    ConnectionProfileManager.importProfiles(profiles);
    check();
    localStorage.clear();
    mockReadTextFile.mockResolvedValue(mockWriteTextFile.mock.calls[0][1]);
    await importAllConfig();
    check();
  });

  it.each([
    [6, { jumpHosts: [{ ...gate, addressFamily: 'inet' }] }],
    [7, { addressFamily: 'inet' }],
    [7, { jumpHosts: [{ ...gate, addressFamily: 'any' }] }],
    [7, { jumpHosts: [gate, { ...gate, addressFamily: 'inet6' }] }],
    [8, { jumpHosts: [gate] }],
  ] as const)('rejects unsupported jump settings or archive versions before writes (%#)', async (version, fields) => {
    const { applyConfigBundle } = await import('../lib/config-export-import');
    const row = { ...route, id: 'test', createdAt: '2020', ...fields } as ConnectionData;
    const connections = { connections: [row], folders: [] };
    const before = { ...localStorage };
    expect(() => ConnectionStorageManager.importConnections(JSON.stringify({
      kind: 'r-shell-connections', version, configuration: connections,
    }))).toThrow();
    expect(() => ConnectionProfileManager.importProfiles(JSON.stringify({
      kind: 'r-shell-profiles', version, profiles: [row],
    }))).toThrow();
    await expect(applyConfigBundle({ version, exportedAt: '', appVersion: '', data: { connections } })).rejects.toThrow();
    expect({ ...localStorage }).toEqual(before);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it.each([{ loginPolicy: 'manual' }, { tunnelLoginPolicy: 'auto' }, { jumpHosts: [gate] }])(
    'rejects policy fields in old envelopes before any writes (%#)', async fields => {
      const { applyConfigBundle } = await import('../lib/config-export-import');
      const row = { ...route, id: 'old', createdAt: '2020', ...fields } as ConnectionData;
      const connections = { connections: [row], folders: [] };
      const before = { ...localStorage };
      expect(() => ConnectionStorageManager.importConnections(JSON.stringify(connections))).toThrow();
      expect(() => ConnectionProfileManager.importProfiles(JSON.stringify([row]))).toThrow();
      await expect(applyConfigBundle({ version: 5, exportedAt: '', appVersion: '', data: { connections } })).rejects.toThrow();
      expect({ ...localStorage }).toEqual(before);
      expect(mockInvoke).not.toHaveBeenCalledWith('managed_backup_stage', expect.anything());
    });

  it('guards standalone replacements and prevents a backup from silently dropping a manual hop or profile', async () => {
    const { applyConfigBundle } = await import('../lib/config-export-import');
    const row = ConnectionStorageManager.saveConnection({ ...route, jumpHosts: [gate] });
    const profile = ConnectionProfileManager.saveProfile({ ...route, authMethod: 'password', loginPolicy: 'manual' });
    const incoming = { ...row, jumpHosts: [] };
    const settings = { autoReconnect: false, restoreSessionsOnStartup: false };
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    const before = { ...localStorage };
    expect(() => ConnectionStorageManager.importConnections(JSON.stringify({ connections: [incoming] }))).toThrow(/review required/);
    expect(() => ConnectionProfileManager.importProfiles('[]')).toThrow(/review required/);
    const bundle: ConfigBundle = { version: 6, exportedAt: '', appVersion: '', data: {
      connections: { connections: [incoming], folders: [] }, profiles: [{ ...profile, loginPolicy: 'auto' }],
      appSettings: { autoReconnect: true, restoreSessionsOnStartup: true },
    } };
    const confirmLoginPolicy = vi.fn(async () => false);
    await expect(applyConfigBundle(bundle)).rejects.toThrow(/review required/);
    await expect(applyConfigBundle(bundle, { confirmLoginPolicy })).rejects.toThrow(/cancelled/);
    expect(confirmLoginPolicy).toHaveBeenCalledWith([
      expect.objectContaining({ endpoint: 'ops@gate:22', effect: 'removed' }),
      expect.objectContaining({ endpoint: 'ops@app:22', effect: 'auto' }),
    ]);
    expect({ ...localStorage }).toEqual(before);
    expect(mockInvoke).not.toHaveBeenCalledWith('managed_backup_stage', expect.anything());
    await applyConfigBundle(bundle, { confirmLoginPolicy: async () => true });
    expect(ConnectionStorageManager.getConnections()).toMatchObject([{ jumpHosts: [] }]);
    expect(ConnectionProfileManager.getProfiles()).toMatchObject([{ loginPolicy: 'auto' }]);
    expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!)).toMatchObject(settings);
    expect(mockInvoke).not.toHaveBeenCalledWith('ssh_connect', expect.anything());
  });

  it('retains a concurrent account edit when consent or backup staging becomes stale', async () => {
    const { applyConfigBundle } = await import('../lib/config-export-import');
    const saved = ConnectionStorageManager.saveConnection({ ...route, jumpHosts: [gate] });
    const bundle: ConfigBundle = { version: 6, appVersion: '', exportedAt: '', data: {
      connections: { connections: [{ ...saved, jumpHosts: [] }], folders: [] },
    } };
    const edit = (username: string) => {
      localStorage.setItem('r-shell-connections', JSON.stringify([{ ...saved, username }]));
    };
    await expect(applyConfigBundle(bundle, { confirmLoginPolicy: async () => {
      edit('first'); return true;
    } })).rejects.toThrow(/stale/);
    expect(mockInvoke).not.toHaveBeenCalledWith('managed_backup_stage', expect.anything());
    mockInvoke.mockImplementation(async (command: unknown) => { if (command === 'managed_backup_stage') edit('second'); });
    await expect(applyConfigBundle(bundle, { confirmLoginPolicy: async () => true })).rejects.toThrow(/stale/);
    expect(mockInvoke).toHaveBeenCalledWith('managed_backup_finish', expect.anything());
    expect(mockInvoke).not.toHaveBeenCalledWith('managed_backup_commit', expect.anything());
    expect(ConnectionStorageManager.getConnections()).toMatchObject([{ username: 'second', jumpHosts: [gate] }]);
  });

  it('keeps RDP without audio in the original formats and omits clipboard consent', async () => {
    const { exportAllConfig } = await import('../lib/config-export-import');
    ConnectionStorageManager.saveConnection({ name: 'Target', ...rdp, rdpClipboard: true });
    await exportAllConfig();
    const full = JSON.parse(mockWriteTextFile.mock.calls[0][1]);
    expect(full.version).toBe(1);
    expect(full.data.connections.connections.at(-1)).not.toHaveProperty('rdpClipboard');
    expect(JSON.parse(ConnectionStorageManager.exportConnections())).toEqual(full.data.connections);
  });

  it('still imports connections-only files written before the format change', () => {
    const saved = ConnectionStorageManager.saveConnection({ name: 'Console', ...serial });
    localStorage.clear();
    expect(ConnectionStorageManager.importConnections(JSON.stringify({ connections: [saved] }))).toBe(1);
    expect(ConnectionStorageManager.getConnections()[0]).toMatchObject(serial);
  });

  it.each([
    serial, { ...serial, serialDevice: 'COM4', baudRate: 115200 },
    { ...rdp, rdpAudio: true }, { ...rdp, rdpAudio: false },
  ])('protects mixed full and connections-only archives with the v4 envelope (%#)', async fields => {
    const { exportAllConfig, importAllConfig } = await import('../lib/config-export-import');
    ConnectionStorageManager.saveConnection({ name: 'Target', ...fields });
    await exportAllConfig();
    const raw = mockWriteTextFile.mock.calls[0][1];
    const full = JSON.parse(raw);
    expect(full).toMatchObject({ version: 4, kind: 'r-shell-config' });
    expect(full).not.toHaveProperty('data');
    const standalone = ConnectionStorageManager.exportConnections();
    expect(JSON.parse(standalone)).toEqual({ version: 4, kind: 'r-shell-connections', configuration: full.configuration.connections });

    localStorage.clear();
    expect(ConnectionStorageManager.importConnections(standalone)).toBe(3);
    expect(ConnectionStorageManager.getConnections().at(-1)).toMatchObject(fields);
    localStorage.clear();
    mockReadTextFile.mockResolvedValue(raw);
    expect(await importAllConfig()).toMatchObject({ connections: 3, profiles: 1 });
    expect(ConnectionStorageManager.getConnections().at(-1)).toMatchObject(fields);
  });

  it('keeps classic VNC on v1 and protects a mixed Mac and Web archive with v5', async () => {
    const { exportAllConfig, importAllConfig } = await import('../lib/config-export-import');
    const vnc = { name: 'Desktop', protocol: 'VNC', host: 'mac.test', username: 'user', port: 5900 };
    ConnectionStorageManager.saveConnection(vnc);
    await exportAllConfig();
    expect(JSON.parse(mockWriteTextFile.mock.calls[0][1]).version).toBe(1);
    expect(JSON.parse(ConnectionStorageManager.exportConnections())).not.toHaveProperty('version');
    ConnectionStorageManager.saveConnection(web);
    const mac = { ...vnc, name: 'Mac', vncAuth: 'macos', askForPassword: true } as const;
    ConnectionStorageManager.saveConnection(mac);
    await exportAllConfig();
    const raw = mockWriteTextFile.mock.calls[1][1];
    const full = JSON.parse(raw);
    expect(full).toMatchObject({ version: 5, kind: 'r-shell-config' });
    const standalone = ConnectionStorageManager.exportConnections();
    expect(JSON.parse(standalone)).toEqual({ version: 5, kind: 'r-shell-connections', configuration: full.configuration.connections });
    localStorage.clear();
    expect(ConnectionStorageManager.importConnections(standalone)).toBe(5);
    expect(ConnectionStorageManager.getConnections().at(-1)).toMatchObject(mac);
    localStorage.clear();
    mockReadTextFile.mockResolvedValue(raw);
    expect(await importAllConfig()).toMatchObject({ connections: 5 });
    expect(ConnectionStorageManager.getConnections().slice(-2)).toMatchObject([web, mac]);
  });

  it.each([1, 2, 3, 4])('rejects Mac authentication under a v%i envelope before staging changes', async version => {
    const { importAllConfig } = await import('../lib/config-export-import');
    const connection = { name: 'Mac', protocol: 'VNC', host: 'mac.test', username: 'user', port: 5900, vncAuth: 'macos' };
    const connections = { connections: [connection], folders: [] };
    const data = { connections };
    const before = { ...localStorage };
    mockReadTextFile.mockResolvedValue(JSON.stringify(version === 1 ? { version, data }
      : { version, kind: 'r-shell-config', configuration: data }));
    await expect(importAllConfig()).rejects.toThrow();
    const standalone = version === 1 ? connections : { version, kind: 'r-shell-connections', configuration: connections };
    expect(() => ConnectionStorageManager.importConnections(JSON.stringify(standalone))).toThrow();
    expect({ ...localStorage }).toEqual(before);
    expect(mockInvoke).not.toHaveBeenCalledWith('managed_backup_stage', expect.anything());
  });

  it('selects v4 for a profile carrying an explicit audio preference', async () => {
    const { exportAllConfig } = await import('../lib/config-export-import');
    const profile = { ...ConnectionProfileManager.getProfiles()[0], rdpAudio: false };
    localStorage.setItem('r-shell-connection-profiles', JSON.stringify([profile]));
    await exportAllConfig();
    expect(JSON.parse(mockWriteTextFile.mock.calls[0][1])).toMatchObject({
      version: 4, configuration: { profiles: [{ rdpAudio: false }] },
    });
  });

  it.each([1, 2, 3])('still reads Serial and RDP audio from pre-release v%i backups', async version => {
    const { importAllConfig } = await import('../lib/config-export-import');
    const rows = [serial, { ...rdp, rdpAudio: false }].map(row => ({
      ...row, name: row.protocol, id: row.protocol, createdAt: '2026-01-02',
    }));
    const data = { connections: { connections: rows, folders: [] } };
    const header = { version, appVersion: 'fixture', exportedAt: '2026-01-02' };
    mockReadTextFile.mockResolvedValue(JSON.stringify(version === 1 ? { ...header, data }
      : { ...header, kind: 'r-shell-config', configuration: data }));
    expect(await importAllConfig()).toMatchObject({ connections: 2 });
    expect(ConnectionStorageManager.getConnections()).toMatchObject([serial, { ...rdp, rdpAudio: false }]);
  });

  it('round-trips a mixed configuration in the v4 envelope under a fresh connection ID', async () => {
    const { exportAllConfig, importAllConfig } = await import('../lib/config-export-import');
    const saved = ConnectionStorageManager.saveConnection({ ...web, favorite: true });
    ConnectionStorageManager.updateLastConnected(saved.id);
    await exportAllConfig();
    const raw = mockWriteTextFile.mock.calls[0][1];
    const disk = JSON.parse(raw);
    expect(disk).toMatchObject({ version: 4, kind: 'r-shell-config' });
    expect(disk).not.toHaveProperty('data');
    expect(disk.configuration.connections.connections.at(-1)).toMatchObject(web);
    expect(disk.configuration.connections.connections.at(-1)).not.toHaveProperty('lastConnected');
    expect(disk.configuration.credentials).toBeUndefined();

    localStorage.clear();
    mockReadTextFile.mockResolvedValue(raw);
    expect(await importAllConfig()).toMatchObject({ connections: 3, profiles: 1, credentials: 0 });
    const restored = ConnectionStorageManager.getConnections().find(c => c.protocol === 'WEB')!;
    expect(restored).toMatchObject({ ...web, favorite: true });
    expect(restored.id).not.toEqual(saved.id);
    expect(mockInvoke).toHaveBeenCalledWith('managed_backup_commit', expect.anything());
  });

  it.each([1, 2, 3, 8])('rejects Web connections in a v%i file before writing anything', async (version) => {
    const { pickConfigBundle, applyConfigBundle } = await import('../lib/config-export-import');
    const data = { connections: { connections: [{ ...web, id: 'w', createdAt: '2026-01-02' }], folders: [] } };
    const header = { version, appVersion: 'fixture', exportedAt: '2026-01-02' };
    mockReadTextFile.mockResolvedValue(JSON.stringify(version === 1 ? { ...header, data }
      : { ...header, kind: 'r-shell-config', configuration: data }));
    const before = { ...localStorage };
    await expect(pickConfigBundle()).rejects.toThrow();
    await expect(applyConfigBundle({ ...header, data })).rejects.toThrow();
    expect({ ...localStorage }).toEqual(before);
    expect(mockInvoke).not.toHaveBeenCalledWith('managed_backup_stage', expect.anything());
  });

  it.each([
    { ...web, web: { ...web.web, url: 'file:///tmp/not-a-website' } },
    { ...web, web: { ...web.web, route: { kind: 'ssh' } } },
    { ...web, password: 'must never be imported' },
    { ...web, credentialId: 'local-id' },
    { ...web, protocol: 'SSH' },
    { protocol: 'SSH', jumpHosts: [web] },
  ])('rejects invalid Web metadata before staging any stores (%#)', async (connection) => {
    const { importAllConfig } = await import('../lib/config-export-import');
    mockReadTextFile.mockResolvedValue(JSON.stringify({
      version: 4, kind: 'r-shell-config', configuration: {
        language: 'pl', connections: { connections: [{ ...connection, id: 'w', createdAt: '2026-01-02' }], folders: [] },
      },
    }));
    const before = { ...localStorage };
    await expect(importAllConfig()).rejects.toThrow();
    expect({ ...localStorage }).toEqual(before);
    expect(mockInvoke).not.toHaveBeenCalledWith('managed_backup_stage', expect.anything());
  });

  it('never treats a profile as a Web connection', async () => {
    const { pickConfigBundle } = await import('../lib/config-export-import');
    mockReadTextFile.mockResolvedValue(JSON.stringify({
      version: 4, kind: 'r-shell-config', configuration: { profiles: [web] },
    }));
    await expect(pickConfigBundle()).rejects.toThrow();
  });
});

// ── importAllConfig ──────────────────────────────────────────────────────────

describe('importAllConfig', () => {
  /** Helper: build a valid config bundle JSON string */
  function buildBundleJSON(overrides?: Record<string, unknown>): string {
    const bundle = {
      version: 1,
      exportedAt: '2026-06-28T00:00:00.000Z',
      appVersion: '2.4.0',
      data: {
        connections: {
          connections: [
            {
              id: 'old-id-1',
              name: 'Imported SSH',
              host: '172.16.0.1',
              port: 22,
              username: 'admin',
              protocol: 'SSH',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
            {
              id: 'old-id-2',
              name: 'Imported FTP',
              host: '172.16.0.2',
              port: 21,
              username: 'ftp',
              protocol: 'FTP',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          folders: [
            {
              id: 'old-folder-1',
              name: 'Work',
              path: 'All Connections/Work',
              parentPath: 'All Connections',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
        profiles: [
          {
            id: 'old-profile-1',
            name: 'Imported Profile',
            host: '10.1.1.1',
            port: 22,
            username: 'root',
            authMethod: 'key',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        terminalAppearance: {
          ...defaultAppearanceSettings,
          fontSize: 18,
          theme: 'monokai',
        },
        editorConfig: {
          ...DEFAULT_EDITOR_CONFIG,
          fontSize: 15,
          lineNumbers: false,
        },
        appSettings: { theme: 'light', logLevel: 'debug' },
        language: 'en',
        ...overrides,
      },
    };
    return JSON.stringify(bundle);
  }

  it('returns null when user cancels the open dialog', async () => {
    mockOpen.mockResolvedValue(null);

    const { importAllConfig } = await import('../lib/config-export-import');
    const result = await importAllConfig();

    expect(result).toBeNull();
  });

  it('grants the fs plugin access to the imported file before reading it', async () => {
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockReadTextFile.mockResolvedValue(buildBundleJSON());

    const { importAllConfig } = await import('../lib/config-export-import');
    await importAllConfig(false);

    expect(mockInvoke).toHaveBeenCalledWith('authorize_local_file', {
      path: '/tmp/config.json',
    });
    // The grant has to reach the fs plugin before the read, otherwise the
    // import fails at runtime with "forbidden path".
    expect(mockInvoke.mock.invocationCallOrder[0]).toBeLessThan(
      mockReadTextFile.mock.invocationCallOrder[0],
    );
  });

  it('imports all categories in replace mode', async () => {
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockReadTextFile.mockResolvedValue(buildBundleJSON());

    const { importAllConfig } = await import('../lib/config-export-import');
    const result = await importAllConfig(false); // replace mode

    expect(result).not.toBeNull();
    expect(result!.connections).toBe(2);
    expect(result!.profiles).toBe(1);
    expect(result!.terminalAppearance).toBe(true);
    expect(result!.editorConfig).toBe(true);
    expect(result!.appSettings).toBe(true);
    expect(result!.language).toBe(true);

    // Verify localStorage was actually updated
    const connections = ConnectionStorageManager.getConnections();
    expect(connections.length).toBe(2);
    expect(connections.map(c => c.name)).toContain('Imported SSH');
    expect(connections.map(c => c.name)).toContain('Imported FTP');

    const profiles = ConnectionProfileManager.getProfiles();
    expect(profiles).toHaveLength(1);
    expect(profiles[0].name).toBe('Imported Profile');

    const appearance = loadAppearanceSettings();
    expect(appearance.fontSize).toBe(18);
    expect(appearance.theme).toBe('monokai');

    const editorCfg = loadEditorConfig();
    expect(editorCfg.fontSize).toBe(15);
    expect(editorCfg.lineNumbers).toBe(false);

    const appSettings = JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!);
    expect(appSettings.theme).toBe('light');

    expect(localStorage.getItem(LANGUAGE_KEY)).toBe('en');
  });

  it('imports all categories in merge mode (keeps existing + adds new)', async () => {
    // Seed already has 2 connections + 1 profile
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockReadTextFile.mockResolvedValue(buildBundleJSON());

    const { importAllConfig } = await import('../lib/config-export-import');
    const result = await importAllConfig(true); // merge mode

    expect(result).not.toBeNull();
    expect(result!.connections).toBe(2); // 2 new imported
    expect(result!.profiles).toBe(1); // 1 new imported

    // Existing connections should be preserved + new ones added
    const connections = ConnectionStorageManager.getConnections();
    expect(connections.length).toBeGreaterThanOrEqual(4); // 2 seeded + 2 imported
    const names = connections.map(c => c.name);
    expect(names).toContain('Work SSH');       // original
    expect(names).toContain('Imported SSH');   // imported
  });

  it('assigns new IDs to imported connections (no ID collision)', async () => {
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockReadTextFile.mockResolvedValue(buildBundleJSON());

    const { importAllConfig } = await import('../lib/config-export-import');
    await importAllConfig(false);

    const connections = ConnectionStorageManager.getConnections();
    const ids = connections.map(c => c.id);
    expect(ids).not.toContain('old-id-1');
    expect(ids).not.toContain('old-id-2');
  });

  it('throws on invalid JSON file', async () => {
    mockOpen.mockResolvedValue('/tmp/bad.json');
    mockReadTextFile.mockResolvedValue('not valid json{{{');

    const { importAllConfig } = await import('../lib/config-export-import');
    await expect(importAllConfig()).rejects.toThrow();
  });

  it('throws when bundle is missing version field', async () => {
    mockOpen.mockResolvedValue('/tmp/bad.json');
    mockReadTextFile.mockResolvedValue(JSON.stringify({ data: {} }));

    const { importAllConfig } = await import('../lib/config-export-import');
    await expect(importAllConfig()).rejects.toThrow(
      'Invalid config file: missing version or data block.',
    );
  });

  it('handles bundle with only some categories (partial import)', async () => {
    const partialBundle = JSON.stringify({
      version: 1,
      exportedAt: '2026-06-28T00:00:00.000Z',
      appVersion: '2.4.0',
      data: {
        language: 'en',
        // No connections, profiles, terminalAppearance, editorConfig, appSettings
      },
    });

    mockOpen.mockResolvedValue('/tmp/partial.json');
    mockReadTextFile.mockResolvedValue(partialBundle);

    const { importAllConfig } = await import('../lib/config-export-import');
    const result = await importAllConfig();

    expect(result).not.toBeNull();
    expect(result!.connections).toBe(0);
    expect(result!.profiles).toBe(0);
    expect(result!.terminalAppearance).toBe(false);
    expect(result!.editorConfig).toBe(false);
    expect(result!.appSettings).toBe(false);
    expect(result!.language).toBe(true);

    expect(localStorage.getItem(LANGUAGE_KEY)).toBe('en');
  });

  it('dispatches editor config changed event on import', async () => {
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockReadTextFile.mockResolvedValue(buildBundleJSON());

    const listener = vi.fn();
    window.addEventListener('rshell-editor-config-changed', listener);

    const { importAllConfig } = await import('../lib/config-export-import');
    await importAllConfig();

    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener('rshell-editor-config-changed', listener);
  });

  it('dispatches app settings changed event on import', async () => {
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockReadTextFile.mockResolvedValue(buildBundleJSON());

    const listener = vi.fn();
    window.addEventListener('sshClientSettingsChanged', listener);

    const { importAllConfig } = await import('../lib/config-export-import');
    await importAllConfig();

    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener('sshClientSettingsChanged', listener);
  });

  it('propagates readTextFile errors', async () => {
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockReadTextFile.mockRejectedValue(new Error('file not found'));

    const { importAllConfig } = await import('../lib/config-export-import');
    await expect(importAllConfig()).rejects.toThrow('file not found');
  });
});

// ── Round-trip (export → clear → import) ─────────────────────────────────────

describe('export/import round-trip', () => {
  it('exported config can be imported back with all data intact', async () => {
    // 1. Export
    mockSave.mockResolvedValue('/tmp/round-trip.json');
    mockWriteTextFile.mockResolvedValue(undefined);

    const { exportAllConfig } = await import('../lib/config-export-import');
    const exported = await exportAllConfig();
    expect(exported).toBe(true);

    // Grab what was written
    const json = mockWriteTextFile.mock.calls[0][1] as string;

    // 2. Clear everything
    localStorage.clear();
    ConnectionStorageManager.initialize();
    expect(ConnectionStorageManager.getConnections()).toHaveLength(0);
    expect(ConnectionProfileManager.getProfiles()).toHaveLength(0);

    // 3. Import the previously exported JSON
    mockOpen.mockResolvedValue('/tmp/round-trip.json');
    mockReadTextFile.mockResolvedValue(json);

    const { importAllConfig } = await import('../lib/config-export-import');
    const result = await importAllConfig(false);

    expect(result).not.toBeNull();
    expect(result!.connections).toBe(2);
    expect(result!.profiles).toBe(1);
    expect(result!.terminalAppearance).toBe(true);
    expect(result!.editorConfig).toBe(true);
    expect(result!.appSettings).toBe(true);
    expect(result!.language).toBe(true);

    // Verify data matches what was originally seeded
    const connections = ConnectionStorageManager.getConnections();
    expect(connections).toHaveLength(2);
    const names = connections.map(c => c.name).sort();
    expect(names).toEqual(['FTP Backup', 'Work SSH']);

    const sshConn = connections.find(c => c.name === 'Work SSH')!;
    expect(sshConn.authMethod).toBe('publickey');
    expect(sshConn.privateKeyPath).toBe('~/.ssh/id_ed25519');

    const ftpConn = connections.find(c => c.name === 'FTP Backup')!;
    expect(ftpConn.protocol).toBe('FTP');
    expect(ftpConn.ftpsEnabled).toBe(true);

    const profiles = ConnectionProfileManager.getProfiles();
    expect(profiles).toHaveLength(1);
    expect(profiles[0].name).toBe('Dev Profile');

    const appearance = loadAppearanceSettings();
    expect(appearance.fontSize).toBe(16);
    expect(appearance.theme).toBe('dracula');
    expect(appearance.cursorStyle).toBe('bar');

    const editorCfg = loadEditorConfig();
    expect(editorCfg.fontSize).toBe(13);
    expect(editorCfg.tabSize).toBe(4);
    expect(editorCfg.wordWrap).toBe(false);

    const appSettings = JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!);
    expect(appSettings.theme).toBe('dark');
    expect(appSettings.autoReconnect).toBe(true);

    expect(localStorage.getItem(LANGUAGE_KEY)).toBe('zh-CN');
  });
});

// ── credentials block (opt-in, passphrase-protected) ─────────────────────────

describe('credentials block', () => {
  /**
   * Readable test doubles: `v1:` seals are base64 of the secret, `b1:` blocks
   * carry the base64 passphrase so a wrong one fails like a GCM tag check.
   */
  function installCryptoMocks() {
    mockInvoke.mockImplementation(async (command: unknown, args: unknown) => {
      const a = (args ?? {}) as { secret?: string; sealed?: string; passphrase?: string };
      switch (command) {
        case 'credential_seal':
          return `v1:test:${btoa(encodeURIComponent(a.secret ?? ''))}`;
        case 'credential_open':
          return decodeURIComponent(atob((a.sealed ?? '').split(':')[2] ?? ''));
        case 'backup_seal':
          return `b1:salt:${btoa(a.passphrase ?? '')}:${btoa(encodeURIComponent(a.secret ?? ''))}`;
        case 'backup_open': {
          const [, , pass, payload] = (a.sealed ?? '').split(':');
          if (pass !== btoa(a.passphrase ?? '')) throw new Error('Failed to decrypt secret');
          return decodeURIComponent(atob(payload ?? ''));
        }
        default:
          return undefined;
      }
    });
  }

  const sealedPassword = `v1:test:${btoa(encodeURIComponent('hunter2'))}`;
  const sealedTunnel = `v1:test:${btoa(encodeURIComponent('bastion-pw'))}`;

  function seedSealedConnection(): void {
    const stored = ConnectionStorageManager.getConnections();
    stored.push({
      id: 'conn-sealed',
      name: 'Sealed Server',
      host: '10.0.0.9',
      port: 22,
      username: 'root',
      protocol: 'SSH',
      authMethod: 'password',
      createdAt: '2026-01-01T00:00:00.000Z',
      password: sealedPassword,
      tunnelPassword: sealedTunnel,
    } as ConnectionData);
    localStorage.setItem('r-shell-connections', JSON.stringify(stored));
  }

  async function exportWithPassphrase(passphrase?: string): Promise<string> {
    mockSave.mockResolvedValue('/tmp/config.json');
    mockWriteTextFile.mockResolvedValue(undefined);
    const { exportAllConfig } = await import('../lib/config-export-import');
    await exportAllConfig({ credentialsPassphrase: passphrase });
    return mockWriteTextFile.mock.calls[0][1] as string;
  }

  beforeEach(() => {
    installCryptoMocks();
    seedSealedConnection();
  });

  describe('shared credential archives', () => {
    const store = 'r-shell-shared-credentials';
    const entry = { id: 'live-id', name: 'Fleet login', domain: 'corp', username: 'ops', updatedAt: '2026-01-02',
      notes: 'Only in encrypted block', password: sealedPassword };
    beforeEach(() => {
      localStorage.setItem(store, JSON.stringify([entry]));
      const target = { ...ConnectionStorageManager.getConnections()[0], id: 'one', name: 'Shared target',
        authMethod: 'password', credentialId: entry.id, proxyCredentialId: entry.id, sudoCredentialId: entry.id,
        jumpHosts: [{ host: 'jump', port: 22, username: 'ops', authMethod: 'password', credentialId: entry.id }] };
      localStorage.setItem('r-shell-connections', JSON.stringify([target, { ...target, id: 'two' }]));
      localStorage.setItem('r-shell-connection-profiles', JSON.stringify([{ ...target, id: 'p' }]));
      mockOpen.mockResolvedValue('/tmp/config.json');
    });

    it('keeps plain exports and skipped imports free of usable links and asks for missing credentials', async () => {
      const plain = await exportWithPassphrase();
      for (const secret of [entry.id, entry.notes, entry.name, entry.password]) expect(plain).not.toContain(secret);
      expect(JSON.parse(plain).configuration.connections.connections[0]).toMatchObject({
        askForPassword: true, proxyCredentialId: '?', jumpHosts: [{ credentialId: '?' }],
      });
      mockWriteTextFile.mockClear();
      const protectedFile = await exportWithPassphrase('test');
      mockReadTextFile.mockResolvedValue(protectedFile);
      const { importAllConfig } = await import('../lib/config-export-import');
      await importAllConfig(false);
      const result = ConnectionStorageManager.getConnections()[0];
      expect(result).toMatchObject({ askForPassword: true, proxyCredentialId: '?' });
      expect(result.credentialId).toBeUndefined();
      expect(result.sudoCredentialId).toBeUndefined();
      expect(JSON.parse(localStorage.getItem(store)!)).toEqual([entry]);
      expect(ConnectionProfileManager.getProfiles()[0].credentialId).toBeUndefined();
    });

    it('exports current linked usernames and RDP domains without opening or copying secrets', async () => {
      const [target] = ConnectionStorageManager.getConnections();
      localStorage.setItem('r-shell-connections', JSON.stringify([
        { ...target, protocol: 'RDP', domain: 'old-domain', username: 'old-login', rdpClipboard: true },
        { ...target, id: 'ssh', tunnelCredentialId: entry.id, tunnelUsername: 'old-tunnel' },
      ]));
      localStorage.setItem(store, JSON.stringify([{ ...entry, username: 'current-login', domain: 'new-domain' }]));
      const plain = await exportWithPassphrase();
      const connections = ConnectionStorageManager.exportConnections();
      const profiles = ConnectionProfileManager.exportProfiles();
      for (const file of [plain, connections, profiles]) {
        for (const secret of [entry.id, entry.name, entry.notes, entry.password, 'hunter2', 'v1:']) {
          expect(file).not.toContain(secret);
        }
      }
      expect(mockInvoke).not.toHaveBeenCalledWith('credential_open', expect.anything());
      const config = JSON.parse(plain).configuration;
      expect(config.credentials).toBeUndefined();
      expect(config.connections.connections[0]).not.toHaveProperty('rdpClipboard');
      expect(ConnectionStorageManager.getConnections()[0].rdpClipboard).toBe(true);
      expect(JSON.parse(connections)).toEqual(config.connections);
      expect(JSON.parse(profiles)).toEqual(config.profiles);
      expect(ConnectionStorageManager.getConnections()[0].username).toBe('old-login');

      localStorage.clear();
      mockReadTextFile.mockResolvedValue(plain);
      const { importAllConfig } = await import('../lib/config-export-import');
      await importAllConfig(false);
      const [rdp, ssh] = ConnectionStorageManager.getConnections();
      expect(rdp).toMatchObject({ username: 'current-login', domain: 'new-domain', askForPassword: true });
      expect(ssh).toMatchObject({ username: 'current-login', tunnelUsername: 'current-login',
        proxyUsername: 'current-login', jumpHosts: [{ username: 'current-login' }] });
      expect(ConnectionProfileManager.getProfiles()[0]).toMatchObject({
        username: 'current-login', jumpHosts: [{ username: 'current-login' }],
      });
    });

    it('keeps plain exports in the original format when no owner references the vault', async () => {
      seedLocalStorage();
      localStorage.setItem(store, JSON.stringify([entry]));
      const plain = await exportWithPassphrase();
      expect(JSON.parse(plain).version).toBe(1);
      expect(plain).not.toContain(entry.id);
      expect(plain).not.toContain(entry.name);
    });

    it.each([
      ['loginPolicy', 'manual', 'auto', 6],
      ['addressFamily', 'inet', 'inet6', 7],
    ] as const)('binds the jump host %s to encrypted credentials even within one version', async (field, original, changed, version) => {
      const { importAllConfig, WrongPassphraseError } = await import('../lib/config-export-import');
      const rows = ConnectionStorageManager.getConnections();
      Object.assign(rows[0].jumpHosts![0], { [field]: original });
      localStorage.setItem('r-shell-connections', JSON.stringify(rows));
      const raw = await exportWithPassphrase('test');
      const disk = JSON.parse(raw);
      expect(disk.version).toBe(version);
      disk.configuration.connections.connections[0].jumpHosts[0][field] = changed;
      mockReadTextFile.mockResolvedValue(JSON.stringify(disk));
      await expect(importAllConfig(false, 'test')).rejects.toThrow(WrongPassphraseError);
      expect(mockInvoke).not.toHaveBeenCalledWith('managed_backup_stage', expect.anything());
      localStorage.clear();
      mockReadTextFile.mockResolvedValue(raw);
      await importAllConfig(false, 'test');
      expect(ConnectionStorageManager.getConnections()[0].jumpHosts![0][field]).toBe(original);
    });

    it('authenticates the VNC mode and remaps a protected Mac account in v5', async () => {
      const { importAllConfig, WrongPassphraseError } = await import('../lib/config-export-import');
      const mac = { name: 'Mac', protocol: 'VNC', host: 'mac.test', username: 'ops', port: 5900, vncAuth: 'macos' } as const;
      ConnectionStorageManager.saveConnection({ ...mac, password: sealedPassword });
      ConnectionStorageManager.saveConnection({ ...mac, credentialId: entry.id });
      const raw = await exportWithPassphrase('test');
      const disk = JSON.parse(raw);
      expect(disk.version).toBe(5);
      expect(raw).not.toContain(sealedPassword);
      delete disk.configuration.connections.connections.at(-2).vncAuth;
      mockReadTextFile.mockResolvedValue(JSON.stringify(disk));
      await expect(importAllConfig(false, 'test')).rejects.toThrow(WrongPassphraseError);
      localStorage.clear();
      mockReadTextFile.mockResolvedValue(raw);
      await importAllConfig(false, 'test');
      const [direct, linked] = ConnectionStorageManager.getConnections().slice(-2);
      expect(direct).toMatchObject({ ...mac, password: sealedPassword });
      expect(linked).toMatchObject({ ...mac, credentialId: JSON.parse(localStorage.getItem(store)!)[0].id });
      expect(linked.credentialId).not.toBe(entry.id);
    });

    it('authenticates Web URLs with the rest of a v4 shared-credential and managed-key backup', async () => {
      const { exportAllConfig, importAllConfig, WrongPassphraseError } = await import('../lib/config-export-import');
      const crypto = mockInvoke.getMockImplementation()!;
      const sealed = 'b1:salt:nonce:managed';
      mockInvoke.mockImplementation(async (command: unknown, args: unknown) =>
        command === 'managed_backup_export' ? sealed : crypto(command, args));
      ConnectionStorageManager.saveConnection(web);
      mockSave.mockResolvedValue('/tmp/config.json');
      await exportAllConfig({ credentialsPassphrase: 'test', managedKeys: { passphrase: 'test', expectedIds: [] } });
      const raw = mockWriteTextFile.mock.calls[0][1];
      const disk = JSON.parse(raw);
      expect(disk.version).toBe(4);
      expect(disk.configuration.managedKeys).toBe(sealed);
      disk.configuration.connections.connections.at(-1).web.url += '/changed';
      mockReadTextFile.mockResolvedValue(JSON.stringify(disk));
      const before = { ...localStorage };
      await expect(importAllConfig(false, 'test')).rejects.toThrow(WrongPassphraseError);
      expect({ ...localStorage }).toEqual(before);
      expect(mockInvoke).not.toHaveBeenCalledWith('managed_backup_stage', expect.anything());

      localStorage.clear();
      mockReadTextFile.mockResolvedValue(raw);
      expect(await importAllConfig(false, 'test')).toMatchObject({ connections: 3, credentials: 2 });
      const [ssh, , site] = ConnectionStorageManager.getConnections();
      expect(ssh.credentialId).toEqual(JSON.parse(localStorage.getItem(store)!)[0].id);
      expect(site).toMatchObject(web);
      expect(site).not.toHaveProperty('credentialId');
      expect(mockInvoke).toHaveBeenCalledWith('managed_backup_stage', expect.objectContaining({ sealed }));
    });

    it('authenticates references, re-seals one account and remaps every owner without overwriting local entries', async () => {
      const archive = await exportWithPassphrase('test');
      const disk = JSON.parse(archive);
      expect(disk.version).toBe(3);
      for (const secret of [entry.id, entry.notes, entry.name, entry.password, 'hunter2']) expect(archive).not.toContain(secret);
      const archiveId = disk.configuration.connections.connections[0].credentialId;
      const { importAllConfig, WrongPassphraseError } = await import('../lib/config-export-import');
      const before = { ...localStorage };
      disk.configuration.connections.connections[0].credentialId = entry.id;
      mockReadTextFile.mockResolvedValue(JSON.stringify(disk));
      await expect(importAllConfig(false, 'test')).rejects.toThrow(WrongPassphraseError);
      expect({ ...localStorage }).toEqual(before);
      mockReadTextFile.mockResolvedValue(archive);
      expect((await importAllConfig(false, 'test'))?.credentials).toBe(2);
      const [old, restored] = JSON.parse(localStorage.getItem(store)!);
      expect(old).toEqual(entry);
      expect(restored).toEqual({ ...entry, id: expect.any(String) });
      expect([entry.id, archiveId]).not.toContain(restored.id);
      for (const row of [...ConnectionStorageManager.getConnections(), ...ConnectionProfileManager.getProfiles()]) {
        expect(row).toMatchObject({ credentialId: restored.id, proxyCredentialId: restored.id,
          sudoCredentialId: restored.id, jumpHosts: [{ credentialId: restored.id }] });
        expect(row.password).toBeUndefined();
      }
      expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === 'credential_seal')).toHaveLength(1);
      expect(mockInvoke).toHaveBeenCalledWith('managed_backup_stage', expect.objectContaining({
        before: expect.objectContaining({ [store]: JSON.stringify([entry]) }),
      }));
      expect(mockInvoke).toHaveBeenCalledWith('managed_backup_commit', expect.objectContaining({
        after: expect.objectContaining({ [store]: JSON.stringify([old, restored]) }),
      }));
    });

    it('does not authorize a local credential by ID through standalone JSON import', () => {
      const raw = localStorage.getItem('r-shell-connections')!;
      ConnectionStorageManager.importConnections('{"connections":' + raw + '}');
      ConnectionProfileManager.importProfiles(raw);
      for (const row of [...ConnectionStorageManager.getConnections(), ...ConnectionProfileManager.getProfiles()]) {
        expect(JSON.stringify(row)).not.toContain(entry.id);
        expect(row.askForPassword).toBe(true);
      }
    });
  });

  it('is absent unless a passphrase was given', async () => {
    const bundle = JSON.parse(await exportWithPassphrase());
    expect(bundle.data.credentials).toBeUndefined();
  });

  it('moves every stored secret into one passphrase-sealed block', async () => {
    const text = await exportWithPassphrase('correct horse');
    const bundle = JSON.parse(text);
    for (const c of bundle.data.connections.connections as ConnectionData[]) {
      expect(c.password).toBeUndefined();
      expect(c.tunnelPassword).toBeUndefined();
    }
    expect(bundle.data.credentials.format).toBe('r-shell-credentials-v2');
    expect(bundle.data.credentials.sealed).toMatch(/^b1:/);
    // Neither the plaintext nor the machine-bound ciphertext leaks elsewhere.
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain(sealedPassword);
    const payload = JSON.parse(decodeURIComponent(atob(bundle.data.credentials.sealed.split(':')[3])));
    expect(payload.connections['conn-sealed']).toEqual({ password: 'hunter2', tunnelPassword: 'bastion-pw' });
  });

  it('rejects credentials attached to Web connections inside the encrypted block', async () => {
    const { importAllConfig, WrongPassphraseError } = await import('../lib/config-export-import');
    const site = ConnectionStorageManager.saveConnection(web);
    const disk = JSON.parse(await exportWithPassphrase('test'));
    const encrypted = disk.configuration.credentials;
    const block = JSON.parse(decodeURIComponent(atob(encrypted.sealed.split(':')[3])));
    expect(block.connections[site.id]).toBeUndefined();
    block.connections[site.id] = { password: 'unexpected' };
    encrypted.sealed = `b1:salt:${btoa('test')}:${btoa(encodeURIComponent(JSON.stringify(block)))}`;
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockReadTextFile.mockResolvedValue(JSON.stringify(disk));
    const before = { ...localStorage };
    await expect(importAllConfig(false, 'test')).rejects.toThrow(WrongPassphraseError);
    expect({ ...localStorage }).toEqual(before);
    expect(mockInvoke).not.toHaveBeenCalledWith('managed_backup_stage', expect.anything());
  });

  it.each(['connection', 'jump host'])(
    'does not write a partial backup when a %s secret cannot be decrypted',
    async (location) => {
      const blocked = 'v1:test:blocked';
      const source = ConnectionStorageManager.getConnection('conn-sealed')!;
      if (location === 'connection') {
        source.password = blocked;
        delete source.tunnelPassword;
      } else {
        source.jumpHosts = [{
          host: 'jump.example.test', port: 22, username: 'jump',
          authMethod: 'publickey', passphrase: blocked,
        }];
      }
      localStorage.setItem('r-shell-connections', JSON.stringify([source]));
      const before = { ...localStorage };
      const crypto = mockInvoke.getMockImplementation()!;
      mockInvoke.mockImplementation(async (command: unknown, args: unknown) => {
        if (command === 'credential_open' && (args as { sealed?: string }).sealed === blocked) {
          throw new Error('Keychain access denied');
        }
        return crypto(command, args);
      });

      await expect(exportWithPassphrase('correct horse')).rejects.toThrow('Keychain access denied');
      expect(mockWriteTextFile).not.toHaveBeenCalled();
      expect(mockInvoke.mock.calls.filter(([command]) => command === 'backup_seal')).toHaveLength(0);
      expect({ ...localStorage }).toEqual(before);

      const opens = mockInvoke.mock.calls.filter(([command]) => command === 'credential_open').length;
      const plainBundle = JSON.parse(await exportWithPassphrase());
      expect(plainBundle.data.credentials).toBeUndefined();
      expect(mockWriteTextFile).toHaveBeenCalledOnce();
      expect(mockInvoke.mock.calls.filter(([command]) => command === 'credential_open')).toHaveLength(opens);
    },
  );

  it('restores the secrets sealed for this machine when the passphrase is right', async () => {
    const text = await exportWithPassphrase('correct horse');
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockReadTextFile.mockResolvedValue(text);

    const { importAllConfig, bundleHasCredentials } = await import('../lib/config-export-import');
    expect(bundleHasCredentials(JSON.parse(text))).toBe(true);
    const result = await importAllConfig(false, 'correct horse');

    expect(result?.credentials).toBe(1);
    const imported = ConnectionStorageManager.getConnections().find((c) => c.name === 'Sealed Server');
    expect(imported?.password).toBe(sealedPassword);
    expect(imported?.tunnelPassword).toBe(sealedTunnel);
    expect(JSON.stringify(ConnectionStorageManager.getConnections())).not.toContain('hunter2');
  });

  it.each([false, true])('round-trips jump-host secrets (target has secrets: %s)', async (hasTargetSecrets) => {
    const connection = ConnectionStorageManager.getConnection('conn-sealed')!;
    if (!hasTargetSecrets) {
      delete connection.password;
      delete connection.tunnelPassword;
    }
    connection.jumpHosts = [
      { host: 'auto.example.test', port: 22, username: 'auto', authMethod: 'auto' },
      {
        host: 'password.example.test', port: 2222, username: 'jump', authMethod: 'password',
        password: `v1:test:${btoa('jump-password')}`,
      },
      {
        host: 'key.example.test', port: 22, username: 'key', authMethod: 'publickey',
        passphrase: `v1:test:${btoa('jump-key-passphrase')}`,
      },
      { host: 'empty.example.test', port: 22, username: 'empty', authMethod: 'password', password: '' },
    ];
    localStorage.setItem('r-shell-connections', JSON.stringify([connection]));

    const text = await exportWithPassphrase('correct horse');
    const bundle = JSON.parse(text);
    expect(bundle.data.credentials).toBeDefined();
    for (const hop of bundle.data.connections.connections[0].jumpHosts) {
      expect(hop.password).toBeUndefined();
      expect(hop.passphrase).toBeUndefined();
    }
    expect(text).not.toContain('jump-password');
    expect(text).not.toContain('jump-key-passphrase');
    const payload = JSON.parse(decodeURIComponent(atob(bundle.data.credentials.sealed.split(':')[3])));
    expect(payload.connections['conn-sealed'].jumpHosts).toEqual([
      {}, { password: 'jump-password' }, { passphrase: 'jump-key-passphrase' }, { password: '' },
    ]);

    const { applyConfigBundle } = await import('../lib/config-export-import');
    localStorage.clear();
    const result = await applyConfigBundle(bundle, { credentialsPassphrase: 'correct horse' });
    expect(result.credentials).toBe(1);
    const imported = ConnectionStorageManager.getConnections()[0];
    expect(imported.id).not.toBe(connection.id);
    expect(imported.jumpHosts?.map((hop) => [hop.host, hop.port, hop.username]))
      .toEqual(connection.jumpHosts.map((hop) => [hop.host, hop.port, hop.username]));
    expect(imported.jumpHosts?.[1].password).toMatch(/^v1:/);
    expect(imported.jumpHosts?.[2].passphrase).toMatch(/^v1:/);
    expect(JSON.stringify(imported)).not.toContain('jump-password');
    await openConnectionSecrets(imported as unknown as Record<string, unknown>);
    expect(imported.password).toBe(hasTargetSecrets ? 'hunter2' : undefined);
    expect(imported.jumpHosts?.[0].password).toBeUndefined();
    expect(imported.jumpHosts?.[1].password).toBe('jump-password');
    expect(imported.jumpHosts?.[2].passphrase).toBe('jump-key-passphrase');
    expect(imported.jumpHosts?.[3].password).toBe('');

    const skipped = await applyConfigBundle(bundle, { skipCredentials: true });
    expect(skipped.credentials).toBe(0);
    for (const hop of ConnectionStorageManager.getConnections()[0].jumpHosts ?? []) {
      expect(hop.password).toBeUndefined();
      expect(hop.passphrase).toBeUndefined();
    }
  });

  it('preserves configured empty passwords while leaving absent passwords unconfigured', async () => {
    const empty = ConnectionStorageManager.saveConnection({
      name: 'Empty password', host: 'empty.example.test', port: 22,
      username: 'empty', protocol: 'SSH', authMethod: 'password', password: '',
    });
    const absent = ConnectionStorageManager.saveConnection({
      name: 'Absent password', host: 'absent.example.test', port: 22,
      username: 'absent', protocol: 'SSH', authMethod: 'password',
    });
    const text = await exportWithPassphrase('correct horse');
    const bundle = JSON.parse(text);
    const payload = JSON.parse(decodeURIComponent(atob(bundle.data.credentials.sealed.split(':')[3])));
    expect(payload.connections[empty.id].password).toBe('');
    expect(payload.connections[absent.id]).toBeUndefined();

    const { applyConfigBundle } = await import('../lib/config-export-import');
    await applyConfigBundle(bundle, { credentialsPassphrase: 'correct horse' });
    const imported = ConnectionStorageManager.getConnections();
    const restoredEmpty = imported.find((c) => c.name === empty.name)!;
    const restoredAbsent = imported.find((c) => c.name === absent.name)!;
    expect(connectionHasCredentials(restoredEmpty)).toBe(true);
    expect(connectionHasCredentials(restoredAbsent)).toBe(false);
    await openConnectionSecrets(restoredEmpty as unknown as Record<string, unknown>);
    expect(restoredEmpty.password).toBe('');
    expect(restoredAbsent.password).toBeUndefined();
  });

  it('restores blank secret fields as blank, not as saved secrets', async () => {
    // The connection dialog stores every secret field, the blank ones as ''.
    const blank = { passphrase: '', proxyPassword: '', tunnelPassphrase: '', vncPassword: '', sudoPassword: '' };
    localStorage.setItem('r-shell-connections', JSON.stringify([
      { ...ConnectionStorageManager.getConnection('conn-sealed')!, ...blank },
      {
        id: 'conn-blank', name: 'Blank Server', host: '10.0.0.10', port: 22, username: 'root',
        protocol: 'SSH', authMethod: 'password', createdAt: '2026-01-01T00:00:00.000Z',
        ...blank, password: '', tunnelPassword: '',
      },
    ]));
    const bundle = JSON.parse(await exportWithPassphrase('correct horse'));

    const { applyConfigBundle } = await import('../lib/config-export-import');
    const result = await applyConfigBundle(bundle, { credentialsPassphrase: 'correct horse' });

    // Only the connection with a real secret counts as restored.
    expect(result.credentials).toBe(1);
    const imported = ConnectionStorageManager.getConnections();
    const sealedServer = imported.find((c) => c.name === 'Sealed Server')!;
    expect(sealedServer.password).toBe(sealedPassword);
    expect(sealedServer.tunnelPassword).toBe(sealedTunnel);
    const blankServer = imported.find((c) => c.name === 'Blank Server')!;
    for (const field of ['passphrase', 'proxyPassword', 'sudoPassword'] as const) {
      // A sealed '' would show as "Saved and encrypted" and type a bare Enter as the sudo password.
      expect(sealedServer[field]).toBe('');
      expect(blankServer[field]).toBe('');
    }
    expect(blankServer.password).toBe('');
    expect(connectionHasCredentials(blankServer)).toBe(true);
  });

  it('serializes local sealing across connections before writing the import', async () => {
    const second = { ...ConnectionStorageManager.getConnection('conn-sealed')!, id: 'second' };
    localStorage.setItem('r-shell-connections', JSON.stringify([
      ...ConnectionStorageManager.getConnections(), second,
    ]));
    const bundle = JSON.parse(await exportWithPassphrase('correct horse'));
    const before = { ...localStorage };
    const crypto = mockInvoke.getMockImplementation()!;
    let active = 0;
    let peak = 0;
    mockInvoke.mockImplementation(async (command: unknown, args: unknown) => {
      if (command !== 'credential_seal') return crypto(command, args);
      active += 1;
      peak = Math.max(peak, active);
      expect({ ...localStorage }).toEqual(before);
      await new Promise((resolve) => setTimeout(resolve, 0));
      try {
        return await crypto(command, args);
      } finally {
        active -= 1;
      }
    });
    const { applyConfigBundle } = await import('../lib/config-export-import');
    const result = await applyConfigBundle(bundle, { credentialsPassphrase: 'correct horse' });
    expect(result.credentials).toBe(2);
    expect(peak).toBe(1);
  });

  it.each<[string, (bundle: ConfigBundle) => void]>([
    ['target host', (bundle) => { bundle.data.connections!.connections[0].host = 'attacker.example.test'; }],
    ['target port', (bundle) => { bundle.data.connections!.connections[0].port = 2222; }],
    ['target username', (bundle) => { bundle.data.connections!.connections[0].username = 'attacker'; }],
    ['target protocol', (bundle) => { bundle.data.connections!.connections[0].protocol = 'FTP'; }],
    ['proxy host', (bundle) => { bundle.data.connections!.connections[0].proxyHost = 'attacker.example.test'; }],
    ['legacy tunnel host', (bundle) => { bundle.data.connections!.connections[0].tunnelHost = 'attacker.example.test'; }],
    ['jump host', (bundle) => { bundle.data.connections!.connections[0].jumpHosts![0].host = 'attacker.example.test'; }],
    ['jump-host order', (bundle) => { bundle.data.connections!.connections[0].jumpHosts!.reverse(); }],
    ['profile association', (bundle) => { bundle.data.connections!.connections[0].profileId = 'another-profile'; }],
    ['profile host', (bundle) => { bundle.data.profiles![0].host = 'attacker.example.test'; }],
  ])('rejects modified %s before sealing or writing credentials', async (_name, mutate) => {
    const source = ConnectionStorageManager.getConnection('conn-sealed')!;
    source.proxyType = 'socks5';
    source.proxyHost = 'proxy.example.test';
    source.proxyPort = 1080;
    source.tunnelEnabled = true;
    source.tunnelHost = 'tunnel.example.test';
    source.profileId = ConnectionProfileManager.getProfiles()[0].id;
    source.jumpHosts = [
      { host: 'first.example.test', port: 22, username: 'first', authMethod: 'password', password: sealedTunnel },
      { host: 'second.example.test', port: 22, username: 'second', authMethod: 'publickey', passphrase: sealedPassword },
    ];
    localStorage.setItem('r-shell-connections', JSON.stringify([source]));
    const bundle: ConfigBundle = JSON.parse(await exportWithPassphrase('correct horse'));
    mutate(bundle);
    const before = { ...localStorage };
    const { applyConfigBundle, WrongPassphraseError } = await import('../lib/config-export-import');
    await expect(applyConfigBundle(bundle, { credentialsPassphrase: 'correct horse' }))
      .rejects.toBeInstanceOf(WrongPassphraseError);
    expect({ ...localStorage }).toEqual(before);
    expect(mockInvoke.mock.calls.filter(([command]) => command === 'credential_seal')).toHaveLength(0);
  });

  it('accepts reordered JSON object keys without changing authenticated metadata', async () => {
    const bundle = JSON.parse(await exportWithPassphrase('correct horse'));
    function reverseKeys(value: unknown): unknown {
      if (Array.isArray(value)) return value.map(reverseKeys);
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).reverse().map(([key, nested]) => [key, reverseKeys(nested)]));
    }
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockReadTextFile.mockResolvedValue(JSON.stringify(reverseKeys(bundle), null, 4));
    const { importAllConfig } = await import('../lib/config-export-import');
    const result = await importAllConfig(false, 'correct horse');
    expect(result?.credentials).toBe(1);
    expect(ConnectionStorageManager.getConnections().find((c) => c.name === 'Sealed Server')?.password)
      .toBe(sealedPassword);
  });

  it.each(['r-shell-credentials-v1', 'r-shell-credentials-v2'])(
    'rejects credentials without authenticated metadata even when labeled %s',
    async (format) => {
      const bundle = JSON.parse(await exportWithPassphrase('correct horse'));
      const payload = JSON.parse(decodeURIComponent(atob(bundle.data.credentials.sealed.split(':')[3])));
      const unbound = JSON.stringify({ connections: payload.connections });
      bundle.data.credentials = {
        format,
        sealed: `b1:salt:${btoa('correct horse')}:${btoa(encodeURIComponent(unbound))}`,
      };
      const before = { ...localStorage };
      const { applyConfigBundle, WrongPassphraseError } = await import('../lib/config-export-import');
      await expect(applyConfigBundle(bundle, { credentialsPassphrase: 'correct horse' }))
        .rejects.toBeInstanceOf(WrongPassphraseError);
      expect({ ...localStorage }).toEqual(before);
      const result = await applyConfigBundle(bundle, { skipCredentials: true });
      expect(result.credentials).toBe(0);
      expect(ConnectionStorageManager.getConnections().find((c) => c.name === 'Sealed Server')?.password)
        .toBeUndefined();
    },
  );

  it.each([
    null,
    'damaged block',
    {},
    { format: 'unknown-format', sealed: 'b1:salt:nonce:ciphertext' },
    { format: 'r-shell-credentials-v2', sealed: 'v1:salt:nonce:ciphertext' },
    { format: 'r-shell-credentials-v2', sealed: 'b1:salt:ciphertext' },
  ])('rejects damaged credential envelopes unless explicitly skipped: %j', async (credentials) => {
    const bundle = JSON.parse(await exportWithPassphrase('correct horse'));
    bundle.data.credentials = credentials;
    const before = { ...localStorage };
    const { applyConfigBundle, bundleHasCredentials, WrongPassphraseError } = await import('../lib/config-export-import');
    expect(bundleHasCredentials(bundle)).toBe(true);
    await expect(applyConfigBundle(bundle)).rejects.toBeInstanceOf(WrongPassphraseError);
    await expect(applyConfigBundle(bundle, { credentialsPassphrase: 'correct horse' }))
      .rejects.toBeInstanceOf(WrongPassphraseError);
    expect({ ...localStorage }).toEqual(before);

    const result = await applyConfigBundle(bundle, { skipCredentials: true });
    expect(result.connections).toBe(3);
    expect(result.credentials).toBe(0);
    expect(ConnectionStorageManager.getConnections().find((c) => c.name === 'Sealed Server')?.password)
      .toBeUndefined();
  });

  it.each([
    'not json',
    '{}',
    '{"connections":[]}',
    '{"connections":{"conn-sealed":{"password":5}}}',
    '{"connections":{"conn-sealed":{"jumpHosts":{}}}}',
    '{"connections":{"conn-sealed":{"jumpHosts":[null]}}}',
    '{"connections":{"conn-sealed":{"jumpHosts":[{"password":"unexpected hop"}]}}}',
  ])('rejects malformed decrypted credentials before writing: %s', async (plaintext) => {
    const bundle = JSON.parse(await exportWithPassphrase('correct horse'));
    const payload = JSON.parse(decodeURIComponent(atob(bundle.data.credentials.sealed.split(':')[3])));
    const malformed = plaintext === 'not json' ? plaintext : JSON.stringify({
      metadata: payload.metadata, ...JSON.parse(plaintext),
    });
    const before = { ...localStorage };
    const crypto = mockInvoke.getMockImplementation()!;
    mockInvoke.mockImplementation(async (command: unknown, args: unknown) =>
      command === 'backup_open' ? malformed : crypto(command, args));
    const { applyConfigBundle, WrongPassphraseError } = await import('../lib/config-export-import');
    await expect(applyConfigBundle(bundle, { credentialsPassphrase: 'correct horse' }))
      .rejects.toBeInstanceOf(WrongPassphraseError);
    expect({ ...localStorage }).toEqual(before);
  });

  it.each([false, true])(
    'strips secrets outside the encrypted block (restore credentials: %s)',
    async (restoreCredentials) => {
      const stored = ConnectionStorageManager.getConnections();
      const source = stored.find((c) => c.id === 'conn-sealed')!;
      source.jumpHosts = [{ host: 'jump.example.test', port: 22, username: 'jump', authMethod: 'password' }];
      const untrustedSource = { ...source, id: 'conn-untrusted', name: 'Untrusted credentials' };
      delete untrustedSource.password;
      delete untrustedSource.tunnelPassword;
      localStorage.setItem('r-shell-connections', JSON.stringify([...stored, untrustedSource]));
      const bundle = JSON.parse(await exportWithPassphrase('correct horse'));
      const connections = bundle.data.connections.connections as ConnectionData[];
      for (const connection of connections.filter((c) => c.id === 'conn-sealed' || c.id === 'conn-untrusted')) {
        connection.password = 'v1:foreign:password';
        connection.passphrase = 'untrusted plaintext';
        connection.jumpHosts![0].password = 'v1:foreign:jump-password';
        connection.jumpHosts![0].passphrase = 'untrusted jump passphrase';
      }
      mockOpen.mockResolvedValue('/tmp/config.json');
      mockReadTextFile.mockResolvedValue(JSON.stringify(bundle));

      const { importAllConfig } = await import('../lib/config-export-import');
      const result = await importAllConfig(false, restoreCredentials ? 'correct horse' : undefined);

      expect(result?.credentials).toBe(restoreCredentials ? 1 : 0);
      const imported = ConnectionStorageManager.getConnections();
      const restored = imported.find((c) => c.name === 'Sealed Server')!;
      expect(restored.password).toBe(restoreCredentials ? sealedPassword : undefined);
      expect(restored.tunnelPassword).toBe(restoreCredentials ? sealedTunnel : undefined);
      const untrusted = imported.find((c) => c.name === 'Untrusted credentials')!;
      expect(untrusted.password).toBeUndefined();
      expect(untrusted.tunnelPassword).toBeUndefined();
      for (const saved of [restored, untrusted]) {
        expect(saved.passphrase).toBeUndefined();
        expect(saved.jumpHosts?.[0].host).toBe('jump.example.test');
        expect(saved.jumpHosts?.[0].password).toBeUndefined();
        expect(saved.jumpHosts?.[0].passphrase).toBeUndefined();
      }
    },
  );

  describe('cloud sync storage settings', () => {
    const STORAGE = 'b1:salt:nonce:storage';

    /** Backend double: hands out one sealed storage block and answers restores. */
    function installSyncBackend({ exported = (): unknown => STORAGE, restore = (): unknown => true } = {}) {
      const crypto = mockInvoke.getMockImplementation()!;
      mockInvoke.mockImplementation(async (command: unknown, args: unknown) => {
        if (command === 'config_sync_export_storage') return exported();
        if (command === 'config_sync_import_storage') return restore();
        return crypto(command, args);
      });
    }
    const calls = (name: string) => mockInvoke.mock.calls.filter(([command]) => command === name);

    async function importBundle(json: string, options: { credentialsPassphrase?: string; skipCredentials?: boolean }) {
      const { applyConfigBundle } = await import('../lib/config-export-import');
      return applyConfigBundle(JSON.parse(json), options);
    }

    it('are sealed by the backend and exported next to the credentials block', async () => {
      installSyncBackend();
      const bundle = JSON.parse(await exportWithPassphrase('correct horse'));
      expect(calls('config_sync_export_storage')).toEqual([
        ['config_sync_export_storage', { passphrase: 'correct horse' }],
      ]);
      expect(bundle.data.credentials.syncStorage).toBe(STORAGE);
    });

    it('are exported even when no connection has a secret', async () => {
      localStorage.clear();
      installSyncBackend();
      const bundle = JSON.parse(await exportWithPassphrase('correct horse'));
      expect(bundle.data.credentials).toMatchObject({ format: 'r-shell-credentials-v2', syncStorage: STORAGE });
      expect(bundle.data.credentials.sealed).toMatch(/^b1:/);
    });

    it('are not requested without a passphrase', async () => {
      installSyncBackend();
      const bundle = JSON.parse(await exportWithPassphrase());
      expect(calls('config_sync_export_storage')).toHaveLength(0);
      expect(bundle.data.credentials).toBeUndefined();
    });

    it('are left out, without failing the export, when the sync state cannot be read', async () => {
      // Tauri rejects an invoke with the command's error string, not an Error.
      installSyncBackend({ exported: () => Promise.reject('SYNC_BUSY') });
      const bundle = JSON.parse(await exportWithPassphrase('correct horse'));
      expect(bundle.data.credentials.sealed).toMatch(/^b1:/);
      expect(bundle.data.credentials).not.toHaveProperty('syncStorage');
    });

    it('are restored last, with the passphrase, and reported in the result', async () => {
      let connectionsAtRestore: string | null = null;
      installSyncBackend({
        restore: () => {
          connectionsAtRestore = localStorage.getItem('r-shell-connections');
          return true;
        },
      });
      const json = await exportWithPassphrase('correct horse');
      localStorage.clear();
      const result = await importBundle(json, { credentialsPassphrase: 'correct horse' });
      expect(calls('config_sync_import_storage')).toEqual([
        ['config_sync_import_storage', { passphrase: 'correct horse', sealed: STORAGE }],
      ]);
      expect(connectionsAtRestore).not.toBeNull();
      expect(result).toMatchObject({ syncStorage: 'restored', connections: 3, credentials: 1 });
    });

    it('are reported as kept when this device has its own sync setup', async () => {
      installSyncBackend({ restore: () => false });
      const json = await exportWithPassphrase('correct horse');
      localStorage.clear();
      const result = await importBundle(json, { credentialsPassphrase: 'correct horse' });
      expect(result).toMatchObject({ syncStorage: 'kept', connections: 3, credentials: 1 });
    });

    it('are left alone when the credentials are skipped or the passphrase is wrong', async () => {
      installSyncBackend();
      const json = await exportWithPassphrase('correct horse');
      localStorage.clear();
      const { WrongPassphraseError } = await import('../lib/config-export-import');
      await expect(importBundle(json, { credentialsPassphrase: 'wrong' })).rejects.toBeInstanceOf(WrongPassphraseError);
      const result = await importBundle(json, { skipCredentials: true });
      expect(result.syncStorage).toBeNull();
      expect(calls('config_sync_import_storage')).toHaveLength(0);
    });

    it.each(['SYNC_EXPORT_UNREADABLE', 'SYNC_BUSY'])(
      'do not fail the import when the backend answers %s',
      async (code) => {
        installSyncBackend({ restore: () => Promise.reject(code) });
        const json = await exportWithPassphrase('correct horse');
        localStorage.clear();
        const result = await importBundle(json, { credentialsPassphrase: 'correct horse' });
        expect(result).toMatchObject({ syncStorage: null, connections: 3, credentials: 1 });
      },
    );

    it('ignore a storage value that is not a sealed block', async () => {
      installSyncBackend();
      const bundle = JSON.parse(await exportWithPassphrase('correct horse'));
      bundle.data.credentials.syncStorage = 'plain';
      localStorage.clear();
      const result = await importBundle(JSON.stringify(bundle), { credentialsPassphrase: 'correct horse' });
      expect(calls('config_sync_import_storage')).toHaveLength(0);
      expect(result).toMatchObject({ syncStorage: null, connections: 3 });
    });
  });

  it('rejects a wrong passphrase before writing anything', async () => {
    const text = await exportWithPassphrase('correct horse');
    const before = localStorage.getItem('r-shell-connections');
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockReadTextFile.mockResolvedValue(text);

    const { importAllConfig, WrongPassphraseError } = await import('../lib/config-export-import');
    await expect(importAllConfig(false, 'wrong horse')).rejects.toBeInstanceOf(WrongPassphraseError);
    expect(localStorage.getItem('r-shell-connections')).toBe(before);
  });

  it('skips the block without a passphrase and imports the rest', async () => {
    const text = await exportWithPassphrase('correct horse');
    mockOpen.mockResolvedValue('/tmp/config.json');
    mockReadTextFile.mockResolvedValue(text);

    const { importAllConfig } = await import('../lib/config-export-import');
    const result = await importAllConfig(false);

    expect(result?.credentials).toBe(0);
    expect(result?.connections).toBe(3);
    const imported = ConnectionStorageManager.getConnections().find((c) => c.name === 'Sealed Server');
    expect(imported).toBeDefined();
    expect(imported?.password).toBeUndefined();
  });
});

describe('managed-key backups', () => {
  const id = 'SHA256:fixture';
  const sealed = 'b1:salt:nonce:ciphertext';

  beforeEach(() => {
    mockInvoke.mockReset();
    mockSave.mockResolvedValue('/tmp/managed.json');
    ConnectionStorageManager.saveConnection({
      name: 'Managed host', host: 'host.example', port: 22, username: 'user',
      protocol: 'SSH', authMethod: 'publickey', managedKeyId: id,
    });
  });

  it('carries shared references by default, in an envelope older clients reject', async () => {
    const { exportAllConfig, pickConfigBundle, bundleHasCredentials } = await import('../lib/config-export-import');
    await exportAllConfig();
    const raw = mockWriteTextFile.mock.calls[0][1] as string;
    const disk = JSON.parse(raw);
    expect(disk.data).toBeUndefined();
    expect(disk.configuration.connections.connections.at(-1).managedKeyId).toBe(id);
    expect(disk.configuration.managedKeys).toBeUndefined();
    expect(mockInvoke.mock.calls.some(([name]) => name === 'managed_backup_export')).toBe(false);
    mockReadTextFile.mockResolvedValue(raw);
    mockOpen.mockResolvedValue('/tmp/managed.json');
    expect(bundleHasCredentials((await pickConfigBundle())!)).toBe(false);
  });

  it('keeps remembered passphrases independent of private key export', async () => {
    mockInvoke.mockImplementation(async (command: unknown) => command === 'managed_backup_export' ? sealed : null);
    const { exportAllConfig, pickConfigBundle, bundleHasCredentials } = await import('../lib/config-export-import');
    await exportAllConfig({ managedKeys: { passphrase: 'backup passphrase', expectedIds: [id] } });
    expect(mockInvoke).toHaveBeenCalledWith('managed_backup_export', expect.objectContaining({
      expectedIds: [id], includePassphrases: false,
    }));
    mockOpen.mockResolvedValue('/tmp/managed.json');
    mockReadTextFile.mockResolvedValue(mockWriteTextFile.mock.calls[0][1]);
    const parsed = (await pickConfigBundle())!;
    expect(parsed.data.managedKeys).toBe(sealed);
    expect(bundleHasCredentials(parsed)).toBe(true);
  });

  it.each([2, 3, 4])('remaps imported profile IDs while retaining the shared key fingerprint (v%i)', async (version) => {
    const { applyConfigBundle } = await import('../lib/config-export-import');
    const profile = { ...ConnectionProfileManager.getProfiles()[0], managedKeyId: id };
    const connection = { ...ConnectionStorageManager.getConnections()[0], managedKeyId: id, profileId: profile.id };
    await applyConfigBundle({ version, exportedAt: '', appVersion: '', data: {
      profiles: [profile], connections: { connections: [connection], folders: [] },
    } }, { skipCredentials: true });
    const actual = ConnectionStorageManager.getConnections()[0];
    const savedProfile = ConnectionProfileManager.getProfiles()[0];
    expect(actual.profileId).toBe(savedProfile.id);
    expect(actual.profileId).not.toBe(profile.id);
    expect(savedProfile.managedKeyId).toBe(actual.managedKeyId);
  });

  it('rejects a wrong passphrase before touching local settings', async () => {
    const { applyConfigBundle, WrongPassphraseError } = await import('../lib/config-export-import');
    mockInvoke.mockImplementation(async (command: unknown) => {
      if (command === 'managed_backup_stage') throw new Error('BACKUP_AUTH');
    });
    const before = localStorage.getItem('r-shell-connections');
    await expect(applyConfigBundle({ version: 2, exportedAt: '', appVersion: '', data: {
      managedKeys: sealed, connections: { connections: [], folders: [] },
    } }, { credentialsPassphrase: 'wrong' })).rejects.toThrow(WrongPassphraseError);
    expect(localStorage.getItem('r-shell-connections')).toBe(before);
    expect(mockInvoke.mock.calls.some(([name]) => name === 'managed_backup_commit')).toBe(false);
  });

  it('replays the committed native image after a lost commit reply', async () => {
    const { applyConfigBundle } = await import('../lib/config-export-import');
    let after: Record<string, string | null> = {};
    mockInvoke.mockImplementation(async (command: unknown, args: { after?: typeof after }) => {
      if (command === 'managed_backup_commit') {
        after = args.after!;
        localStorage.removeItem('r-shell-language');
        throw new Error('lost commit response');
      }
      if (command === 'managed_backup_recovery') return { id: 'fixture', image: after, committed: true };
    });
    const result = await applyConfigBundle({ version: 2, exportedAt: '', appVersion: '', data: {
      language: 'pl',
    } }, { skipCredentials: true });
    expect(result.language).toBe(true);
    expect(localStorage.getItem('r-shell-language')).toBe('pl');
    expect(mockInvoke).toHaveBeenCalledWith('managed_backup_finish', { id: 'fixture' });
  });

  it('restores the pre-import configuration if applying the local batch fails', async () => {
    const { applyConfigBundle } = await import('../lib/config-export-import');
    const { readStorageImage } = await import('../lib/config-sync/storage');
    const before = readStorageImage();
    mockInvoke.mockImplementation(async (command: unknown) => {
      if (command === 'managed_backup_recovery') return { id: 'fixture', image: before, committed: false };
    });
    const failed = vi.spyOn(ConnectionProfileManager, 'importProfiles').mockImplementationOnce(() => {
      throw new Error('storage full');
    });
    try {
      await expect(applyConfigBundle({ version: 2, exportedAt: '', appVersion: '', data: {
        connections: { connections: [], folders: [] }, profiles: [],
      } }, { skipCredentials: true })).rejects.toThrow('storage full');
      expect(readStorageImage()).toEqual(before);
      expect(mockInvoke).toHaveBeenCalledWith('managed_backup_finish', { id: 'fixture' });
    } finally { failed.mockRestore(); }
  });
});
