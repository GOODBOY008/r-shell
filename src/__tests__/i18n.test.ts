import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import i18n from '../lib/i18n';
import { changeLanguage, applyLanguageFromPreference, getLanguagePreference, AUTO } from '../lib/i18n';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import en from '../locales/en.json';
import zhCN from '../locales/zh-CN.json';
import pl from '../locales/pl.json';
import ptBR from '../locales/pt-BR.json';
import arEG from '../locales/ar-EG.json';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) => {
    if (command === 'get_system_locale') throw new Error('Tauri bridge unavailable');
  }),
}));

describe('i18n', () => {
  // The i18n instance is process-global; without this reset, shuffled tests
  // inherit whatever language the previous test left behind.
  beforeEach(async () => {
    localStorage.clear();
    await changeLanguage('en');
  });

  it('should initialize with English', () => {
    expect(i18n.language).toBe('en');
  });

  it('should have common keys loaded', () => {
    expect(i18n.t('common.cancel')).toBe('Cancel');
    expect(i18n.t('common.save')).toBe('Save');
  });

  it('should switch language to zh-CN', async () => {
    await changeLanguage('zh-CN');
    expect(i18n.language).toBe('zh-CN');
    await i18n.changeLanguage('en');
    expect(i18n.language).toBe('en');
  });

  it('should handle interpolation', () => {
    const result = i18n.t('connectionDialog.toast.profileSaved', { name: 'My Server' });
    expect(result).toContain('My Server');
  });

  it('should handle pluralization', () => {
    const single = i18n.t('fileBrowser.toast.queuedUpload', { count: 1 });
    const plural = i18n.t('fileBrowser.toast.queuedUpload', { count: 5 });
    expect(single).toContain('1 file');
    expect(plural).toContain('5 files');
  });

  it('should switch language to pl', async () => {
    await changeLanguage('pl');
    expect(i18n.language).toBe('pl');
    expect(i18n.t('common.cancel')).toBe('Anuluj');
    await i18n.changeLanguage('en');
  });

  it('uses the Polish plural forms i18next selects per count', async () => {
    await changeLanguage('pl');
    // Polish has three integer plural categories; each must resolve to its
    // own form rather than falling back to _other.
    expect(i18n.t('filePanel.statusBar.items', { count: 1 })).toBe('1 element');
    expect(i18n.t('filePanel.statusBar.items', { count: 3 })).toBe('3 elementy');
    expect(i18n.t('filePanel.statusBar.items', { count: 7 })).toBe('7 elementów');
    await i18n.changeLanguage('en');
  });

  it('uses Brazilian Portuguese plural forms and syncs the native menu and document language', async () => {
    await changeLanguage('pt-BR');
    try {
      expect(i18n.t('filePanel.statusBar.items', { count: 0 })).toBe('Nenhum item');
      expect(i18n.t('filePanel.statusBar.items', { count: 1 })).toBe('1 item');
      expect(i18n.t('filePanel.statusBar.items', { count: 2 })).toBe('2 itens');
      expect(i18n.t('filePanel.statusBar.items', { count: 1_000_000 })).toBe('1.000.000 de itens');
      expect(i18n.t('connectionDialog.toast.profileSaved', { name: 'My Server' })).toBe('Perfil salvo: My Server');
      expect(document.documentElement.lang).toBe('pt-BR');
      await vi.waitFor(() => {
        expect(invoke).toHaveBeenLastCalledWith('update_menu_language', {
          translations: expect.objectContaining({ 'menuBar.file': 'Arquivo', 'menuBar.quit': 'Encerrar R-Shell' }),
        });
      });
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('every t() key used in source code exists in every locale', () => {
    // Guard against future hardcoded translation keys: collect every literal
    // t('...') / i18n.t('...') key from the source tree and assert it resolves
    // in en.json (accounting for plural/context suffixes like _one/_other).
    // vitest runs from the project root, so process.cwd() reliably points at
    // the repo root; scanning src/ from there keeps this ESM-safe (no
    // require()/__dirname which are unavailable in "type": "module" files).
    const srcDir = path.join(process.cwd(), 'src');

    function flatten(d: Record<string, unknown>, prefix = ''): Record<string, unknown> {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(d)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object') Object.assign(out, flatten(v as Record<string, unknown>, key));
        else out[key] = v;
      }
      return out;
    }
    const enFlat = flatten(en);
    const locales: Record<string, Record<string, unknown>> = {
      'zh-CN': flatten(zhCN),
      pl: flatten(pl),
      'pt-BR': flatten(ptBR),
      'ar-EG': flatten(arEG),
    };

    const suffixes = ['one', 'other', 'zero', 'two', 'few', 'many', 'plural'];
    const resolveKey = (k: string): boolean =>
      k in enFlat ||
      suffixes.some((s) => `${k}_${s}` in enFlat) ||
      // context variants (e.g. directoryTransferDialog.toast.complete_upload)
      Object.keys(enFlat).some((ek) => ek.startsWith(`${k}_`));

    const used = new Set<string>();
    function walk(dir: string): void {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'locales' || entry.name === '__tests__' || entry.name === '__mocks__') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) {
          const content = readFileSync(full, 'utf8');
          for (const m of content.matchAll(/(?:\bt|i18n\.t)\(\s*['"]([^'"]+)['"]/g)) {
            const key = m[1];
            if (key.includes('${') || key.includes(' + ')) continue; // dynamic keys
            used.add(key);
          }
        }
      }
    }
    walk(srcDir);

    const missing = [...used].filter((k) => !resolveKey(k)).sort();
    expect(missing).toEqual([]);

    // Every locale must cover the same keys as en.json. Plural keys are
    // compared by base key: i18next derives the suffix from the language's
    // CLDR categories, so Polish legitimately has _few/_many where English
    // only has _one/_other.
    const pluralSuffixes = ['zero', 'one', 'two', 'few', 'many', 'other'];
    const baseKey = (k: string): string => {
      const suffix = pluralSuffixes.find((s) => k.endsWith(`_${s}`));
      return suffix ? k.slice(0, -(suffix.length + 1)) : k;
    };
    const baseKeys = (flat: Record<string, unknown>): string[] =>
      [...new Set(Object.keys(flat).map(baseKey))].sort();

    for (const [locale, flat] of Object.entries(locales)) {
      expect(baseKeys(flat), `key parity for ${locale}`).toEqual(baseKeys(enFlat));
    }
  });
});

