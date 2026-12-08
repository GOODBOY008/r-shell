import { IDBDatabase as FakeDatabase, IDBFactory } from 'fake-indexeddb';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

function storeCalls() {
  return tauri.invoke.mock.calls.filter(([command]) => command === 'custom_font_store').length;
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('FontFace', TestFontFace);
  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(document, 'fonts', { configurable: true, value: faces });
  localStorage.clear();
  backend.clear();
  tauri.isTauri = true;
  tauri.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case 'custom_font_store': {
        const { id, label, data } = args as { id: string; label: string; data: string };
        backend.set(id, { id, label, data });
        return null;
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
  it('migrates IndexedDB fonts with their original ids and deletes the old database', async () => {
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
    expect(await databaseNames()).not.toContain('r-shell-custom-fonts');
  });

  it('does not re-import an already migrated catalog on the next launch', async () => {
    const id = 'rshell-font-def';
    await seedLegacyFonts([{ id, label: 'Persisted', data: bytes(8) }]);
    const first = await freshWindow();
    await first.loadCustomFonts([savedValue(id)]);
    const migrations = storeCalls();
    expect(migrations).toBe(1);

    const reopened = await freshWindow();
    await reopened.loadCustomFonts([savedValue(id)]);

    expect(storeCalls()).toBe(migrations);
    expect(reopened.getCustomFonts()).toEqual([
      { id, label: 'Persisted', value: savedValue(id) },
    ]);
    expect([...faces].map(face => new Uint8Array(face.data)[0])).toEqual([8]);
  });

  it('keeps using IndexedDB and preserves its data when the migration write fails', async () => {
    const id = 'rshell-font-ghi';
    await seedLegacyFonts([{ id, label: 'Fallback', data: bytes(9) }]);
    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'custom_font_store') throw new Error('disk unavailable');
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
