import { isTauri } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { readLocalBinaryFile } from './local-file-access';

// Uploaded font files live in IndexedDB (localStorage is too small for font
// binaries) and are registered with document.fonts at startup, so any CSS
// font-family value naming them works in xterm and the editor.
// ponytail: fonts stay on this device; config sync carries only the name, other devices fall back to monospace.
const EXTENSIONS = ['ttf', 'otf', 'woff', 'woff2'];
const STORE = 'fonts';
const families: string[] = [];

function store<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('r-shell-custom-fonts', 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error ?? new Error('IndexedDB unavailable'));
    open.onsuccess = () => {
      const request = run(open.result.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => { resolve(request.result); open.result.close(); };
      request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); open.result.close(); };
    };
  });
}

async function register(family: string, data: ArrayBuffer): Promise<void> {
  // load() rejects anything that is not a usable font, before it is stored.
  document.fonts.add(await new FontFace(family, data).load());
  if (!families.includes(family)) families.push(family);
}

export const customFontFamilies = (): readonly string[] => families;

export const customFontValue = (family: string) => `'${family}', monospace`;

/** Register every stored font. Call once before the UI renders. */
export async function loadCustomFonts(): Promise<void> {
  const [keys, values] = await Promise.all([
    store('readonly', s => s.getAllKeys() as IDBRequest<string[]>),
    store('readonly', s => s.getAll() as IDBRequest<ArrayBuffer[]>),
  ]);
  await Promise.allSettled(keys.map((key, i) => register(key, values[i])));
}

/** Family name for an uploaded file. It is interpolated into a quoted CSS font-family value, so only safe characters survive. */
export const fontFamilyFromFileName = (fileName: string) =>
  fileName.replace(/\.[^.]+$/, '').replace(/[^\w .-]/g, '').trim() || 'Custom Font';

/** Validate, store and register a font file; returns its family name. */
export async function addCustomFont(fileName: string, data: ArrayBuffer): Promise<string> {
  const family = fontFamilyFromFileName(fileName);
  await register(family, data);
  await store('readwrite', s => s.put(data, family));
  return family;
}

/** Forget a stored font and unregister it from the document. */
export async function removeCustomFont(family: string): Promise<void> {
  await store('readwrite', s => s.delete(family));
  const faces: FontFace[] = [];
  document.fonts.forEach(face => { if (face.family.replace(/^['"]|['"]$/g, '') === family) faces.push(face); });
  faces.forEach(face => document.fonts.delete(face));
  const index = families.indexOf(family);
  if (index >= 0) families.splice(index, 1);
}

/** Ask the user for a font file: native dialog in Tauri, file input in the browser. */
export async function pickFontFile(): Promise<{ name: string; data: ArrayBuffer } | null> {
  if (isTauri()) {
    const path = await openDialog({ multiple: false, filters: [{ name: 'Fonts', extensions: EXTENSIONS }] });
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
