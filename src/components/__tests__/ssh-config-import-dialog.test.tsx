import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import en from '@/locales/en.json';
import zhCN from '@/locales/zh-CN.json';
import pl from '@/locales/pl.json';
import ptBR from '@/locales/pt-BR.json';
import arEG from '@/locales/ar-EG.json';
import { SshConfigImportDialog } from '../ssh-config-import-dialog';
import type { ConnectionData } from '@/lib/connection-storage';
import { mergeSshImport, type SshImportPreview } from '@/lib/ssh-config-import';

const { invoke, getConnections, importSshConfig } = vi.hoisted(() => ({
  invoke: vi.fn(), getConnections: vi.fn((): ConnectionData[] => []), importSshConfig: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock('@/lib/notifications', () => ({ notify: { success: vi.fn() } }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@/lib/connection-storage', () => ({
  ConnectionStorageManager: { getConnections, importSshConfig, getValidFolders: () => [] },
}));

const resources = {
  en: { translation: en }, 'zh-CN': { translation: zhCN }, pl: { translation: pl },
  'pt-BR': { translation: ptBR }, 'ar-EG': { translation: arEG },
};

async function show(locale: string) {
  const i18n = createInstance();
  await i18n.use(initReactI18next).init({
    lng: locale,
    fallbackLng: false,
    resources,
    interpolation: { escapeValue: false },
  });
  render(<I18nextProvider i18n={i18n}>
    <SshConfigImportDialog onClose={vi.fn()} onImported={vi.fn()} />
  </I18nextProvider>);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('openSsh.import.preview') }));
}

