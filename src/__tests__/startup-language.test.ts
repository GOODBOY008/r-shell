import { afterEach, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import { recoverConfigSync } from '../lib/config-sync/controller';
import en from '../locales/en.json';
import pl from '../locales/pl.json';

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock('../lib/config-export-import', () => ({ recoverManagedBackup: vi.fn() }));
vi.mock('../lib/config-sync/controller', () => ({ recoverConfigSync: vi.fn() }));
vi.mock('../App', async () => {
  const { useTranslation } = await import('react-i18next');
  return { default: () => useTranslation().t('common.cancel') };
});
vi.mock('../components/config-sync-review', () => ({ ConfigSyncRuntime: () => null }));
vi.mock('react-dom/client', { spy: true });

afterEach(() => {
  vi.mocked(createRoot).mock.results[0]?.value.unmount();
  vi.doUnmock('@/locales/zh-CN.json');
  vi.doUnmock('@/locales/pl.json');
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.removeItem('r-shell-language');
  document.documentElement.removeAttribute('lang');
  document.body.replaceChildren();
});

it.each([
  ['en-US', 'en', 'Cancel'],
  ['pl-PL', 'pl', 'Anuluj'],
])('follows %s in Auto mode when the WebView Chinese bundle arrives late', async (osLocale, language, cancel) => {
  vi.resetModules();
  localStorage.setItem('r-shell-language', 'auto');
  vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  vi.mocked(invoke).mockImplementation(async command => command === 'get_system_locale' ? osLocale : undefined);
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);

  const recovery = Promise.withResolvers<boolean>();
  vi.mocked(recoverConfigSync).mockReturnValueOnce(recovery.promise);
  const chineseChunk = Promise.withResolvers<void>();
  const loadChinese = vi.fn(() => chineseChunk.promise);
  vi.doMock('@/locales/zh-CN.json', async importOriginal => {
    await loadChinese();
    return importOriginal();
  });

  const locale = await import('../lib/i18n');
  const applyPreference = vi.spyOn(locale, 'applyLanguageFromPreference');
  await import('../main');
  // The initial import and config recovery must be able to start in parallel.
  await vi.waitFor(() => {
    expect(recoverConfigSync).toHaveBeenCalledOnce();
    expect(loadChinese).toHaveBeenCalledOnce();
  });
  recovery.resolve(false);
  await recovery.promise;
  // Let any preference lookup already started by bootstrap finish first,
  // including the Polish import, before delivering the slower Chinese chunk.
  await applyPreference.mock.results[0]?.value;
  chineseChunk.resolve();
  await vi.dynamicImportSettled();

  expect(invoke).toHaveBeenCalledWith('get_system_locale');
  expect(locale.default.language).toBe(language);
  await vi.waitFor(() => expect(root.textContent).toBe(cancel));
  expect(document.documentElement.lang).toBe(language);
  expect(localStorage.getItem('r-shell-language')).toBe('auto');
});

it.each([
  { chunk: 'loads', language: 'pl', strings: pl },
  { chunk: 'fails', language: 'en', strings: en },
])('shows the recovery error and Retry button in $language when the saved Polish bundle $chunk', async ({ chunk, language, strings }) => {
  vi.resetModules();
  localStorage.setItem('r-shell-language', 'pl');
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);

  const polishChunk = Promise.withResolvers<void>();
  vi.doMock('@/locales/pl.json', async importOriginal => {
    await polishChunk.promise;
    if (chunk === 'fails') throw new Error('Polish bundle unavailable');
    return importOriginal();
  });
  vi.mocked(recoverConfigSync).mockRejectedValueOnce(new Error('Recovery required'));

  await import('../main');
  expect(recoverConfigSync).toHaveBeenCalledOnce();
  polishChunk.resolve();
  await vi.dynamicImportSettled();

  expect(root.querySelector('p')?.textContent).toBe(strings.cloudSync.errors.SYNC_RECOVERY_REQUIRED);
  const retry = root.querySelector('button');
  expect(retry?.textContent).toBe(strings.cloudSync.retry);
  expect(document.documentElement.lang).toBe(language);
  expect(createRoot).not.toHaveBeenCalled();
  retry!.click();
  await vi.dynamicImportSettled();
  await vi.waitFor(() => expect(root.textContent).toBe(strings.common.cancel));
  expect(recoverConfigSync).toHaveBeenCalledTimes(2);
});
