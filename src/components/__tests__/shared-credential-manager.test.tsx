import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import i18n from '@/lib/i18n';
import { CREDENTIALS_KEY, getCredentials } from '@/lib/credential-links';
import { setFolderCredential } from '@/lib/folder-credentials';
import { SharedCredentialManager } from '../shared-credential-manager';
import { SecuritySection } from '../settings/security-section';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));

const ops = {
  id: 'ops', name: 'Operations', domain: 'CORP', username: 'admin',
  password: 'v1:old:sealed', updatedAt: '2026-11-24T14:20:00Z',
};
const rdp = {
  id: 'web1', name: 'Web 1', protocol: 'RDP', host: 'web1.test', port: 3389,
  domain: 'CORP', username: 'admin', authMethod: 'password', password: 'v1:local:secret',
};
const ssh = {
  id: 'deploy', name: 'Deploy', protocol: 'SSH', host: 'deploy.test', port: 22,
  username: 'admin', authMethod: 'password', password: 'v1:local:secret',
};
const open = () => render(<SharedCredentialManager open onOpenChange={vi.fn()} />);
const connections = () => JSON.parse(localStorage.getItem('r-shell-connections') ?? '[]') as Record<string, unknown>[];
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const enter = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });

function openSelect(name: string) {
  const trigger = screen.getByRole('combobox', { name });
  expect(trigger.dataset.slot).toBe('select-trigger');
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  return within(screen.getByRole('listbox'));
}

