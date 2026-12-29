import { createHash, webcrypto } from 'node:crypto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SyncRecords, SyncSnapshot, SyncTarget } from '../config-sync/types';

const { invoke, isTauri } = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => true),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke, isTauri }));
vi.mock('../i18n', () => ({ default: { t: (key: string) => key }, applyLanguageFromPreference: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../utils', async importOriginal => ({
  ...await importOriginal<typeof import('../utils')>(),
  applyTheme: vi.fn(),
  getSavedTheme: () => 'light',
}));
vi.mock('../local-file-access', () => ({ readLocalBinaryFile: vi.fn() }));

const data = (n: number) => new Uint8Array([0, 1, 0, 0, n]).buffer;
const oldId = 'legacy-fixture';
const newData = () => data(2);
const wantedId = `rshell-font-${createHash('sha256').update(new Uint8Array(newData())).digest('hex')}`;
type NativeEntry = { id: string; label: string; data: string };
type NativeArgs = NativeEntry & { fonts: NativeEntry[]; ids: string[] };
let native: Map<string, NativeEntry>;
let nativeMigrated: boolean;
let beforeMigrationCommit: (() => Promise<void>) | undefined;
let loaded: Set<string>;
let beforeFontLoad: ((family: string) => Promise<void>) | undefined;

const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
const deferred = () => {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
};
async function openWindow() {
  // Each webview has its own module state; IndexedDB, the marker and native catalog are shared.
  vi.resetModules();
  return import('../custom-fonts');
}

