import { IDBFactory } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { open } from '@tauri-apps/plugin-dialog';
import { changeLanguage } from '../i18n';
import { pickFontFile, removeCustomFonts } from '../custom-fonts';
import zhCN from '@/locales/zh-CN.json';

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn().mockResolvedValue(null) }));

afterEach(async () => {
  vi.unstubAllGlobals();
  await changeLanguage('en');
  localStorage.removeItem('r-shell-language');
});

it.each([
  ['zh-CN', '字体'],
  ['pl', 'Czcionki'],
  ['pt-BR', 'Fontes'],
  ['ar-EG', 'الخطوط'],
])('uses the selected %s language in the native font picker', async (locale, filterName) => {
  await changeLanguage(locale);
  await pickFontFile();
  expect(open).toHaveBeenLastCalledWith(expect.objectContaining({
    filters: [{ name: filterName, extensions: ['ttf', 'otf', 'woff', 'woff2'] }],
  }));
});

it('explains a blocked storage upgrade in the current language', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  const oldWindow = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('r-shell-custom-fonts', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('fonts');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await changeLanguage('zh-CN');
    await expect(removeCustomFonts(['旧字体'])).rejects.toThrow(zhCN.fontFamilySelect.upgradeBlocked);
  } finally {
    oldWindow.close();
  }
});
