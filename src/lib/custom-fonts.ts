import { isTauri, invoke } from '@tauri-apps/api/core';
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

// Tell other windows to refresh after cutover. Only the native catalog can
// confirm that this origin's migration has actually committed.
const BACKEND_MARKER = 'rshell-custom-fonts-backend';
const TAURI_BACKEND = 'tauri';

export interface CustomFont {
  readonly id: string;
  readonly label: string;
  readonly value: string;
}

interface StoredFont {
  id: string;
  label: string;
  data: ArrayBuffer;
}

const faces = new Map<string, FontFace>();
const requested = new Set<string>();
const listeners = new Set<() => void>();
let catalog: readonly CustomFont[] = Object.freeze([]);
let pending = Promise.resolve();
let listening = false;
let initialized = false;
// null until the first load picks a backend. When the migration fails we stay
// on IndexedDB for this session and keep the old data intact.
let tauriBackend: boolean | null = null;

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

function labelFromFileName(fileName: string): string {
  const basename = fileName.split(/[\\/]/).pop() || i18n.t('fontFamilySelect.defaultLabel');
  return basename.replace(/\.[^.]+$/, '') || basename;
}

function publish(fonts: readonly CustomFont[]): void {
  // Keep the caller's indices aligned with its FontFace load results.
  const entries = [...fonts].sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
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

async function loadFace(id: string, data: ArrayBuffer): Promise<void> {
  if (faces.has(id)) return;
  const face = await new FontFace(id, data).load();
  document.fonts.add(face);
  faces.set(id, face);
}

function openFontDatabase(name: string, version: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(name, version);
    let blocked = false;
    open.onblocked = () => {
      blocked = true;
      reject(new Error(i18n.t('fontFamilySelect.upgradeBlocked')));
    };
    open.onupgradeneeded = event => {
      if (blocked) {
        open.transaction!.abort();
        return;
      }
      if (event.oldVersion >= 2) return; // V3 keeps both V2 stores intact.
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

async function openDatabase(): Promise<IDBDatabase> {
  // An exclusive version upgrade drains all existing transactions before
  // the snapshot and rejects later opens from v1/v2 desktop writers.
  if (isTauri()) return openFontDatabase(DATABASE, 3);
  try {
    return await openFontDatabase(DATABASE, 2);
  } catch (error) {
    if ((error as DOMException)?.name !== 'VersionError') throw error;
    // Browser development can share the dev webview's origin. Keep new
    // browser writes separate once desktop has claimed the legacy stores.
    return openFontDatabase(`${DATABASE}-browser`, 2);
  }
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

// ── Tauri app-data backend ──────────────────────────────────────────────

function toBase64(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function fromBase64(text: string): ArrayBuffer {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

interface CatalogEntry {
  id: string;
  label: string;
}

/** Read every font still stored by an older release, upgrading v1 in place. */
async function readLegacyFonts(): Promise<StoredFont[]> {
  const entries = await transaction('readonly', tx => {
    const rows: { id: string; label: string; bytes: IDBRequest<ArrayBuffer | undefined> }[] = [];
    const request = tx.objectStore(CATALOG).openCursor();
    request.onsuccess = () => {
      const row = request.result;
      if (!row) return;
      if (typeof row.key === 'string' && typeof row.value === 'string') {
        rows.push({
          id: row.key,
          label: row.value,
          bytes: tx.objectStore(FONTS).get(row.key) as IDBRequest<ArrayBuffer | undefined>,
        });
      }
      row.continue();
    };
    return rows;
  });
  const fonts: StoredFont[] = [];
  for (const { id, label, bytes } of entries) {
    const data = bytes.result;
    if (data) fonts.push({ id, label, data });
  }
  return fonts;
}

function clearLegacyFonts(): Promise<void> {
  // Keep the empty v3 database. Deleting it would let an older instance
  // recreate v2 and acknowledge writes the native catalog will never see.
  return transaction('readwrite', tx => {
    tx.objectStore(CATALOG).clear();
    tx.objectStore(FONTS).clear();
  });
}

/**
 * Copy legacy IndexedDB fonts into the app data directory exactly once.
 *
 * Ids are written verbatim, so the CSS values already saved in terminal and
 * editor settings keep pointing at the same fonts. Clear the legacy records
 * only after the native catalog commits so a failed copy can be retried.
 */
async function migrateToTauriBackend(): Promise<boolean> {
  // A blocked or unreadable legacy database is not a reason to switch
  // backends: the fallback uses the same database, so let the error surface.
  const legacy = await readLegacyFonts();
  try {
    await invoke('custom_font_migrate', {
      fonts: legacy.map(({ id, label, data }) => ({
        id,
        // Match Rust str::trim (Unicode White_Space, including U+0085).
        // v3.4.4 accepted blank names such as "   .ttf". Preserve all others.
        label: /^\p{White_Space}*$/u.test(label) ? i18n.t('fontFamilySelect.defaultLabel') : label,
        data: toBase64(data),
      })),
    });
  } catch {
    // Keep the legacy data usable (and undeleted) for this session.
    return false;
  }
  try {
    localStorage.setItem(BACKEND_MARKER, TAURI_BACKEND);
  } catch {
    // A full or disabled localStorage cannot undo the native commit.
  }
  await clearLegacyFonts().catch(() => {});
  return true;
}

/** Cache a successful cutover; fallback windows recheck it on the next operation. */
async function resolveTauriBackend(): Promise<boolean> {
  if (tauriBackend === true) return true;
  if (!isTauri()) {
    tauriBackend = false;
    return false;
  }
  // A read-only viewer cannot invoke migration. Consult the same native
  // marker as the writer, even if the storage notification was lost.
  if (await invoke<boolean>('custom_font_migration_complete').catch(() => false)) {
    tauriBackend = true;
    return true;
  }
  if (tauriBackend === false) return false;
  tauriBackend = await migrateToTauriBackend();
  return tauriBackend;
}

async function refreshTauri(strictFamilies?: ReadonlySet<string>): Promise<void> {
  const entries = await invoke<CatalogEntry[]>('custom_font_list');
  const fonts = entries.map(({ id, label }) => fontEntry(id, label));
  const ids = new Set(fonts.map(font => font.id));
  for (const id of faces.keys()) {
    if (!ids.has(id)) forgetFace(id);
  }
  const loaded = await Promise.allSettled(fonts.map(async font => {
    if (!requested.has(font.id.toLowerCase()) || faces.has(font.id)) return;
    const data = fromBase64(await invoke<string>('custom_font_read', { id: font.id }));
    await loadFace(font.id, data);
  }));
  initialized = true;
  publish(fonts);
  for (const [i, result] of loaded.entries()) {
    if (result.status === 'rejected' && strictFamilies?.has(fonts[i].id.toLowerCase())) {
      throw result.reason;
    }
  }
}

// ── IndexedDB backend (browser dev and migration fallback) ──────────────

async function refreshIndexedDb(strictFamilies?: ReadonlySet<string>): Promise<void> {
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
    await loadFace(font.id, bytes.result);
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

async function refresh(strictFamilies?: ReadonlySet<string>): Promise<void> {
  if (await resolveTauriBackend()) return refreshTauri(strictFamilies);
  return refreshIndexedDb(strictFamilies);
}

function observeChanges(): void {
  if (listening) return;
  listening = true;
  window.addEventListener('storage', event => {
    if (event.key === CHANGED || event.key === BACKEND_MARKER) {
      void enqueue(() => refresh()).catch(() => {});
    }
  });
}

function notifyOtherWindows(): void {
  try {
    localStorage.setItem(CHANGED, crypto.randomUUID());
  } catch {
    // The font store is authoritative even when localStorage notifications are unavailable.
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

async function addTauriFont(id: string, fileName: string, data: ArrayBuffer): Promise<CustomFont> {
  // A loaded face can outlive its file. Let the native store deduplicate
  // under its lock even if this window already knows the content id.
  const existingFace = faces.get(id);
  const face = existingFace ?? await new FontFace(id, data).load();
  const label = await invoke<string>('custom_font_store', {
    id, label: labelFromFileName(fileName), data: toBase64(data),
  });
  const font = fontEntry(id, label);
  if (!existingFace) {
    document.fonts.add(face);
    faces.set(id, face);
  }
  publish([...catalog.filter(entry => entry.id !== font.id), font]);
  notifyOtherWindows();
  return font;
}

async function addIndexedDbFont(id: string, fileName: string, data: ArrayBuffer): Promise<CustomFont> {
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
}

export function addCustomFont(fileName: string, data: ArrayBuffer): Promise<CustomFont> {
  observeChanges();
  return enqueue(async () => {
    if (data.byteLength > MAX_FONT_BYTES) {
      throw new Error(i18n.t('fontFamilySelect.fileTooLarge', { limit: MAX_FONT_LABEL }));
    }
    const id = await contentId(data);
    if (await resolveTauriBackend()) return addTauriFont(id, fileName, data);
    // Desktop fallback is read-only: another window may already have taken
    // the legacy snapshot without publishing the completed migration yet.
    if (isTauri()) throw new Error(i18n.t('fontFamilySelect.migrationReadOnly'));
    return addIndexedDbFont(id, fileName, data);
  });
}

export function removeCustomFonts(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return Promise.resolve();
  return enqueue(async () => {
    if (await resolveTauriBackend()) {
      await invoke('custom_font_delete', { ids });
    } else {
      if (isTauri()) throw new Error(i18n.t('fontFamilySelect.migrationReadOnly'));
      await transaction('readwrite', tx => {
        for (const id of ids) {
          tx.objectStore(CATALOG).delete(id);
          tx.objectStore(FONTS).delete(id);
        }
      });
    }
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
