import { IDBDatabase as FakeDatabase, IDBFactory } from 'fake-indexeddb';
import { webcrypto } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TERMINAL_FONT_FAMILIES } from '../font-families';

class TestFontFace {
  constructor(readonly family: string, readonly data: ArrayBuffer) {}

  async load() { return this; }
}

const faces = new Set<TestFontFace>();
const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
const bytes = (marker: number) => Uint8Array.of(marker).buffer;

async function freshWindow() {
  vi.resetModules();
  faces.clear();
  return import('../custom-fonts');
}

beforeEach(() => {
  // Each fresh module represents a new webview. Detach its storage listeners
  // when this test is over because Vitest reuses the jsdom window.
  const additions = vi.spyOn(window, 'addEventListener');
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('FontFace', TestFontFace);
  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(document, 'fonts', { configurable: true, value: faces });
  return () => {
    for (const [type, listener, options] of additions.mock.calls) {
      if (type === 'storage') window.removeEventListener(type, listener, options);
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
    else Reflect.deleteProperty(document, 'fonts');
  };
});

// A request can succeed even though its enclosing transaction subsequently aborts.
function abortNextWrite() {
  const transaction = FakeDatabase.prototype.transaction;
  const spy = vi.spyOn(FakeDatabase.prototype, 'transaction').mockImplementation(function (
    this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>
  ) {
    const tx = transaction.apply(this, args);
    if (tx.mode === 'readwrite') {
      spy.mockRestore();
      tx.addEventListener('success', () => tx.abort(), { capture: true, once: true });
    }
    return tx;
  });
}

function saveLegacyFont(family: string, data: ArrayBuffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('r-shell-custom-fonts', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('fonts');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('fonts', 'readwrite');
      tx.objectStore('fonts').put(data, family);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

describe('custom font storage', () => {
  it('leaves the registry and database empty when an import fails to commit', async () => {
    const store = await freshWindow();
    await store.loadCustomFonts([]);
    abortNextWrite();

    await expect(store.addCustomFont('Failed.ttf', bytes(1))).rejects.toThrow();
    expect(store.getCustomFonts()).toHaveLength(0);
    expect(faces.size).toBe(0);

    const reopened = await freshWindow();
    await reopened.loadCustomFonts();
    expect(reopened.getCustomFonts()).toHaveLength(0);
    expect(faces.size).toBe(0);
  });

  it('preserves Unicode labels and distinguishes duplicate filenames from installed presets', async () => {
    const store = await freshWindow();
    const [first, second] = await Promise.all([
      store.addCustomFont('等宽字体.woff2', bytes(1)),
      store.addCustomFont('等宽字体.woff2', bytes(2)),
    ]);
    const upload = await store.addCustomFont('JetBrains Mono.ttf', bytes(3));

    expect([first.label, second.label, upload.label]).toEqual(['等宽字体', '等宽字体', 'JetBrains Mono']);
    expect(new Set([first.value, second.value, upload.value]).size).toBe(3);
    expect(TERMINAL_FONT_FAMILIES.map(option => option.value)).not.toContain(upload.value);

    await store.removeCustomFonts([first.id]);
    const reopened = await freshWindow();
    await reopened.loadCustomFonts([]);
    expect(reopened.getCustomFonts().map(font => font.id).sort()).toEqual([second.id, upload.id].sort());
    expect(faces.size).toBe(0);
    await reopened.ensureCustomFont(second.value);
    expect([...faces].map(face => new Uint8Array(face.data)[0])).toEqual([2]);
  });

  it('rejects font files larger than 5 MB before touching storage', async () => {
    const store = await freshWindow();
    const oversized = new ArrayBuffer(5 * 1024 * 1024 + 1);

    await expect(store.addCustomFont('TooBig.ttf', oversized)).rejects.toThrow('5 MB');
    expect(store.getCustomFonts()).toHaveLength(0);
    expect(faces.size).toBe(0);
  });

  it('reuses one entry when the same font content is uploaded again', async () => {
    const store = await freshWindow();
    const data = bytes(7);

    const first = await store.addCustomFont('First.ttf', data);
    const second = await store.addCustomFont('Renamed.ttf', data);

    expect(second.id).toBe(first.id);
    expect(second.label).toBe('First');
    expect(store.getCustomFonts()).toHaveLength(1);
    expect(faces.size).toBe(1);
  });

  it('deduplicates against fonts persisted by a previous session', async () => {
    const store = await freshWindow();
    const data = bytes(8);
    const first = await store.addCustomFont('Persisted.ttf', data);

    const reopened = await freshWindow();
    await reopened.loadCustomFonts([]);
    const again = await reopened.addCustomFont('Renamed.ttf', data);

    expect(again.id).toBe(first.id);
    expect(reopened.getCustomFonts()).toHaveLength(1);
  });

  it('keeps the first stored label when another window imports the same bytes before refreshing', async () => {
    const firstWindow = await freshWindow();
    const otherWindow = await freshWindow();
    await otherWindow.loadCustomFonts();
    const data = bytes(9);

    const first = await firstWindow.addCustomFont('Original.ttf', data);
    const duplicate = await otherWindow.addCustomFont('Renamed.ttf', data);

    expect(duplicate).toEqual(first);
    const reopened = await freshWindow();
    await reopened.loadCustomFonts();
    expect(reopened.getCustomFonts()).toEqual([first]);
  });

  it('restores the stored font on re-import after another window deleted it', async () => {
    const firstWindow = await freshWindow();
    const data = bytes(10);
    const first = await firstWindow.addCustomFont('Original.ttf', data);
    const otherWindow = await freshWindow();
    await otherWindow.loadCustomFonts();

    await firstWindow.removeCustomFonts([first.id]);
    const reimported = await otherWindow.addCustomFont('Reimported.ttf', data);

    const reopened = await freshWindow();
    await reopened.loadCustomFonts([reimported.value]);
    expect(reopened.getCustomFonts()).toEqual([reimported]);
    expect([...faces].map(face => new Uint8Array(face.data)[0])).toEqual([10]);
  });

  it('retains both live faces and persistent records when batch removal aborts', async () => {
    const store = await freshWindow();
    const a = await store.addCustomFont('First.ttf', bytes(4));
    const b = await store.addCustomFont('Second.ttf', bytes(5));
    const before = new Set(faces);
    expect(before.size).toBe(2);
    abortNextWrite();

    await expect(store.removeCustomFonts([a.id, b.id])).rejects.toThrow();
    expect([...faces]).toEqual([...before]);
    expect(store.getCustomFonts()).toHaveLength(2);

    const reopened = await freshWindow();
    await reopened.loadCustomFonts([a.value, b.value]);
    expect(reopened.getCustomFonts().map(font => font.id).sort()).toEqual([a.id, b.id].sort());
    expect([...faces].map(face => new Uint8Array(face.data)[0]).sort()).toEqual([4, 5]);
  });

  it.each([
    { family: 'Legacy Mono', saved: "'Legacy Mono', monospace" },
    { family: 'Consolas', saved: 'Consolas, monospace' },
  ])('restores the v1 font $family by its saved CSS and loads it only once', async ({ family, saved }) => {
    await saveLegacyFont(family, bytes(6));
    const store = await freshWindow();
    await store.loadCustomFonts([]);
    expect(store.getCustomFonts()).toEqual([expect.objectContaining({ label: family })]);
    expect(faces.size).toBe(0);

    await store.ensureCustomFont(saved);
    await store.ensureCustomFont(saved);
    expect([...faces].map(face => new Uint8Array(face.data)[0])).toEqual([6]);
  });
});
