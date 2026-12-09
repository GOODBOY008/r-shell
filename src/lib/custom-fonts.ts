import { isTauri } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import i18n from './i18n';
import { readLocalBinaryFile } from './local-file-access';

const EXTENSIONS = ['ttf', 'otf', 'woff', 'woff2'];
const MAX_FONT_BYTES = 5 * 1024 * 1024;
const MAX_FONT_LABEL = '5 MB';
const DATABASE = 'r-shell-custom-fonts';
const FONTS = 'fonts';
const CATALOG = 'catalog';
const CHANGED = 'rshell-custom-fonts-changed';

export interface CustomFont {
  readonly id: string;
  readonly label: string;
  readonly value: string;
}

const faces = new Map<string, FontFace>();
const requested = new Set<string>();
const listeners = new Set<() => void>();
let catalog: readonly CustomFont[] = Object.freeze([]);
let pending = Promise.resolve();
let listening = false;
let initialized = false;

export const getCustomFonts = (): readonly CustomFont[] => catalog;

export function subscribeCustomFonts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// New IDs are generated locally. Older releases stored their sanitized family
// names as keys, so keeping that spelling also preserves existing settings.
export const customFontValue = (id: string): string => `'${id}', monospace`;

function fontEntry(id: string, label: string): CustomFont {
  return Object.freeze({ id, label, value: customFontValue(id) });
}

/** Content-addressed id so the same file uploaded twice reuses one entry. */
async function contentId(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return `rshell-font-${hex}`;
}

function publish(entries: CustomFont[]): void {
  entries.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  if (entries.length === catalog.length && entries.every((font, i) =>
    font.id === catalog[i].id && font.label === catalog[i].label)) return;
  catalog = Object.freeze(entries);
  for (const listener of listeners) listener();
}

function forgetFace(id: string): void {
  const face = faces.get(id);
  if (face) {
    document.fonts.delete(face);
    faces.delete(id);
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DATABASE, 2);
    let blocked = false;
    open.onblocked = () => {
      blocked = true;
      reject(new Error(i18n.t('fontFamilySelect.upgradeBlocked')));
    };
    open.onupgradeneeded = event => {
      const db = open.result;
      const labels = db.createObjectStore(CATALOG);
      if (event.oldVersion === 0) {
        db.createObjectStore(FONTS);
      } else {
        // V1 keys are both the CSS family and the display label. Index the
        // keys without copying or decoding any of the original font buffers.
        const cursor = open.transaction!.objectStore(FONTS).openKeyCursor();
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (row) {
            labels.add(row.key, row.key);
            row.continue();
          }
        };
      }
    };
    open.onerror = () => reject(open.error ?? new Error(i18n.t('fontFamilySelect.storageUnavailable')));
    open.onsuccess = () => {
      if (blocked) open.result.close();
      else resolve(open.result);
    };
  });
}

// Requests can succeed before a write transaction aborts (e.g. at quota).
// Keep the two stores and this document's published state on the same commit.
async function transaction<T>(mode: IDBTransactionMode, run: (tx: IDBTransaction) => T): Promise<T> {
  const db = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction([CATALOG, FONTS], mode);
      tx.onabort = () => reject(tx.error ?? new Error(i18n.t('fontFamilySelect.transactionAborted')));
      try {
        const result = run(tx);
        tx.oncomplete = () => resolve(result);
      } catch (error) {
        tx.abort();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  } finally {
    db.close();
  }
}

// A late FontFace.load() must not resurrect a font removed while loading it.
function enqueue<T>(run: () => Promise<T>): Promise<T> {
  const next = pending.then(run);
  pending = next.then(() => {}, () => {});
  return next;
}

