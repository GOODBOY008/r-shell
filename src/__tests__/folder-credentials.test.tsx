import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ConnectionDialog } from '@/components/connection-dialog';
import { ConnectionManager } from '@/components/connection-manager';
import { ConnectionStorageManager as store } from '@/lib/connection-storage';
import { toConnectionConfig } from '@/lib/connection-config';
import { getFolderCredential, setFolderCredential } from '@/lib/folder-credentials';
import { CREDENTIALS_KEY, deleteCredential, getCredentialUsages } from '@/lib/shared-credentials';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) =>
  cmd === 'credential_open' ? 'opened' : { success: true }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

const work = 'All Connections/Work';
const folder = () => store.getFolders().find(f => f.path === work)!;
beforeAll(() => { Element.prototype.scrollIntoView = vi.fn(); });
beforeEach(() => {
  localStorage.clear();
  store.initialize();
  const defaults = { updatedAt: new Date().toISOString(), password: 'v1:test:sealed' };
  localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([
    { ...defaults, id: 'account-id', name: 'Operations', username: 'ops', domain: 'CORP' },
    { ...defaults, id: 'vnc-id', name: 'Screens' },
  ]));
});

function openDialog(initialFolder?: string) {
  const onConnect = vi.fn();
  const dialog = render(<ConnectionDialog open initialFolder={initialFolder} onOpenChange={vi.fn()} onConnect={onConnect} />);
  return { ...dialog, onConnect };
}

async function protocol(name: string) {
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Protocol' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name }));
}

describe('local defaults for new connections in a folder', () => {
  it('sets and clears an explicit default in the folder menu', async () => {
    const { unmount } = render(<ConnectionManager onConnectionSelect={vi.fn()} selectedConnectionId={null} activeConnections={new Set()} />);
    const open = async () => {
      fireEvent.contextMenu(screen.getByText('Work'));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Default credential' }));
    };
    await open();
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Operations/ }));
    expect(getFolderCredential(folder().id)).toBe('account-id');
    expect(getCredentialUsages()).toContainEqual(expect.objectContaining({ role: 'folder', name: work, credentialId: 'account-id' }));
    expect(() => deleteCredential('account-id')).toThrow();
    await open();
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'None' }));
    expect(getFolderCredential(folder().id)).toBeUndefined();
    unmount();
    expect(() => deleteCredential('account-id')).not.toThrow();
  });

  it('preselects a visible account only for the target folder, persists a normal explicit link, never follows later moves', async () => {
    const id = folder().id;
    setFolderCredential(id, 'account-id');
    const { onConnect } = openDialog(work);
    expect(screen.getByText('Folder default · Operations')).toBeTruthy();
    expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe('ops');
    await protocol('RDP');
    expect(screen.getByDisplayValue('CORP')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Connection Name'), { target: { value: 'New machine' } });
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'host.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(onConnect).toHaveBeenCalledOnce());
    const [saved] = store.getConnections();
    expect(saved).toMatchObject({ credentialId: 'account-id', folder: work, username: 'ops' });
    expect(saved).not.toHaveProperty('password');
    setFolderCredential(id, 'vnc-id');
    store.moveConnection(saved.id, 'All Connections/Personal');
    expect(store.getConnection(saved.id)?.credentialId).toBe('account-id');
  });

  it('does not inherit defaults, apply them during edits, or select them when the account is missing', () => {
    const id = folder().id;
    setFolderCredential(id, 'account-id');
    const child = store.createFolder('Child', work);
    for (const path of [undefined, child.path]) {
      const view = openDialog(path);
      expect(screen.queryByText(/Folder default/)).toBeNull();
      view.unmount();
    }
    const saved = store.saveConnection({ name: 'Old', host: 'old.test', port: 22, protocol: 'SSH', username: 'local', folder: work });
    const edit = render(<ConnectionDialog open initialFolder={work} editingConnection={toConnectionConfig(saved)}
      onOpenChange={vi.fn()} onConnect={vi.fn()} />);
    expect(screen.queryByText(/Folder default/)).toBeNull();
    expect(screen.getByDisplayValue('local')).toBeTruthy();
    edit.unmount();
    setFolderCredential(id, 'missing');
    openDialog(work);
    expect(screen.queryByText(/Folder default/)).toBeNull();
  });

  it('uses password-only defaults only for VNC and respects a manual opt-out across protocol switches', async () => {
    setFolderCredential(folder().id, 'vnc-id');
    openDialog(work);
    expect(screen.queryByText(/Folder default/)).toBeNull();
    await protocol('VNC');
    expect(screen.getByText('Folder default · Screens')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear default for this connection' }));
    await protocol('SSH');
    await protocol('VNC');
    expect(screen.queryByText(/Folder default/)).toBeNull();
    expect(getFolderCredential(folder().id)).toBe('vnc-id');
  });

  it.each(['vnc-id', 'account-id'])('never preselects a folder credential for Mac Screen Sharing (%s)', async id => {
    setFolderCredential(folder().id, id);
    openDialog(work);
    await protocol('VNC');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Authentication' }), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: 'macOS Screen Sharing' }));
    expect(screen.queryByText(/Folder default/)).toBeNull();
    expect(screen.getByLabelText('Username')).toHaveProperty('value', '');
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Auth' }), { button: 0 });
    expect(screen.getByRole('combobox', { name: 'Credential source · Password' }).textContent).toBe('Ask every time');
  });

  it('preserves IDs across rename, prevents collisions, and never restores an assignment by matching a name', () => {
    const id = folder().id;
    const child = store.createFolder('Child', work);
    setFolderCredential(id, 'account-id');
    setFolderCredential(child.id, 'vnc-id');
    expect(store.moveFolderRecursive(work, 'All Connections', 'Personal')).toBe(false);
    expect(store.moveFolderRecursive(work, 'All Connections', 'New')).toBe(true);
    expect(store.getFolders().find(f => f.path === 'All Connections/New')?.id).toBe(id);
    expect(store.getFolders().find(f => f.path === 'All Connections/New/Child')?.id).toBe(child.id);
    expect(getFolderCredential(id)).toBe('account-id');
    expect(store.deleteFolder('All Connections/New', true)).toBe(true);
    expect(getFolderCredential(id)).toBeUndefined();
    expect(getFolderCredential(child.id)).toBeUndefined();
    const replacement = store.createFolder('Work', 'All Connections');
    expect(getFolderCredential(replacement.id)).toBeUndefined();
  });

  it('keeps device-local folder choices outside exports and ignores them after a replace import', () => {
    const previous = folder().id;
    setFolderCredential(previous, 'account-id');
    const exported = store.exportConnections();
    expect(exported).not.toContain('account-id');
    store.importConnections(exported);
    expect(folder().id).not.toBe(previous);
    expect(getCredentialUsages().some(u => u.role === 'folder')).toBe(false);
    openDialog(work);
    expect(screen.queryByText(/Folder default/)).toBeNull();
  });
});
