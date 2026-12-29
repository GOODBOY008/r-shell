import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ConnectionDialog } from '../components/connection-dialog';
import { ConnectionStorageManager as storage } from '../lib/connection-storage';
import { webConnectionFields } from '../lib/web-connection';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const callbacks = {
  onOpenChange: vi.fn(), onSave: vi.fn(), onConnect: vi.fn(), onWebSaved: vi.fn(), onOpenWeb: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

function editWebsite() {
  const entry = storage.saveConnection({
    ...webConnectionFields('https://old.lan/'), name: 'Router', color: 'red',
    description: 'Management console', tags: ['router, backup'], favorite: true,
  });
  render(<ConnectionDialog open {...callbacks} editingWebConnection={entry} />);
  return entry;
}

function type(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function chooseProtocol(key: string) {
  fireEvent.keyDown(screen.getByLabelText('Protocol'), { key });
}

describe('Web connections in ConnectionDialog', () => {
  it('saves a direct browser destination without session fields before opening the saved address', async () => {
    const folder = storage.createFolder('Lab');
    render(<ConnectionDialog open {...callbacks} initialFolder={folder.path} />);
    type('Connection Name', ' PVE ');
    type('Username', 'root');
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Auth' }), { button: 0 });
    type('Password', 'ssh-password');
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Connection' }), { button: 0 });
    chooseProtocol('w');
    await screen.findByText('New Web Connection');
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
    type('Website URL', 'https://PVE1.LAN:8006/#pool');
    expect(screen.getByText('https://pve1.lan:8006')).toBeTruthy();
    type('Notes', 'Private cluster');
    type('Tags', 'infra, prod，infra');
    fireEvent.click(screen.getByRole('switch', { name: 'Add to favorites' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save and open' }));

    const [saved] = storage.getConnections();
    const url = 'https://pve1.lan:8006/#pool';
    expect(saved).toMatchObject({
      protocol: 'WEB', host: 'pve1.lan', port: 8006, username: '', favorite: true,
      web: { url, route: { kind: 'direct' } }, folder: folder.path, name: 'PVE',
      tags: ['infra', 'prod'], notes: 'Private cluster',
    });
    expect(saved).not.toHaveProperty('password');
    expect(saved).not.toHaveProperty('authMethod');
    expect(saved).not.toHaveProperty('lastConnected');
    expect(callbacks.onSave).not.toHaveBeenCalled();
    expect(callbacks.onConnect).not.toHaveBeenCalled();
    expect(callbacks.onWebSaved).toHaveBeenCalledWith(saved.id, url);
    expect(callbacks.onOpenChange).toHaveBeenCalledWith(false);
    expect(callbacks.onOpenWeb).toHaveBeenCalledWith(saved.id, url);
    expect(callbacks.onWebSaved.mock.invocationCallOrder[0]).toBeLessThan(callbacks.onOpenWeb.mock.invocationCallOrder[0]);
  });

  it('can return to the session draft without saving a website', async () => {
    render(<ConnectionDialog open {...callbacks} />);
    chooseProtocol('w');
    await screen.findByLabelText('Website URL');
    type('Website URL', 'https://www.example.org/');
    chooseProtocol('s');
    await screen.findByLabelText('Username');
    expect(screen.queryByLabelText('Website URL')).toBeNull();
    expect(storage.getConnections()).toHaveLength(0);
  });

  it('cannot convert a saved session into a website', () => {
    render(<ConnectionDialog open {...callbacks} editingConnection={{
      id: 'ssh', name: 'server', host: 'server', port: 22, username: 'user', protocol: 'SSH', authMethod: 'password',
    }} />);
    fireEvent.keyDown(screen.getByLabelText('Protocol'), { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: 'SSH' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Web' })).toBeNull();
    expect(screen.queryByLabelText('Website URL')).toBeNull();
  });

  it('keeps both actions disabled for blank names and invalid or credential-bearing URLs', () => {
    editWebsite();
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
    const saveOpen = screen.getByRole<HTMLButtonElement>('button', { name: 'Save and open' });
    type('Connection Name', '  ');
    expect(save.disabled && saveOpen.disabled).toBe(true);
    type('Connection Name', 'Router');
    for (const value of ['file:///secret', 'https://user:password@router.lan', 'https://router.lan/?token=secret']) {
      type('Website URL', value);
      expect(save.disabled && saveOpen.disabled).toBe(true);
      expect(screen.getByRole('alert').textContent).not.toContain(value);
    }
  });

  it('preserves existing metadata and does not trust an unchanged imported address on save and open', () => {
    const entry = editWebsite();
    expect(screen.queryByLabelText('Protocol')).toBeNull();
    type('Notes', 'Updated');
    fireEvent.click(screen.getByRole('button', { name: 'Save and open' }));
    expect(storage.getConnection(entry.id)).toMatchObject({ ...entry, notes: 'Updated' });
    expect(callbacks.onWebSaved).not.toHaveBeenCalled();
    expect(callbacks.onOpenWeb).toHaveBeenCalledWith(entry.id, entry.web?.url);
  });

  it('reports an edited canonical URL for trust without opening it on save', () => {
    const entry = editWebsite();
    type('Website URL', 'http://NEW.LAN:80');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(storage.getConnection(entry.id)).toMatchObject(webConnectionFields('http://new.lan/'));
    expect(callbacks.onWebSaved).toHaveBeenCalledWith(entry.id, 'http://new.lan/');
    expect(callbacks.onOpenWeb).not.toHaveBeenCalled();
  });

  it('rejects stale edits and never opens a replacement URL', () => {
    const entry = editWebsite();
    storage.updateConnection(entry.id, webConnectionFields('https://replacement.lan'));
    fireEvent.click(screen.getByRole('button', { name: 'Save and open' }));
    expect(storage.getConnection(entry.id)?.web?.url).toBe('https://replacement.lan/');
    expect(screen.getByRole('alert').textContent).toContain('changed');
    expect(callbacks.onWebSaved).not.toHaveBeenCalled();
    expect(callbacks.onOpenWeb).not.toHaveBeenCalled();
    expect(callbacks.onOpenChange).not.toHaveBeenCalled();
  });

  it('does not turn an unsupported route into a direct connection', () => {
    const row = storage.saveConnection({ ...webConnectionFields('https://gateway.lan'), name: 'Gateway' });
    const damaged = { ...row, web: { ...row.web, route: { kind: 'ssh' } } } as unknown as typeof row;
    render(<ConnectionDialog open {...callbacks} editingWebConnection={damaged} />);
    expect(screen.getByRole('alert').textContent).toContain('unsupported route');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save and open' })).toBeNull();
  });

  it('stays open on storage failure, without approving or opening the address', () => {
    editWebsite();
    type('Website URL', 'https://new.lan');
    const write = vi.spyOn(storage, 'updateConnection').mockImplementationOnce(() => { throw new Error('quota'); });
    fireEvent.click(screen.getByRole('button', { name: 'Save and open' }));
    write.mockRestore();
    expect(screen.getByRole('alert').textContent).toContain('Could not save');
    expect(callbacks.onWebSaved).not.toHaveBeenCalled();
    expect(callbacks.onOpenWeb).not.toHaveBeenCalled();
    expect(callbacks.onOpenChange).not.toHaveBeenCalled();
  });
});
