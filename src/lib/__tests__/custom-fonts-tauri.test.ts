import { IDBDatabase as FakeDatabase, IDBFactory } from 'fake-indexeddb';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import zhCN from '@/locales/zh-CN.json';

const tauri = vi.hoisted(() => ({
  isTauri: true,
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  isTauri: () => tauri.isTauri,
  invoke: tauri.invoke,
}));

class TestFontFace {
  constructor(readonly family: string, readonly data: ArrayBuffer) {}
  async load() { return this; }
}

const faces = new Set<TestFontFace>();
const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
const backend = new Map<string, { id: string; label: string; data: string }>();

const bytes = (marker: number) => Uint8Array.of(marker).buffer;
const savedValue = (id: string) => `'${id}', monospace`;

async function freshWindow() {
  vi.resetModules();
  faces.clear();
  return import('../custom-fonts');
}

function databaseNames(): Promise<(string | undefined)[]> {
  return indexedDB.databases().then(rows => rows.map(row => row.name));
}

async function legacyState() {
  return new Promise<{ version: number; labels: number; bodies: number }>((resolve, reject) => {
    const open = indexedDB.open('r-shell-custom-fonts');
    open.onupgradeneeded = () => open.transaction!.abort();
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(['catalog', 'fonts']);
      const labels = tx.objectStore('catalog').count();
      const bodies = tx.objectStore('fonts').count();
      tx.oncomplete = () => resolve({ version: db.version, labels: labels.result, bodies: bodies.result });
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}

function seedLegacyFonts(fonts: { id: string; label: string; data: ArrayBuffer }[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('r-shell-custom-fonts', 2);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore('catalog');
      db.createObjectStore('fonts');
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(['catalog', 'fonts'], 'readwrite');
      for (const font of fonts) {
        tx.objectStore('catalog').put(font.label, font.id);
        tx.objectStore('fonts').put(font.data, font.id);
      }
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

function migrationCalls() {
  return tauri.invoke.mock.calls.filter(([command]) => command === 'custom_font_migrate').length;
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('FontFace', TestFontFace);
  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(document, 'fonts', { configurable: true, value: faces });
  localStorage.clear();
  backend.clear();
  let migrated = false;
  tauri.isTauri = true;
  tauri.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case 'custom_font_migration_complete':
        return migrated;
      case 'custom_font_migrate': {
        const { fonts } = args as { fonts: { id: string; label: string; data: string }[] };
        for (const font of fonts) {
          if (!font.label.trim()) throw new Error('Invalid custom font label');
          backend.set(font.id, font);
        }
        migrated = true;
        return null;
      }
      case 'custom_font_store': {
        const { id, label, data } = args as { id: string; label: string; data: string };
        const existing = backend.get(id);
        if (existing) return existing.label;
        if (!label.trim()) throw new Error('Invalid custom font label');
        backend.set(id, { id, label: label.trim(), data });
        return label.trim();
      }
      case 'custom_font_list':
        return [...backend.values()].map(({ id, label }) => ({ id, label }));
      case 'custom_font_read': {
        const stored = backend.get((args as { id: string }).id);
        if (!stored) throw new Error('font is missing');
        return stored.data;
      }
      case 'custom_font_delete':
        for (const id of (args as { ids: string[] }).ids) backend.delete(id);
        return null;
      default:
        throw new Error(`unexpected command ${command}`);
    }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
  else Reflect.deleteProperty(document, 'fonts');
});

describe('custom font storage in the Tauri app data directory', () => {
  it('prevents a v2 writer from committing during and after the native copy', async () => {
    const original = { id: 'original', label: 'Original', data: bytes(1) };
    const late = { id: 'late', label: 'Late', data: bytes(2) };
    await seedLegacyFonts([original]);
    const invoke = tauri.invoke.getMockImplementation()!;
    let writeDuringCopy: PromiseSettledResult<void> | undefined;
    tauri.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'custom_font_migrate') {
        // This is how a running pre-upgrade build opens the database on every import.
        [writeDuringCopy] = await Promise.allSettled([seedLegacyFonts([late])]);
      }
      return invoke(command, args);
    });
    const store = await freshWindow();
    await store.loadCustomFonts();
    expect(writeDuringCopy).toMatchObject({ status: 'rejected', reason: { name: 'VersionError' } });
    await expect(seedLegacyFonts([late])).rejects.toMatchObject({ name: 'VersionError' });
    expect(await legacyState()).toEqual({ version: 3, labels: 0, bodies: 0 });
    expect([...backend.keys()]).toEqual([original.id]);
    expect(backend.get(original.id)?.data).toBe(btoa('\x01'));
  });

  it('defers the snapshot while an older window holds v2 open and includes its final write on retry', async () => {
    await seedLegacyFonts([]);
    const old = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('r-shell-custom-fonts', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const store = await freshWindow();
    try {
      await expect(store.loadCustomFonts()).rejects.toThrow();
      expect(migrationCalls()).toBe(0);
      const tx = old.transaction(['catalog', 'fonts'], 'readwrite');
      tx.objectStore('catalog').put('Final', 'last');
      tx.objectStore('fonts').put(bytes(3), 'last');
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      old.close();
    }
    await store.loadCustomFonts([savedValue('last')]);
    expect(backend.get('last')?.data).toBe(btoa('\x03'));
    expect(await legacyState()).toEqual({ version: 3, labels: 0, bodies: 0 });
  });

  it('allows browser development writes without repopulating a fenced desktop database', async () => {
    const desktop = await freshWindow();
    await desktop.loadCustomFonts();
    tauri.isTauri = false;
    const browser = await freshWindow();
    const font = await browser.addCustomFont('Dev.ttf', bytes(8));
    const reopened = await freshWindow();
    await reopened.loadCustomFonts([font.value]);
    expect(reopened.getCustomFonts()).toEqual([font]);
    expect(await legacyState()).toEqual({ version: 3, labels: 0, bodies: 0 });
    expect(backend.size).toBe(0);
  });

  it('migrates IndexedDB fonts with their original ids and clears both legacy stores', async () => {
    const id = 'rshell-font-abc';
    await seedLegacyFonts([{ id, label: 'My Font', data: bytes(7) }]);
    const store = await freshWindow();

    await store.loadCustomFonts([savedValue(id)]);

    expect(backend.get(id)).toEqual({ id, label: 'My Font', data: btoa('\x07') });
    expect(store.getCustomFonts()).toEqual([
      { id, label: 'My Font', value: savedValue(id) },
    ]);
    expect([...faces].map(face => new Uint8Array(face.data)[0])).toEqual([7]);
    expect(localStorage.getItem('rshell-custom-fonts-backend')).toBe('tauri');
    expect(await legacyState()).toEqual({ version: 3, labels: 0, bodies: 0 });
  });

  it('loads committed fonts at quota and reopens without requiring migration permission', async () => {
    const id = 'rshell-font-quota';
    await seedLegacyFonts([{ id, label: 'Quota', data: bytes(12) }]);
    const marker = 'rshell-custom-fonts-backend';
    const setItem = Storage.prototype.setItem;
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === marker) throw new DOMException('Storage is full', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    const main = await freshWindow();
    await main.loadCustomFonts([savedValue(id)]);
    expect(writes).toHaveBeenCalledWith(marker, 'tauri');
    expect(localStorage.getItem(marker)).toBeNull();
    expect(await legacyState()).toEqual({ version: 3, labels: 0, bodies: 0 });
    expect([...faces].map(face => new Uint8Array(face.data)[0])).toEqual([12]);

    const invoke = tauri.invoke.getMockImplementation()!;
    tauri.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'custom_font_migrate') throw new Error('read-only viewer');
      return invoke(command, args);
    });
    const viewer = await freshWindow();
    await viewer.loadCustomFonts([savedValue(id)]);
    expect(migrationCalls()).toBe(1);
    expect(viewer.getCustomFonts()).toEqual(main.getCustomFonts());
    expect([...faces].map(face => new Uint8Array(face.data)[0])).toEqual([12]);
  });

  it('does not trust a stale localStorage marker for a new native store', async () => {
    const id = 'rshell-font-new-store';
    await seedLegacyFonts([{ id, label: 'Legacy', data: bytes(13) }]);
    localStorage.setItem('rshell-custom-fonts-backend', 'tauri');
    const main = await freshWindow();
    await main.loadCustomFonts([savedValue(id)]);
    expect(backend.get(id)?.data).toBe(btoa('\x0d'));
    expect([...faces].map(face => new Uint8Array(face.data)[0])).toEqual([13]);
  });

  it('does not re-import an already migrated catalog on the next launch', async () => {
    const id = 'rshell-font-def';
    await seedLegacyFonts([{ id, label: 'Persisted', data: bytes(8) }]);
    const first = await freshWindow();
    await first.loadCustomFonts([savedValue(id)]);
    const migrations = migrationCalls();
    expect(migrations).toBe(1);

    const reopened = await freshWindow();
    await reopened.loadCustomFonts([savedValue(id)]);

    expect(migrationCalls()).toBe(migrations);
    expect(reopened.getCustomFonts()).toEqual([
      { id, label: 'Persisted', value: savedValue(id) },
    ]);
    expect([...faces].map(face => new Uint8Array(face.data)[0])).toEqual([8]);
  });

  it('keeps legacy fonts readable when the migration write fails', async () => {
    const id = 'rshell-font-ghi';
    await seedLegacyFonts([{ id, label: 'Fallback', data: bytes(9) }]);
    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'custom_font_migrate') throw new Error('disk unavailable');
      throw new Error(`unexpected command ${command}`);
    });

    const store = await freshWindow();
    await store.loadCustomFonts([savedValue(id)]);

    expect(store.getCustomFonts()).toEqual([
      { id, label: 'Fallback', value: savedValue(id) },
    ]);
    expect([...faces].map(face => new Uint8Array(face.data)[0])).toEqual([9]);
    expect(localStorage.getItem('rshell-custom-fonts-backend')).toBeNull();
    expect(await databaseNames()).toContain('r-shell-custom-fonts');
  });

  it('keeps the legacy database until migration commits and retries a failed attempt on restart', async () => {
    const id = 'rshell-font-retry';
    await seedLegacyFonts([{ id, label: 'Retry', data: bytes(6) }]);
    const normalInvoke = tauri.invoke.getMockImplementation()!;
    let fail = true;
    tauri.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'custom_font_migrate' || command === 'custom_font_store') {
        expect(await databaseNames()).toContain('r-shell-custom-fonts');
        expect(localStorage.getItem('rshell-custom-fonts-backend')).toBeNull();
        if (fail) throw new Error('disk unavailable');
      }
      return normalInvoke(command, args);
    });
    const first = await freshWindow();
    await first.loadCustomFonts([savedValue(id)]);
    expect(backend.size).toBe(0);
    expect(await legacyState()).toEqual({ version: 3, labels: 1, bodies: 1 });
    expect(localStorage.getItem('rshell-custom-fonts-backend')).toBeNull();
    expect([...faces].map(face => [...new Uint8Array(face.data)])).toEqual([[6]]);

    fail = false;
    const restarted = await freshWindow();
    await restarted.loadCustomFonts([savedValue(id)]);
    expect(backend.get(id)).toEqual({ id, label: 'Retry', data: btoa('\x06') });
    expect(restarted.getCustomFonts()).toEqual([{ id, label: 'Retry', value: savedValue(id) }]);
    expect(await legacyState()).toEqual({ version: 3, labels: 0, bodies: 0 });
    expect(localStorage.getItem('rshell-custom-fonts-backend')).toBe('tauri');
  });

  it('keeps browser development imports and deletes writable in IndexedDB', async () => {
    tauri.isTauri = false;
    const store = await freshWindow();
    await store.loadCustomFonts();
    const font = await store.addCustomFont('Browser.ttf', bytes(5));
    expect(store.getCustomFonts()).toEqual([font]);
    expect(backend.size).toBe(0);
    expect(localStorage.getItem('rshell-custom-fonts-backend')).toBeNull();
    expect(await databaseNames()).toContain('r-shell-custom-fonts');

    const restarted = await freshWindow();
    await restarted.loadCustomFonts([font.value]);
    expect(restarted.getCustomFonts()).toEqual([font]);
    expect([...faces].map(face => [...new Uint8Array(face.data)])).toEqual([[5]]);
    await restarted.removeCustomFonts([font.id]);
    const afterDelete = await freshWindow();
    await afterDelete.loadCustomFonts();
    expect(afterDelete.getCustomFonts()).toEqual([]);
    expect(tauri.invoke.mock.calls.filter(([command]) => command.startsWith('custom_font_'))).toEqual([]);
  });

  it.each(['   ', '\t\r\n\u00a0', '\u0085', ' \u0085\u2002', ''])('migrates a blank legacy label %j using the localized default without changing ids or bytes', async label => {
    const ordinary = 'rshell-font-6cee98c0-1bce-4aeb-9cb5-805cabb820b2';
    const whitespace = 'rshell-font-5051c1db-16ab-4fc5-b4f9-7cc4b82ef550';
    await seedLegacyFonts([
      { id: ordinary, label: '  \u0085Ordinary\u0085  ', data: bytes(7) },
      { id: whitespace, label, data: bytes(8) },
    ]);
    const first = await freshWindow();
    const { changeLanguage } = await import('../i18n');
    await changeLanguage('zh-CN');
    await first.loadCustomFonts([savedValue(ordinary), savedValue(whitespace)]);

    expect(localStorage.getItem('rshell-custom-fonts-backend')).toBe('tauri');
    expect(await legacyState()).toEqual({ version: 3, labels: 0, bodies: 0 });
    expect(backend.get(ordinary)).toEqual({ id: ordinary, label: '  \u0085Ordinary\u0085  ', data: btoa('\x07') });
    expect(backend.get(whitespace)).toEqual({
      id: whitespace, label: zhCN.fontFamilySelect.defaultLabel, data: btoa('\x08'),
    });
    expect(first.getCustomFonts().find(font => font.id === whitespace)?.value).toBe(savedValue(whitespace));
    expect([...faces].map(face => [face.family, [...new Uint8Array(face.data)]]).sort()).toEqual(
      [[ordinary, [7]], [whitespace, [8]]].sort(),
    );
    await changeLanguage('en');

    const reopened = await freshWindow();
    await reopened.loadCustomFonts([savedValue(ordinary), savedValue(whitespace)]);
    expect([...faces].map(face => face.family).sort()).toEqual([whitespace, ordinary]);
    const added = await reopened.addCustomFont('New.ttf', bytes(9));
    await reopened.removeCustomFonts([added.id]);
    expect(backend.has(added.id)).toBe(false);
  });

  it.each(['broken', 'healthy'])('preserves the load result for a %s selection after locale sorting', async selection => {
    const broken = 'rshell-font-broken';
    const healthy = 'rshell-font-healthy';
    // Rust lists uppercase B before lowercase a. The display order is reversed.
    await seedLegacyFonts([
      { id: broken, label: 'B', data: bytes(1) },
      { id: healthy, label: 'a', data: bytes(2) },
    ]);
    vi.stubGlobal('FontFace', class extends TestFontFace {
      override async load() {
        if (this.family === broken) throw new Error('Corrupt font');
        return this;
      }
    });
    const store = await freshWindow();
    await store.loadCustomFonts([savedValue(broken)]);
    expect(store.getCustomFonts().map(font => font.id)).toEqual([healthy, broken]);

    if (selection === 'broken') {
      await expect(store.ensureCustomFont(savedValue(broken))).rejects.toThrow('Corrupt font');
    } else {
      await expect(store.ensureCustomFont(savedValue(healthy))).resolves.toBeUndefined();
      expect([...faces].map(face => face.family)).toEqual([healthy]);
    }
  });

  it('restores the file when another window deleted a cached font before re-import', async () => {
    const a = await freshWindow();
    const original = await a.addCustomFont('Original.ttf', bytes(10));
    const b = await freshWindow();
    await b.loadCustomFonts([original.value]);
    await a.removeCustomFonts([original.id]);
    expect(backend.has(original.id)).toBe(false);

    // B has not received the storage notification yet.
    const restored = await b.addCustomFont('Restored.ttf', bytes(10));
    const reopened = await freshWindow();
    await reopened.loadCustomFonts([original.value]);
    expect(reopened.getCustomFonts()).toEqual([restored]);
    expect(restored.label).toBe('Restored');
    expect([...faces].map(face => new Uint8Array(face.data)[0])).toEqual([10]);
  });

  it('uses the first committed label when two windows import identical bytes', async () => {
    const a = await freshWindow();
    await a.loadCustomFonts();
    const b = await freshWindow();
    await b.loadCustomFonts();

    const original = await a.addCustomFont('First.ttf', bytes(11));
    const duplicate = await b.addCustomFont('Second.ttf', bytes(11));
    expect(duplicate).toEqual(original);
    expect(b.getCustomFonts()).toEqual([original]);
    expect(backend.get(original.id)?.label).toBe('First');
  });

  it('stores uploads and removes fonts through the app data commands', async () => {
    const store = await freshWindow();
    await store.loadCustomFonts([]);

    const font = await store.addCustomFont('New.ttf', bytes(4));
    expect(font.label).toBe('New');
    expect(backend.get(font.id)?.label).toBe('New');
    expect(store.getCustomFonts()).toEqual([font]);

    await store.removeCustomFonts([font.id]);
    expect(backend.has(font.id)).toBe(false);
    expect(store.getCustomFonts()).toHaveLength(0);
    expect(faces.size).toBe(0);
  });
});