describe('OpenSSH preview diagnostic translations', () => {
  beforeEach(() => { invoke.mockReset(); getConnections.mockReset(); importSshConfig.mockReset(); });
  afterEach(cleanup);

  it.each(['account', 'source', 'unchanged'])('requires a separate review bound to the final import (%s)', async mode => {
    const source: SshImportPreview = {
      sourcePath: '/config', diagnostics: [], entries: [{
        alias: 'app', importable: true, diagnostics: [],
        config: { host: 'app', port: 22, username: 'ops', authMethod: 'auto', jumpHosts: [] },
      }],
    };
    const saved = mergeSshImport([], source, [{ alias: 'app' }], 'All Connections');
    saved[0].loginPolicy = 'manual';
    source.entries[0].config.username = 'another';
    invoke.mockResolvedValue(source);
    getConnections.mockReturnValue(saved);
    importSshConfig.mockImplementation((preview, choices, folder) => {
      mergeSshImport(saved, preview, choices, folder);
      return 1;
    });
    await show('en');
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select app' }));
    const submit = screen.getByRole('button', { name: 'Import (1)' });
    fireEvent.click(submit);
    const dialog = await screen.findByRole('dialog', { name: 'Review manual login changes' });
    expect(dialog.textContent).toContain('ops@app:22');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(importSshConfig).toHaveBeenCalledOnce();
    fireEvent.click(submit);
    if (mode === 'account') getConnections.mockReturnValue([{ ...saved[0], username: 'stale' }]);
    if (mode === 'source') invoke.mockResolvedValue({ ...source, entries: [] });
    fireEvent.click(await screen.findByRole('button', { name: 'Allow these changes' }));
    if (mode === 'unchanged') {
      await waitFor(() => expect(importSshConfig).toHaveBeenCalledTimes(3));
      expect(importSshConfig.mock.results[2].type).toBe('return');
    } else {
      const message = mode === 'account' ? en.openSsh.import.localChanged : en.loginPolicySync.stale;
      expect(await screen.findByRole('alert')).toHaveProperty('textContent', message);
      expect(importSshConfig).toHaveBeenCalledTimes(2);
    }
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['en', 'This option is not imported', 'Unsupported SSH path token: %Q', 'Match blocks cannot be converted reliably; this source cannot be imported'],
    ['zh-CN', '此选项不会被导入', '不支持的 SSH 路径标记：%Q', '无法可靠转换 Match 配置块，不能导入此来源'],
    ['pl', 'Ta opcja nie zostanie zaimportowana', 'Nieobsługiwany symbol ścieżki SSH: %Q', 'Nie można poprawnie przekonwertować bloków Match; tego źródła nie można zaimportować'],
  ])('translates warnings, interpolation and source-wide diagnostics in %s', async (locale, warning, token, match) => {
    const preview: SshImportPreview = {
      sourcePath: '/config',
      diagnostics: [{ file: '/config', line: 10, option: 'match', severity: 'error', code: 'matchUnsupported' }],
      entries: [{
        alias: 'prod',
        config: { host: 'prod.example', port: 22, username: 'user', authMethod: 'auto', jumpHosts: [] },
        importable: false,
        diagnostics: [
          { file: '/config', line: 2, option: 'localcommand', severity: 'warning', code: 'ignoredOption' },
          { file: '/included', line: 3, option: 'identityfile', severity: 'error', code: 'unsupportedToken', params: { token: '%Q' } },
        ],
      }],
    };
    invoke.mockResolvedValue(preview);
    await show(locale);
    expect((await screen.findByText(`/config:10 · match: ${match}`)).textContent).toContain(match);
    fireEvent.click(screen.getByRole('button', { name: /prod.*user@prod.example:22/ }));
    expect(screen.getByText(`/config:2 · localcommand: ${warning}`).textContent).toContain(warning);
    expect(screen.getByText(`/included:3 · identityfile: ${token}`).textContent).toContain('%Q');
    expect(invoke).toHaveBeenCalledWith('preview_ssh_config_import', { path: undefined });
  });

  it.each(Object.entries(resources))('shows the IP version on the correct hop and explains rejected flags in %s', async (locale, { translation }) => {
    const target = { host: 'target', port: 22, username: 'user', authMethod: 'auto' as const };
    const preview: SshImportPreview = {
      sourcePath: '/config', diagnostics: [],
      entries: [
        ...(['inet', 'inet6'] as const).map(addressFamily => ({
          alias: addressFamily, importable: true, diagnostics: [],
          config: {
            ...target, jumpHosts: [{ ...target, host: addressFamily === 'inet6' ? '2001:db8::1' : 'gateway', addressFamily }],
          },
        })),
        {
          alias: 'blocked', importable: false, config: { ...target, jumpHosts: [] },
          diagnostics: [
            { file: '/config', line: 4, option: 'proxycommand', severity: 'error', code: 'proxyCommandOptionUnsupported', params: { flag: '-4' } },
            { file: '/config', line: 6, option: 'proxycommand', severity: 'error', code: 'proxyCommandAddressMismatch', params: { flag: '-6' } },
          ],
        },
      ],
    };
    invoke.mockResolvedValue(preview);
    await show(locale);
    for (const family of ['inet', 'inet6'] as const) {
      const address = family === 'inet6' ? '[2001:db8::1]' : 'gateway';
      const hop = `user@${address}:22 (${translation.openSsh.addressFamily[family]})`;
      fireEvent.click(await screen.findByText(`${hop} → user@target:22`));
      expect(screen.getByText(hop)).toBeTruthy();
    }
    expect(screen.getByRole('checkbox', { name: /blocked/ })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByText('blocked'));
    expect(screen.getByText(/^\/config:4 · proxycommand: /).textContent).toContain('-4');
    expect(screen.getByText(/^\/config:6 · proxycommand: /).textContent).toContain('-6');
  });

  it.each([
    ['en', 'Cannot read configuration file /missing: EACCES'],
    ['zh-CN', '无法读取配置文件 /missing：EACCES'],
    ['pl', 'Nie można odczytać pliku konfiguracji /missing: EACCES'],
  ])('translates native preview errors in %s', async (locale, expected) => {
    invoke.mockRejectedValue({ code: 'fileAccess', params: { path: '/missing', detail: 'EACCES' } });
    await show(locale);
    expect((await screen.findByRole('alert')).textContent).toBe(expected);
  });
});
