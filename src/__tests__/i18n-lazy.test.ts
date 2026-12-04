import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n, { changeLanguage } from '../lib/i18n';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => {}) }));

describe('lazy locale loading', () => {
  beforeEach(() => {
    localStorage.removeItem('r-shell-language');
  });

  it('ships only English until another language is selected', () => {
    expect(i18n.hasResourceBundle('en', 'translation')).toBe(true);
    expect(i18n.hasResourceBundle('pl', 'translation')).toBe(false);
    expect(i18n.hasResourceBundle('pt-BR', 'translation')).toBe(false);
  });

  it('loads the selected locale before switching the active language', async () => {
    await changeLanguage('pl');

    expect(i18n.hasResourceBundle('pl', 'translation')).toBe(true);
    expect(i18n.language).toBe('pl');
    expect(i18n.t('common.cancel')).toBe('Anuluj');

    await changeLanguage('en');
  });

  it('keeps the current language when a locale chunk fails to load', async () => {
    const addResourceBundle = vi
      .spyOn(i18n, 'addResourceBundle')
      .mockImplementation(() => {
        throw new Error('locale chunk unavailable');
      });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await changeLanguage('pt-BR');

      // The switch happens only after the bundle is registered, so a failed
      // load leaves the previous language intact instead of showing raw keys.
      expect(i18n.language).toBe('en');
      expect(i18n.t('common.cancel')).toBe('Cancel');
      expect(i18n.hasResourceBundle('pt-BR', 'translation')).toBe(false);
      expect(warn).toHaveBeenCalled();
    } finally {
      addResourceBundle.mockRestore();
      warn.mockRestore();
    }
  });
});