beforeEach(async () => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  localStorage.clear();
  await i18n.changeLanguage('en');
  vi.mocked(invoke).mockReset().mockImplementation(async cmd => {
    if (cmd === 'credential_seal') return 'v1:new:sealed';
    if (cmd === 'credential_open') return 'copied-value';
    return [];
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('shared credential manager', () => {
  it('creates an account from a typed draft and lets the parent select the new entry', async () => {
    const created = vi.fn(), close = vi.fn();
    render(<SharedCredentialManager open onOpenChange={close} initialDraft={{ username: 'alice', password: 'typed-value' }} onCreated={created} />);
    expect(screen.getByLabelText<HTMLInputElement>('Username').value).toBe('alice');
    enter('Credential name', 'Production');
    fireEvent.click(button('Save'));
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(created).toHaveBeenCalledWith(expect.objectContaining({ name: 'Production', username: 'alice', password: 'v1:new:sealed' }));
    expect(JSON.stringify(localStorage)).not.toContain('typed-value');
  });

  it('shows each usage including profile hops, prevents deletion and rotates only the shared secret', async () => {
    localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([ops]));
    localStorage.setItem('r-shell-connections', JSON.stringify([
      { ...ssh, password: undefined, credentialId: 'ops', sudoCredentialId: 'ops' },
    ]));
    localStorage.setItem('r-shell-connection-profiles', JSON.stringify([{
      ...ssh, name: 'Prod profile', jumpHosts: [{ host: 'jump.test', username: 'admin', port: 22, authMethod: 'password', credentialId: 'ops' }],
    }]));
    const before = connections();
    open();
    expect(screen.getByText(/Prod profile \(profile\)/)).toBeTruthy();
    expect(screen.getByText(/jump\.test:22 · Jump host 1/)).toBeTruthy();
    expect(screen.getByText(/sudo/)).toBeTruthy();
    expect(button('Delete').disabled).toBe(true);
    fireEvent.click(button('Edit'));
    expect(screen.getByText(/all linked uses/)).toBeTruthy();
    const replacement = screen.getByLabelText<HTMLInputElement>('New password');
    expect(replacement.type).toBe('password');
    fireEvent.click(button('Show password'));
    expect(replacement.type).toBe('text');
    expect(replacement.value).toBe('');
    expect(invoke).not.toHaveBeenCalledWith('credential_open', expect.anything());
    enter('New password', '  fresh-value  ');
    fireEvent.click(button('Hide password'));
    expect(replacement.type).toBe('password');
    fireEvent.click(button('Save'));
    await screen.findByRole('heading', { name: 'Operations' });
    expect(invoke).toHaveBeenCalledWith('credential_seal', { secret: '  fresh-value  ' });
    expect(getCredentials()[0]).toMatchObject({ id: 'ops', password: 'v1:new:sealed' });
    expect(connections()).toEqual(before);
    expect(JSON.stringify(localStorage)).not.toContain('fresh-value');
  });

  it('switches from a saved source back to manual entry without copying its secret', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([rdp]));
    open();
    fireEvent.click(button('New credential'));
    const sources = openSelect('Password source');
    expect(sources.getByText('Use a saved connection')).toBeTruthy();
    expect(sources.getByRole('option', { name: /web1\.test:3389/ })).toBeTruthy();
    fireEvent.click(sources.getByRole('option', { name: /Web 1/ }));
    expect(screen.getByDisplayValue('CORP')).toBeTruthy();
    fireEvent.click(openSelect('Password source').getByRole('option', { name: 'Enter a password' }));
    expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe('');
    expect(screen.getByLabelText<HTMLInputElement>('Username').value).toBe('');
    expect(screen.getByRole<HTMLButtonElement>('combobox', { name: 'Credential type' }).disabled).toBe(false);
    expect(invoke).not.toHaveBeenCalledWith('credential_open', expect.anything());
  });

  it('promotes an existing login, previews same-account matches and leaves other domains and sudo untouched', async () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([
      rdp, { ...rdp, id: 'web2', name: 'Web 2', host: 'web2.test' },
      { ...rdp, id: 'other', name: 'Other domain', domain: 'LAB' }, { ...ssh, sudoPassword: 'v1:sudo:secret' },
    ]));
    const before = connections();
    open();
    fireEvent.click(button('New credential'));
    const sources = openSelect('Password source');
    fireEvent.click(sources.getByRole('option', { name: /Web 1/ }));
    expect(screen.getByRole('combobox', { name: 'Password source' }).textContent).toContain('Web 1');
    expect(screen.getByRole<HTMLButtonElement>('combobox', { name: 'Credential type' }).disabled).toBe(true);
    expect(screen.queryByLabelText('Password')).toBeNull();
    enter('Credential name', 'Production');
    fireEvent.click(button('Save'));
    const matches = await screen.findByRole('button', { name: 'Select matching logins' });
    expect(screen.getByText(/Other domain/)).toBeTruthy();
    fireEvent.click(matches);
    fireEvent.click(button('Review selection (2)'));
    expect(connections()).toEqual(before);
    expect(screen.queryByText(/Other domain/)).toBeNull();
    expect(screen.queryByText('Deploy')).toBeNull();
    expect(screen.queryByText(/sudo/)).toBeNull();
    fireEvent.click(button('Confirm links (2)'));
    const id = getCredentials()[0].id;
    const after = connections();
    expect(after.map(c => c.credentialId)).toEqual([id, id, undefined, undefined]);
    expect(after[0].password).toBeUndefined();
    expect(after[2]).toEqual(before[2]);
    expect(after[3]).toEqual(before[3]);
    expect(JSON.stringify(localStorage)).not.toContain('copied-value');
  });

  it('requires explicit review before moving an existing binding, even across a filtered list', () => {
    localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([ops, { ...ops, id: 'qa', name: 'QA', domain: 'LAB' }]));
    localStorage.setItem('r-shell-connections', JSON.stringify([
      { ...rdp, credentialId: 'qa', password: undefined },
      { ...rdp, id: 'web2', name: 'Web 2', host: 'web2.test', credentialId: 'qa', password: undefined },
    ]));
    open();
    fireEvent.click(button('Link connections'));
    expect(button('Select matching logins').disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /Web 1/ }));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'web2.test' } });
    fireEvent.click(button('Review selection (1)'));
    expect(screen.getByText('Web 1')).toBeTruthy();
    expect(screen.queryByText('Web 2')).toBeNull();
    expect(screen.getByText('Account will change')).toBeTruthy();
    expect(connections()[0].credentialId).toBe('qa');
    fireEvent.click(button('Confirm links (1)'));
    expect(connections().map(c => c.credentialId)).toEqual(['ops', 'qa']);
  });

  it('distinguishes and searches forwarded endpoints on the same host by port', () => {
    localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([ops]));
    localStorage.setItem('r-shell-connections', JSON.stringify([
      { ...rdp, host: '::1', port: 13389 },
      { ...rdp, id: 'web2', host: '::1', port: 23389 },
    ]));
    open();
    fireEvent.click(button('Link connections'));
    enter('Search', '[::1]:23389');
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    fireEvent.click(screen.getByRole('checkbox', { name: /23389/ }));
    fireEvent.click(button('Review selection (1)'));
    expect(screen.getByText(/\[::1\]:23389/)).toBeTruthy();
  });

  it('offers password-only credentials only for VNC or explicit sudo and confirms unused credential deletion', async () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([rdp, ssh,
      { id: 'screen', name: 'Display', protocol: 'VNC', host: 'screen.test', port: 5900, username: '' }]));
    open();
    fireEvent.click(button('New credential'));
    fireEvent.click(openSelect('Credential type').getByRole('option', { name: 'Password only' }));
    expect(screen.queryByLabelText('Username')).toBeNull();
    enter('Credential name', 'Screen code');
    enter('Password', 'new-code');
    fireEvent.click(button('Save'));
    fireEvent.click(await screen.findByRole('button', { name: 'Link connections' }));
    expect(screen.queryByText('Web 1')).toBeNull();
    expect(screen.getByText(/VNC/)).toBeTruthy();
    expect(screen.getByText(/sudo/)).toBeTruthy();
    expect(screen.queryByText(/Login/)).toBeNull();
    fireEvent.click(button('Cancel'));
    fireEvent.click(button('Delete'));
    expect(getCredentials()).toHaveLength(1);
    fireEvent.click(button('Delete'));
    expect(getCredentials()).toHaveLength(0);
  });

  it('tracks folder defaults without treating folders as login candidates', () => {
    localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([ops]));
    localStorage.setItem('r-shell-connection-folders', JSON.stringify([
      { id: 'work', path: 'All Connections/Work', name: 'Work' },
    ]));
    setFolderCredential('work', ops.id);
    open();
    expect(screen.getByText('All Connections/Work')).toBeTruthy();
    expect(screen.getByText('Folder default for new connections')).toBeTruthy();
    expect(button('Delete').disabled).toBe(true);
    act(() => setFolderCredential('work'));
    expect(button('Delete').disabled).toBe(false);
    fireEvent.click(button('Link connections'));
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('respects the password-saving policy and refuses edits with an unreadable index', () => {
    localStorage.setItem('sshClientSettings', JSON.stringify({ allowPasswordSaving: false }));
    const { unmount } = open();
    expect(button('New credential').disabled).toBe(true);
    unmount();
    localStorage.setItem('r-shell-connection-profiles', 'broken');
    open();
    expect(screen.getByRole('alert').textContent).toContain('Cannot read credentials');
    expect(screen.queryByRole('button', { name: 'New credential' })).toBeNull();
  });

  it('opens the manager from a filtered Security section and returns to it on close', async () => {
    const outer = vi.fn();
    render(<Dialog open onOpenChange={outer}>
      <DialogContent>
        <DialogTitle>Settings</DialogTitle>
        <DialogDescription>Security</DialogDescription>
        <SecuritySection query="Shared credentials" allowPasswordSaving hostKeyVerification onChange={vi.fn()} />
      </DialogContent>
    </Dialog>);
    fireEvent.click(button('Manage credentials'));
    expect(screen.getByRole('dialog', { name: 'Shared credentials' })).toBeTruthy();
    fireEvent.click(button('New credential'));
    enter('Credential name', 'Unsaved draft');
    openSelect('Credential type');
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(screen.getByDisplayValue('Unsaved draft')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Credential type' }).textContent).toBe('Username and password');
    expect(outer).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Shared credentials' })).toBeNull());
    expect(outer).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
    expect(button('Manage credentials')).toBeTruthy();
  });
});