// Legacy settings may spell the same CSS family with single, double or no
// quotes, including preset stacks such as "Consolas, monospace".
function requestFamilies(value: string): Set<string> {
  const names = new Set(value.split(',').map(name =>
    name.trim().replace(/^(['"])(.*)\1$/, '$2').toLowerCase()));
  for (const name of names) requested.add(name);
  return names;
}

async function refresh(strictFamilies?: ReadonlySet<string>): Promise<void> {
  const entries = await transaction('readonly', tx => {
    const rows: { font: CustomFont; bytes?: IDBRequest<ArrayBuffer | undefined> }[] = [];
    const request = tx.objectStore(CATALOG).openCursor();
    request.onsuccess = () => {
      const row = request.result;
      if (!row) return;
      if (typeof row.key === 'string' && typeof row.value === 'string') {
        const font = fontEntry(row.key, row.value);
        const load = requested.has(font.id.toLowerCase()) && !faces.has(font.id);
        rows.push({ font, bytes: load ? tx.objectStore(FONTS).get(font.id) : undefined });
      }
      row.continue();
    };
    return rows;
  });
  const ids = new Set(entries.map(({ font }) => font.id));
  for (const id of faces.keys()) {
    if (!ids.has(id)) forgetFace(id);
  }
  const loaded = await Promise.allSettled(entries.map(async ({ font, bytes }) => {
    if (!bytes) return;
    if (!bytes.result) throw new Error(i18n.t('fontFamilySelect.dataMissing'));
    const face = await new FontFace(font.id, bytes.result).load();
    document.fonts.add(face);
    faces.set(font.id, face);
  }));
  initialized = true;
  publish(entries.map(({ font }) => font));
  // A bad stored font must not block startup or hide other fonts. Surface a
  // failure if the user explicitly tries to select the affected font.
  for (const [i, result] of loaded.entries()) {
    if (result.status === 'rejected' && strictFamilies?.has(entries[i].font.id.toLowerCase())) {
      throw result.reason;
    }
  }
}

function observeChanges(): void {
  if (listening) return;
  listening = true;
  window.addEventListener('storage', event => {
    if (event.key === CHANGED) void enqueue(() => refresh()).catch(() => {});
  });
}

function notifyOtherWindows(): void {
  try {
    localStorage.setItem(CHANGED, crypto.randomUUID());
  } catch {
    // IndexedDB is authoritative even when localStorage notifications are unavailable.
  }
}

/** Load catalog metadata in this window and register faces used by saved settings. */
export function loadCustomFonts(values: readonly string[] = []): Promise<void> {
  observeChanges();
  for (const value of values) requestFamilies(value);
  return enqueue(() => refresh());
}

/** Make a selected family available before an editor or terminal measures it. */
export function ensureCustomFont(value: string): Promise<void> {
  observeChanges();
  const names = requestFamilies(value);
  const ready = [...names].every(name => {
    const font = catalog.find(entry => entry.id.toLowerCase() === name);
    return font ? faces.has(font.id) : !name.startsWith('rshell-font-');
  });
  if (initialized && ready) return Promise.resolve();
  return enqueue(() => refresh(names));
}

export function addCustomFont(fileName: string, data: ArrayBuffer): Promise<CustomFont> {
  observeChanges();
  return enqueue(async () => {
    if (data.byteLength > MAX_FONT_BYTES) {
      throw new Error(i18n.t('fontFamilySelect.fileTooLarge', { limit: MAX_FONT_LABEL }));
    }
    const id = await contentId(data);
    const basename = fileName.split(/[\\/]/).pop() || i18n.t('fontFamilySelect.defaultLabel');
    const label = basename.replace(/\.[^.]+$/, '') || basename;
    const existingFace = faces.get(id);
    const face = existingFace ?? await new FontFace(id, data).load();
    // Another window may have added or removed this id since our last refresh.
    // Read and insert in one transaction so the first committed label wins.
    const storedLabel = await transaction('readwrite', tx => {
      const labels = tx.objectStore(CATALOG);
      const lookup: IDBRequest<unknown> = labels.get(id);
      lookup.onsuccess = () => {
        if (typeof lookup.result === 'string') return;
        tx.objectStore(FONTS).put(data, id);
        labels.put(label, id);
      };
      return lookup;
    });
    const firstLabel = storedLabel.result;
    const isNew = typeof firstLabel !== 'string';
    const font = fontEntry(id, isNew ? label : firstLabel);
    if (!existingFace) {
      document.fonts.add(face);
      faces.set(id, face);
    }
    publish([...catalog.filter(entry => entry.id !== id), font]);
    if (isNew) notifyOtherWindows();
    return font;
  });
}

export function removeCustomFonts(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return Promise.resolve();
  return enqueue(async () => {
    await transaction('readwrite', tx => {
      for (const id of ids) {
        tx.objectStore(CATALOG).delete(id);
        tx.objectStore(FONTS).delete(id);
      }
    });
    for (const id of ids) forgetFace(id);
    publish(catalog.filter(font => !ids.includes(font.id)));
    notifyOtherWindows();
  });
}

/** Ask the user for a font file: native dialog in Tauri, file input in the browser. */
export async function pickFontFile(): Promise<{ name: string; data: ArrayBuffer } | null> {
  if (isTauri()) {
    const path = await openDialog({
      multiple: false,
      filters: [{ name: i18n.t('fontFamilySelect.fileFilter'), extensions: EXTENSIONS }],
    });
    if (!path) return null;
    const bytes = await readLocalBinaryFile(path);
    return { name: path.split(/[\\/]/).pop() ?? path, data: bytes.slice().buffer };
  }
  const input = Object.assign(document.createElement('input'), { type: 'file', accept: EXTENSIONS.map(e => `.${e}`).join(',') });
  const file = await new Promise<File | null>(resolve => {
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.oncancel = () => resolve(null);
    input.click();
  });
  return file && { name: file.name, data: await file.arrayBuffer() };
}