describe('i18n language preference', () => {
  beforeEach(() => {
    localStorage.removeItem('r-shell-language');
  });

  it('defaults to the AUTO sentinel when no preference is stored', () => {
    expect(getLanguagePreference()).toBe(AUTO);
  });

  it('persists an explicit choice as the concrete code', async () => {
    await changeLanguage('zh');
    expect(getLanguagePreference()).toBe('zh-CN');
    expect(i18n.language).toBe('zh-CN');
  });

  it('persists the AUTO sentinel without storing a concrete code', async () => {
    await changeLanguage(AUTO);
    expect(getLanguagePreference()).toBe(AUTO);
  });

  it('follows the OS locale when Brazilian Portuguese is selected in the system', async () => {
    vi.mocked(invoke).mockResolvedValueOnce('pt_BR');
    await changeLanguage(AUTO);
    expect(getLanguagePreference()).toBe(AUTO);
    expect(i18n.language).toBe('pt-BR');
  });

  it.each([
    ['startup', applyLanguageFromPreference],
    ['an earlier Auto selection', () => changeLanguage(AUTO)],
  ] as const)('keeps a manual choice when the system locale from %s resolves later', async (_source, applyAuto) => {
    let resolveSystemLocale!: (locale: string) => void;
    const systemLocale = new Promise<string>(resolve => { resolveSystemLocale = resolve; });
    vi.mocked(invoke).mockReturnValueOnce(systemLocale);
    const pending = applyAuto();

    await changeLanguage('pt-BR');
    resolveSystemLocale('en-US');
    await pending;

    expect(getLanguagePreference()).toBe('pt-BR');
    expect(i18n.language).toBe('pt-BR');
  });

  it.each([['zh-CN', 'zh-CN'], ['pt-BR', 'pt-BR'], ['pt', 'pt-BR'], ['ar', 'ar-EG'], ['ar-SA', 'ar-EG'], ['de-DE', 'en']])(
    'resolves AUTO from browser locale %s when the Tauri bridge is unavailable',
    async (locale, expected) => {
      const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue(locale);
      try {
        await changeLanguage(AUTO);
        expect(getLanguagePreference()).toBe(AUTO);
        expect(i18n.language).toBe(expected);
      } finally {
        language.mockRestore();
      }
    },
  );

  it('uses the six Arabic plural forms', async () => {
    await changeLanguage('ar-EG');
    expect([0, 1, 2, 3, 11, 100].map(count => i18n.t('app.quitSessionsTitle', { count }))).toEqual([
      'لا توجد جلسات نشطة',
      'جلسة نشطة واحدة',
      'جلستان نشطتان',
      '3 جلسات نشطة',
      '11 جلسة نشطة',
      '100 جلسة نشطة',
    ]);
  });

  it.each(['zh-CN', 'pt-BR', 'ar-EG'])('re-applies the stored %s preference on startup', async locale => {
    await changeLanguage(locale);
    expect(localStorage.getItem('r-shell-language')).toBe(locale);
    await i18n.changeLanguage('en');
    await applyLanguageFromPreference();
    expect(i18n.language).toBe(locale);
  });
});
