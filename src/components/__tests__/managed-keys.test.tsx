import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import i18n from '@/lib/i18n';
import { pickPrivateKeyFile } from '@/lib/key-file-picker';
import { ManagedKeyImport } from '../managed-key-import';
import { ManagedKeyManager } from '../managed-key-manager';
import { ManagedKeyPicker } from '../managed-key-picker';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/lib/key-file-picker', () => ({ pickPrivateKeyFile: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));

const key = { id: 'SHA256:example', algorithm: 'ssh-ed25519', encrypted: false, name: 'Cloud', portable: false, hasPassphrase: false, pendingWithdrawal: false };
beforeEach(async () => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  await i18n.changeLanguage('en');
  localStorage.clear();
  vi.mocked(invoke).mockReset().mockImplementation(async command => {
    if (command === 'managed_key_list') return [];
    return key;
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('managed keys', () => {
  it('selects by fingerprint and allows switching back to a key file', async () => {
    vi.mocked(invoke).mockResolvedValue([key]);
    const change = vi.fn();
    const picker = render(<ManagedKeyPicker id="test-key" onChange={change} />);
    const trigger = screen.getByRole('combobox', { name: 'Key source' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'Cloud · SHA256:example' }));
    expect(change).toHaveBeenLastCalledWith(key.id);
    picker.rerender(<ManagedKeyPicker id="test-key" selected={key.id} onChange={change} />);
    expect(trigger.textContent).toContain(key.name);
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: i18n.t('managedKeys.file') }));
    expect(change).toHaveBeenLastCalledWith(undefined);
  });

  it('inspects the source before importing and defaults to this device', async () => {
    const imported = vi.fn();
    render(<ManagedKeyImport onImported={imported} />);
    fireEvent.click(screen.getByRole('button', { name: 'Import key' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Paste private key' }), { target: { value: 'test fixture' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check fingerprint' }));
    await screen.findByText(/SHA256:example/);
    fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'Cloud' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(imported).toHaveBeenCalledWith(key));
    expect(invoke).toHaveBeenCalledWith('managed_key_import', { text: 'test fixture', passphrase: null, name: 'Cloud', remember: false, portable: false, expectedId: key.id });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(JSON.stringify(localStorage)).not.toContain('test fixture');
  });

  it('passes the file chosen by the native picker and the explicit portable and remember choices', async () => {
    vi.mocked(pickPrivateKeyFile).mockResolvedValue('/chosen/team.pem');
    vi.mocked(invoke).mockImplementation(async command => command === 'managed_key_list' ? [] : { ...key, encrypted: true });
    render(<ManagedKeyImport />);
    fireEvent.click(screen.getByRole('button', { name: 'Import key' }));
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Key source' }), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: i18n.t('managedKeys.file') }));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('connectionDialog.button.browseKey') }));
    await screen.findByText('/chosen/team.pem');
    fireEvent.change(screen.getByLabelText(i18n.t('connectionDialog.label.passphrase')), { target: { value: 'test-phrase' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check fingerprint' }));
    expect((await screen.findByLabelText<HTMLInputElement>('Key name')).value).toBe('team.pem');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow backup and sync' }));
    fireEvent.click(screen.getByRole('checkbox', { name: i18n.t('openSsh.unlock.remember') }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('managed_key_import', {
      path: '/chosen/team.pem', expectedId: key.id, passphrase: 'test-phrase', name: 'team.pem', portable: true, remember: true,
    }));
    expect(JSON.stringify(localStorage)).not.toContain('test-phrase');
  });

  it('reuses a matching entry with its existing name and migration policy', async () => {
    const imported = vi.fn();
    vi.mocked(invoke).mockImplementation(async command => command === 'managed_key_list' ? [key] : key);
    render(<ManagedKeyImport onImported={imported} />);
    fireEvent.click(screen.getByRole('button', { name: 'Import key' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Paste private key' }), { target: { value: 'same key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check fingerprint' }));
    await waitFor(() => expect(imported).toHaveBeenCalledWith(key));
    expect(invoke).not.toHaveBeenCalledWith('managed_key_import', expect.anything());
  });
  it('requires the matching fingerprint before repairing a reference', async () => {
    render(<ManagedKeyImport expectedId="SHA256:other" />);
    fireEvent.click(screen.getByRole('button', { name: 'Import matching key' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Paste private key' }), { target: { value: 'other fixture' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check fingerprint' }));
    expect((await screen.findByRole('alert')).textContent).toContain('does not match');
    expect(invoke).not.toHaveBeenCalledWith('managed_key_import', expect.anything());
  });

  it('blocks deletion and identifies references to targets, tunnels and template jumps', async () => {
    vi.mocked(invoke).mockResolvedValue([key]);
    localStorage.setItem('r-shell-connections', JSON.stringify([{ name: 'Target', managedKeyId: key.id }, { name: 'Route', tunnelManagedKeyId: key.id }]));
    localStorage.setItem('r-shell-connection-profiles', JSON.stringify([{ name: 'Shared', jumpHosts: [{ managedKeyId: key.id }] }]));
    render(<ManagedKeyManager />);
    fireEvent.click(await screen.findByRole('button', { name: 'Manage Cloud' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete' }).disabled).toBe(true);
    expect(screen.getByText(/Used by:/).textContent).toContain('Shared (profile) (jump host 1)');
  });
});
