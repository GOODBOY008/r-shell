import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SettingsModal } from '../components/settings-modal';
import { DEFAULT_SETTINGS } from '../components/settings/shared';
import { APP_SETTINGS_STORAGE_KEY } from '../lib/keyboard-shortcuts';
import { pickConfigBundle } from '../lib/config-export-import';
import i18n from '../lib/i18n';
import { readLocalShellPath } from '../lib/local-shell-settings';
import { notify } from '../lib/notifications';

vi.mock('../lib/config-export-import', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/config-export-import')>(),
  pickConfigBundle: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  isTauri: () => false,
  invoke: vi.fn().mockResolvedValue([]),
}));

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  localStorage.clear();
  globalThis.ResizeObserver = MockResizeObserver;
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(pickConfigBundle).mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function section(name: string) {
  fireEvent.click(screen.getByRole('button', { name, exact: true }));
}

function selectValue(name: string, expected: string) {
  expect(screen.getByRole('combobox', { name, exact: true }).textContent).toBe(expected);
}

describe('SettingsModal default values', () => {
  it('lets users opt into the two terminal mouse gestures independently', () => {
    const view = render(<SettingsModal open onOpenChange={vi.fn()} />);
    const copy = () => screen.getByRole('switch', { name: 'Copy on selection' });
    const paste = () => screen.getByRole('switch', { name: 'Paste on right-click' });
    expect(copy().getAttribute('aria-checked')).toBe('false');
    expect(paste().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(copy());
    expect(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    view.rerender(<SettingsModal open={false} onOpenChange={vi.fn()} />);
    view.rerender(<SettingsModal open onOpenChange={vi.fn()} />);
    expect(copy().getAttribute('aria-checked')).toBe('true');
    expect(paste().getAttribute('aria-checked')).toBe('false');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), { target: { value: 'paste' } });
    fireEvent.click(paste());
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!)).toMatchObject({
      copyOnSelect: true, rightClickPaste: true,
    });
  });

  it('saves the local shell path only on this device and restores automatic selection when cleared', () => {
    const onOpenChange = vi.fn();
    const view = render(<SettingsModal open onOpenChange={onOpenChange} />);
    const shellPath = '/Applications/Shell Tools/bin/fish';
    const field = () => screen.getByRole('textbox', { name: 'Default local shell' });
    fireEvent.change(field(), { target: { value: shellPath } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel', exact: true }));
    expect(readLocalShellPath()).toBeUndefined();
    view.rerender(<SettingsModal open={false} onOpenChange={onOpenChange} />);
    view.rerender(<SettingsModal open onOpenChange={onOpenChange} />);
    expect((field() as HTMLInputElement).value).toBe('');
    fireEvent.change(field(), { target: { value: shellPath } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    expect(readLocalShellPath()).toBe(shellPath);
    expect(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)).not.toContain(shellPath);
    fireEvent.change(field(), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    expect(readLocalShellPath()).toBeUndefined();
  });

  it('previews the app, terminal and editor independently and cancels appearance drafts', async () => {
    document.documentElement.classList.remove('dark');
    render(<SettingsModal open onOpenChange={vi.fn()} />);
    section('Interface');
    expect(screen.getAllByRole('radio')).toHaveLength(13);
    expect(screen.getByText('VS Code Light')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }));
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Tokyo Night' }));
    expect(screen.getAllByText('Tokyo Night')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Light' }));
    expect(screen.getByRole('button', { name: 'Light' }).getAttribute('aria-pressed')).toBe('true');
    section('Editor');
    selectValue('Theme', 'Light');
    section('Terminal');
    selectValue('Color Theme', 'Tokyo Night');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(localStorage.getItem('terminalAppearance')).toBeNull();
    expect(localStorage.getItem('rshell-editor-config')).toBeNull();
  });

  it('saves the chosen terminal palette separately from the effective light variant', () => {
    render(<SettingsModal open onOpenChange={vi.fn()} />);
    section('Interface');
    fireEvent.click(screen.getByRole('radio', { name: 'Light' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Solarized Dark' }));
    expect(screen.getAllByText('Solarized Light')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Light' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    expect(JSON.parse(localStorage.getItem('terminalAppearance')!).theme).toBe('solarized-dark');
    expect(JSON.parse(localStorage.getItem('rshell-editor-config')!).theme).toBe('light');
    expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!).theme).toBe('light');
  });

  it('shows defaults in every settings section with real Select components', () => {
    render(<SettingsModal open onOpenChange={vi.fn()} />);
    selectValue('Font Family', 'Menlo');
    selectValue('Color Theme', 'VS Code Dark');
    selectValue('Cursor Style', 'Block');
    expect(screen.getByRole('slider', { name: 'Font Size: 14px' }).getAttribute('aria-valuenow')).toBe('14');
    section('Editor');
    selectValue('Font Family', 'JetBrains Mono');
    selectValue('Theme', 'One Dark');
    selectValue('Tab Size: 2 spaces', '2 spaces');
    section('Connection');
    selectValue('Default Protocol', 'SSH');
    expect(screen.getByRole('slider', { name: 'Connection Timeout: 30s' }).getAttribute('aria-valuenow')).toBe('30');
    section('Security');
    expect(screen.getByRole('switch', { name: 'Host Key Verification' }).getAttribute('aria-checked')).toBe('true');
    section('Interface');
    expect(screen.getByRole('radio', { name: 'Auto (System)' })).toHaveProperty('checked', true);
    selectValue('Connection list font size', '14 px');
    selectValue('Language', 'Auto (System)');
    section('Keyboard');
    expect(screen.getByRole('combobox', { name: 'Context' }).textContent).toContain('All contexts');
    section('Advanced');
    selectValue('Update Channel', 'Stable (recommended)');
  });

  it.each(['Arabic', 'ar-EG', 'العربية'])('finds the Arabic language option when searching for "%s"', (query) => {
    render(<SettingsModal open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), { target: { value: query } });
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Language' }), { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: 'Arabic' })).toBeTruthy();
  });

  it('keeps the prior language when a pack fails and lets the user retry the same selection', async () => {
    localStorage.setItem('r-shell-language', 'auto');
    const loadBundle = vi.spyOn(i18n, 'addResourceBundle').mockImplementationOnce(() => {
      throw new Error('Portuguese bundle unavailable');
    });
    const showError = vi.spyOn(notify, 'error').mockImplementation(() => {});
    const choosePortuguese = () => {
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Language' }), { key: 'ArrowDown' });
      fireEvent.click(screen.getByRole('option', { name: 'Portuguese (Brazil)' }));
    };
    const view = render(<SettingsModal open onOpenChange={vi.fn()} />);
    try {
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), { target: { value: 'Portuguese' } });
      choosePortuguese();
      await waitFor(() => expect(loadBundle).toHaveBeenCalledOnce());
      expect(i18n.language).toBe('en');
      expect(localStorage.getItem('r-shell-language')).toBe('auto');
      selectValue('Language', 'Auto (System)');
      expect(showError).toHaveBeenCalledWith(i18n.t('settings.language.loadFailed'));

      choosePortuguese();
      await screen.findByRole('heading', { name: 'Configurações e preferências' });

      expect(i18n.language).toBe('pt-BR');
      expect(localStorage.getItem('r-shell-language')).toBe('pt-BR');
      view.rerender(<SettingsModal open={false} onOpenChange={vi.fn()} />);
      view.rerender(<SettingsModal open onOpenChange={vi.fn()} />);
      section('Interface');
      selectValue('Idioma', 'Português (Brasil)');
    } finally {
      view.unmount();
      await i18n.changeLanguage('en');
    }
  });

  it.each([
    ["Menlo, Monaco, 'Courier New', monospace", 'Menlo'],
    ['"My Custom Mono", monospace', '"My Custom Mono", monospace'],
  ])('displays an existing font stack and preserves it through save/reopen: %s', (fontFamily, label) => {
    localStorage.setItem('terminalAppearance', JSON.stringify({ fontFamily }));
    localStorage.setItem('rshell-editor-config', JSON.stringify({ fontFamily }));
    const view = render(<SettingsModal open onOpenChange={vi.fn()} />);
    selectValue('Font Family', label);
    section('Editor');
    selectValue('Font Family', label);
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    view.rerender(<SettingsModal open={false} onOpenChange={vi.fn()} />);
    view.rerender(<SettingsModal open onOpenChange={vi.fn()} />);
    selectValue('Font Family', label);
    section('Terminal');
    selectValue('Font Family', label);
  });

  it.each([null, [], 'invalid', Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(key => [key, null]))].map(value => [value]))(
    'repairs invalid app settings when opened and saved: %j', value => {
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify(value));
      render(<SettingsModal open onOpenChange={vi.fn()} />);
      section('Connection');
      selectValue('Default Protocol', 'SSH');
      section('Interface');
      expect(screen.getByRole('radio', { name: 'Auto (System)' })).toHaveProperty('checked', true);
      fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
      expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!)).toMatchObject(DEFAULT_SETTINGS);
    },
  );

  it('discards cancelled edits even when persisted settings are missing or partial', () => {
    const view = render(<SettingsModal open onOpenChange={vi.fn()} />);
    section('Connection');
    fireEvent.click(screen.getByRole('switch', { name: 'Auto Reconnect' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel', exact: true }));
    view.rerender(<SettingsModal open={false} onOpenChange={vi.fn()} />);
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ defaultProtocol: 'Telnet' }));
    view.rerender(<SettingsModal open onOpenChange={vi.fn()} />);
    selectValue('Default Protocol', 'Telnet');
    expect(screen.getByRole('switch', { name: 'Auto Reconnect' }).getAttribute('aria-checked')).toBe('true');
  });

  it('repairs unsupported choices, numeric ranges, and boolean types in app settings', () => {
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({
      defaultProtocol: 'FTP', connectionTimeout: 999, keepAliveInterval: -1,
      theme: 'unknown', updateChannel: 'unknown', autoReconnect: 'false', checkUpdates: 1,
    }));
    render(<SettingsModal open onOpenChange={vi.fn()} />);
    section('Connection');
    selectValue('Default Protocol', 'SSH');
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!)).toMatchObject(DEFAULT_SETTINGS);
  });

  it('keeps valid false preferences and the optional empty update proxy', () => {
    const saved = Object.fromEntries(Object.entries(DEFAULT_SETTINGS).map(([key, value]) => [key, typeof value === 'boolean' ? false : value]));
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify(saved));
    render(<SettingsModal open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!)).toMatchObject(saved);
  });

  it('reloads every imported preference before Save can overwrite the import', async () => {
    vi.mocked(pickConfigBundle).mockResolvedValue({
      version: 1, appVersion: '3.1.4', exportedAt: '2026-11-09T00:00:00Z',
      data: { appSettings: { defaultProtocol: 'Telnet', theme: 'dark', autoReconnect: false }, language: 'en-US' },
    });
    render(<SettingsModal open onOpenChange={vi.fn()} />);
    section('Advanced');
    fireEvent.click(screen.getByRole('button', { name: 'Import Config', exact: true }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Import Config', exact: true })).toHaveProperty('disabled', false));
    section('Connection');
    selectValue('Default Protocol', 'Telnet');
    expect(screen.getByRole('switch', { name: 'Auto Reconnect' }).getAttribute('aria-checked')).toBe('false');
    section('Interface');
    expect(screen.getByRole('radio', { name: 'Dark' })).toHaveProperty('checked', true);
    selectValue('Language', 'English');
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!)).toMatchObject({ defaultProtocol: 'Telnet', theme: 'dark', autoReconnect: false });
  });

  it('restores visible defaults and persists them after reset', () => {
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ copyOnSelect: true, rightClickPaste: true }));
    localStorage.setItem('terminalAppearance', JSON.stringify({ fontFamily: 'Consolas, monospace' }));
    localStorage.setItem('rshell-editor-config', JSON.stringify({ fontFamily: 'Consolas, monospace' }));
    localStorage.setItem('r-shell-language', 'pl');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<SettingsModal open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reset to Defaults' }));
    selectValue('Font Family', 'Menlo');
    section('Editor');
    selectValue('Font Family', 'JetBrains Mono');
    section('Interface');
    selectValue('Language', 'Auto (System)');
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!)).toMatchObject(DEFAULT_SETTINGS);
  });

  it('shows and preserves a 32px editor font selected through the toolbar', () => {
    localStorage.setItem('rshell-editor-config', JSON.stringify({ fontSize: 32 }));
    render(<SettingsModal open onOpenChange={vi.fn()} />);
    section('Editor');
    const slider = screen.getByRole('slider', { name: 'Font Size: 32px' });
    expect(slider.getAttribute('aria-valuenow')).toBe('32');
    expect(slider.getAttribute('aria-valuemax')).toBe('32');
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    expect(JSON.parse(localStorage.getItem('rshell-editor-config')!).fontSize).toBe(32);
  });
});