beforeEach(async () => {
  native = new Map();
  isTauri.mockReturnValue(true);
  nativeMigrated = false;
  beforeMigrationCommit = undefined;
  loaded = new Set();
  beforeFontLoad = undefined;
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('crypto', webcrypto);
  localStorage.clear();
  Object.defineProperty(document, 'fonts', { configurable: true, value: {
    add: (face: { family: string }) => loaded.add(face.family),
    delete: (face: { family: string }) => loaded.delete(face.family),
  } });
  vi.stubGlobal('FontFace', class {
    constructor(readonly family: string, readonly bytes: ArrayBuffer) {}
    async load() { await beforeFontLoad?.(this.family); return this; }
  });
  let failOnce = true;
  invoke.mockReset().mockImplementation(async (command: string, args?: NativeArgs) => {
    if (command === 'custom_font_migration_complete') return nativeMigrated;
    if (command === 'custom_font_list') return [...native.values()].map(({ id, label }) => ({ id, label }));
    if (command === 'custom_font_read') return native.get(args!.id)!.data;
    if (command === 'custom_font_migrate') {
      if (failOnce && args!.fonts.some(font => font.id === oldId)) {
        failOnce = false;
        throw new Error('fixture: migration store failed');
      }
      await beforeMigrationCommit?.();
      if (!nativeMigrated) {
        for (const font of args!.fonts) native.set(font.id, font);
        nativeMigrated = true;
      }
      return;
    }
    if (command === 'custom_font_store') {
      // Also model the old per-font migration command so these schedules
      // exercise the regression on the original PR, rather than timing out.
      if (args!.id === oldId) {
        if (failOnce) {
          failOnce = false;
          throw new Error('fixture: migration store failed');
        }
        await beforeMigrationCommit?.();
      }
      const existing = native.get(args!.id);
      if (existing) return existing.label;
      native.set(args!.id, args!);
      return args!.label;
    }
    if (command === 'custom_font_delete') {
      for (const id of args!.ids) native.delete(id);
      return;
    }
    throw new Error(`Unexpected IPC: ${command}`);
  });
  await new Promise<void>((resolve, reject) => {
    // Seed the actual legacy v1 database layout, not the migration output.
    const req = indexedDB.open('r-shell-custom-fonts', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('fonts').put(data(1), oldId);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => { req.result.close(); resolve(); };
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
  else Reflect.deleteProperty(document, 'fonts');
});

async function assertImportOutcome(result: PromiseSettledResult<unknown>) {
  const restarted = await openWindow();
  loaded.clear();
  await restarted.loadCustomFonts([restarted.customFontValue(oldId), restarted.customFontValue(wantedId)]);
  expect(loaded.has(oldId)).toBe(true);
  if (result.status === 'fulfilled') {
    expect(restarted.getCustomFonts().map(font => font.id)).toContain(wantedId);
    expect(native.get(wantedId)?.data).toBe(Buffer.from(newData()).toString('base64'));
    expect(loaded.has(wantedId)).toBe(true);
  } else {
    expect(result.reason).toBeInstanceOf(Error);
    expect(result.reason.message).not.toBe('');
  }
}

describe('desktop custom font migration across windows', () => {
  it('does not report a successful import to an obsolete store after another window cuts over', async () => {
    const a = await openWindow();
    await a.loadCustomFonts([a.customFontValue(oldId)]);
    expect(native.has(oldId)).toBe(false);
    const b = await openWindow();
    await b.loadCustomFonts([b.customFontValue(oldId)]);
    expect(native.has(oldId)).toBe(true);
    const [result] = await Promise.allSettled([a.addCustomFont('new.ttf', newData())]);
    await assertImportOutcome(result);
  });

  it('lets a fallback window retry after another window commits without a localStorage signal', async () => {
    const a = await openWindow();
    await a.loadCustomFonts([a.customFontValue(oldId)]);
    expect(nativeMigrated).toBe(false);
    const b = await openWindow();
    await b.loadCustomFonts();
    localStorage.clear();
    expect(nativeMigrated).toBe(true);
    await a.removeCustomFonts([oldId]);
    const restarted = await openWindow();
    await restarted.loadCustomFonts();
    expect(restarted.getCustomFonts()).toEqual([]);
  });

  it.each(['import', 'delete'] as const)('refuses an IndexedDB %s while another window is copying a legacy snapshot', async operation => {
    const a = await openWindow();
    await a.loadCustomFonts([a.customFontValue(oldId)]);
    expect(a.getCustomFonts().map(font => font.id)).toEqual([oldId]);
    const copiedSnapshot = deferred();
    const resume = deferred();
    beforeMigrationCommit = async () => {
      copiedSnapshot.release();
      await resume.promise;
    };
    const b = await openWindow();
    const migration = b.loadCustomFonts();
    await copiedSnapshot.promise;

    const mutate = () => operation === 'import'
      ? a.addCustomFont('racing.ttf', newData())
      : a.removeCustomFonts([oldId]);
    let result!: PromiseSettledResult<unknown>;
    try {
      expect(localStorage.getItem('rshell-custom-fonts-backend')).toBeNull();
      [result] = await Promise.allSettled([mutate()]);
    } finally {
      resume.release();
      await migration;
    }
    // If an implementation acknowledges the operation, a restart must retain
    // it. On the old implementation this exposes lost imports and revived deletes.
    const afterMigration = await openWindow();
    await afterMigration.loadCustomFonts();
    if (result.status === 'fulfilled') {
      const ids = afterMigration.getCustomFonts().map(font => font.id);
      if (operation === 'import') expect(ids).toContain(wantedId);
      else expect(ids).not.toContain(oldId);
    }
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected') {
      expect(result.reason.message).toBe('fontFamilySelect.migrationReadOnly');
    }
    await mutate();

    const restarted = await openWindow();
    await restarted.loadCustomFonts();
    expect(restarted.getCustomFonts().map(font => font.id).sort()).toEqual(
      operation === 'import' ? [oldId, wantedId] : [],
    );
  });

  it('does not replay a delayed legacy snapshot after another window migrates and deletes a font', async () => {
    const a = await openWindow();
    await a.loadCustomFonts(); // Keep A on the readable fallback after the fixture failure.
    const snapshotTaken = deferred();
    const resume = deferred();
    let attempts = 0;
    beforeMigrationCommit = async () => {
      if (++attempts === 1) {
        snapshotTaken.release();
        await resume.promise;
      }
    };
    const b = await openWindow();
    const delayedMigration = b.loadCustomFonts();
    await snapshotTaken.promise;
    try {
      const c = await openWindow();
      await c.loadCustomFonts();
      expect(native.has(oldId)).toBe(true);
      await a.removeCustomFonts([oldId]);
      expect(native.has(oldId)).toBe(false);
    } finally {
      resume.release();
      await delayedMigration;
    }

    expect(b.getCustomFonts()).toEqual([]);
    const restarted = await openWindow();
    await restarted.loadCustomFonts([restarted.customFontValue(oldId)]);
    expect(restarted.getCustomFonts()).toEqual([]);
    expect(native.has(oldId)).toBe(false);
  });

  it('does not strand a legacy import already in flight when another window cuts over', async () => {
    const a = await openWindow();
    await a.loadCustomFonts([a.customFontValue(oldId)]);
    const entered = deferred();
    const resume = deferred();
    beforeFontLoad = async family => {
      if (family === wantedId) { entered.release(); await resume.promise; }
    };
    const completed = Promise.allSettled([a.addCustomFont('in-flight.ttf', newData())]);
    // A read-only fallback may already have refused this write.
    await Promise.race([entered.promise, completed]);
    const b = await openWindow();
    const migration = b.loadCustomFonts([b.customFontValue(oldId)]);
    // An implementation may serialize migration behind the in-flight import.
    // In that case, let the import finish instead of deadlocking the fixture.
    let backstop: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([migration, new Promise<void>(resolve => { backstop = setTimeout(resolve, 250); })]);
    } finally {
      clearTimeout(backstop);
      resume.release();
    }
    const [result] = await completed;
    await migration;
    expect(native.has(oldId)).toBe(true);
    await assertImportOutcome(result);
  });
});


describe('Cloud Sync with file-backed custom fonts', () => {
  it.each(['webdav', 's3'] as const)('syncs font references but leaves font bytes device-local (%s IPC fixture)', async kind => {
    const first = await openWindow();
    await first.loadCustomFonts(); // Seeded legacy copy triggers the one-time disk failure.
    const source = await openWindow();
    await source.loadCustomFonts();
    expect(native.has(oldId)).toBe(true);
    const uploaded = await source.addCustomFont('original-local-name.ttf', newData());
    localStorage.setItem('terminalAppearance', JSON.stringify({ fontFamily: uploaded.value }));
    localStorage.setItem('rshell-editor-config', JSON.stringify({ fontFamily: uploaded.value }));

    const target: SyncTarget = kind === 's3'
      ? { kind, endpoint: 'https://objects.example.test', region: 'auto', bucket: 'fixture', prefix: 'sync', addressing: 'path', accessKeyId: 'fixture' }
      : { kind, url: 'https://dav.example.test/fixture/', username: 'fixture' };
    const original = invoke.getMockImplementation()!;
    let remote: SyncSnapshot | undefined;
    let draft: SyncSnapshot;
    let device = 'A';
    invoke.mockImplementation(async (command: string, args?: { records: SyncRecords }) => {
      if (command === 'config_sync_status') return {
        options: { enabled: true, paused: false, target, credentials: false, managedKeys: false, rememberPassphrase: false },
        hasSecret: true, hasSessionToken: false, unlocked: true, initialized: false, lastAppliedId: null,
      };
      if (command === 'config_sync_prepare') {
        draft = device === 'A'
          ? { version: 1, vaultId: 'fixture', revision: 1, records: structuredClone(args!.records), tombstones: [] }
          : structuredClone(remote!);
        return { planId: device, firstSync: true, upgradeRequired: false, snapshot: draft, conflicts: [], changes: [] };
      }
      if (command === 'config_sync_commit') {
        if (device === 'A') remote = structuredClone(draft);
        return { id: device, snapshot: structuredClone(draft) };
      }
      if (['config_sync_stage_apply', 'config_sync_ack', 'config_sync_finish_apply'].includes(command)) return;
      return original(command, args);
    });

    const syncA = await import('../config-sync/controller');
    await syncA.refreshSyncStatus();
    await syncA.prepareSync();
    await syncA.commitSync({});
    expect(syncA.getSyncView()).toMatchObject({ phase: 'synced', error: null });
    expect(uploaded.id).toMatch(/^rshell-font-[0-9a-f]{64}$/);
    expect(remote!.records).toMatchObject({
      'terminal/fontFamily': uploaded.value,
      'editor/fontFamily': uploaded.value,
    });
    const serialized = JSON.stringify(remote);
    expect(serialized).not.toContain('original-local-name');
    expect(serialized).not.toContain(Buffer.from(newData()).toString('base64'));
    expect(serialized).not.toContain('custom-fonts');

    // A second device starts with independent preferences, IndexedDB, font files and webview.
    device = 'B';
    localStorage.clear();
    vi.stubGlobal('indexedDB', new IDBFactory());
    native = new Map();
    nativeMigrated = false;
    loaded.clear();
    const destination = await openWindow();
    const syncB = await import('../config-sync/controller');
    await syncB.refreshSyncStatus();
    await syncB.prepareSync();
    await syncB.commitSync({});
    expect(syncB.getSyncView()).toMatchObject({ phase: 'synced', error: null });
    const restored = ['terminalAppearance', 'rshell-editor-config'].map(key =>
      JSON.parse(localStorage.getItem(key)!).fontFamily as string);
    expect(restored).toEqual([uploaded.value, uploaded.value]);
    await destination.loadCustomFonts(restored);
    expect(destination.getCustomFonts()).toHaveLength(0);
    expect(loaded.has(uploaded.id)).toBe(false);
    expect(restored.every(value => value.endsWith(', monospace'))).toBe(true);
    expect(invoke.mock.calls.filter(([command]) => command === 'config_sync_ack').map(([, args]) => args))
      .toEqual([{ id: 'A' }, { id: 'B' }]);

    const local = await destination.addCustomFont('different-local-name.ttf', newData());
    expect(local.id).toBe(uploaded.id);
    const restarted = await openWindow();
    loaded.clear();
    await restarted.loadCustomFonts(restored);
    expect(loaded.has(uploaded.id)).toBe(true);
    expect(restarted.getCustomFonts()).toEqual([local]);
    const { captureConfig } = await import('../config-sync/storage');
    expect(captureConfig()).toMatchObject({ 'terminal/fontFamily': uploaded.value, 'editor/fontFamily': uploaded.value });
  });
});
