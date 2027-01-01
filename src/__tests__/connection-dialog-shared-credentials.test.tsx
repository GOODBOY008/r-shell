import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import { ConnectionDialog } from '../components/connection-dialog';
import { toConnectionConfig } from '../lib/connection-config';
import { ConnectionStorageManager as store, type ConnectionData } from '../lib/connection-storage';
import { CREDENTIALS_KEY } from '../lib/credential-links';
import { APP_SETTINGS_STORAGE_KEY } from '../lib/keyboard-shortcuts';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => vi.fn()) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));

beforeAll(() => { Element.prototype.scrollIntoView = vi.fn(); });
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  const updatedAt = new Date().toISOString();
  localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([
    { id: 'account', username: 'ops', domain: 'CORP', name: 'Production', password: 'v1:test:target', updatedAt },
    { id: 'network', username: 'gateway', name: 'Network', password: 'v1:test:proxy', updatedAt },
    { id: 'secret', name: 'Secret only', password: 'v1:test:sudo', updatedAt },
  ]));
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === 'credential_seal') return 'v1:test:sealed';
    if (cmd === 'credential_open') return 'opened-' + (args as { sealed: string }).sealed.split(':')[2];
    if (cmd === 'ssh_connect') return { success: true };
    return [];
  });
});

function tab(name: string) {
  fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0 });
}

function source(role: string) {
  return screen.getByLabelText(`Credential source · ${role}`, { selector: 'button[role="combobox"]' });
}

function openSource(role: string) {
  const trigger = source(role);
  expect(trigger.dataset.slot).toBe('select-trigger');
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  const list = screen.getByRole('listbox');
  expect(trigger.getAttribute('aria-controls')).toBe(list.id);
  return within(list);
}

function choose(role: string, name: string | RegExp) {
  fireEvent.click(openSource(role).getByRole('option', { name }));
}

function select(label: string, option: string) {
  fireEvent.keyDown(screen.getByRole('combobox', { name: label }), { key: 'ArrowDown' });
  fireEvent.click(screen.getByRole('option', { name: option }));
}

function type(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function edit(overrides: Partial<ConnectionData> = {}, pendingLogin = false) {
  const saved = store.saveConnectionWithId('existing', {
    name: 'Gateway', host: 'server.test', username: 'local', port: 22, protocol: 'SSH',
    authMethod: 'password', password: 'v1:test:old', ...overrides,
  });
  const onSave = vi.fn();
  render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave} pendingLogin={pendingLogin} editingConnection={toConnectionConfig(saved)} />);
  return onSave;
}

function create() {
  const onConnect = vi.fn();
  render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={onConnect} />);
  type('Connection Name', 'New server');
  type('Host', 'server.test');
  return onConnect;
}

it('shows the actual tmux opt-in for the resolved SSH account and lets a pending login turn it off', async () => {
  const saved = store.saveConnectionWithId('saved', {
    name: 'Server', host: 'server.test', port: 22, protocol: 'SSH', authMethod: 'password',
    username: 'stale-display-name', credentialId: 'account', loginPolicy: 'manual',
  });
  store.setTmuxRestore(saved.id, true);
  const onSave = vi.fn();
  render(<ConnectionDialog open pendingLogin onOpenChange={vi.fn()} onConnect={vi.fn()}
    onSave={onSave} editingConnection={toConnectionConfig(saved)} />);
  tab('Advanced');
  const toggle = screen.getByRole('switch', { name: 'Automatically restore tmux' });
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
  expect(store.getTmuxSession(saved.id)).toBeUndefined();
  expect(store.getConnection(saved.id)?.loginPolicy).toBe('manual');
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ loginPolicy: 'manual', credentialId: 'account' }));
  expect(invoke).not.toHaveBeenCalledWith('credential_open', expect.anything());
});

describe('connection dialog shared credentials', () => {
  it('does not start a login from a replaced draft when sealing finishes late', async () => {
    const saved = store.saveConnectionWithId('retry', {
      name: 'Server', host: 'server.test', port: 22, protocol: 'SSH',
      username: 'ops', authMethod: 'password', loginPolicy: 'manual',
    });
    const props = { open: true, pendingLogin: true, onOpenChange: vi.fn(), onConnect: vi.fn(), onSave: vi.fn() };
    const dialog = render(<ConnectionDialog {...props} editingConnection={toConnectionConfig(saved)} />);
    tab('Auth');
    type('Password', 'one-time');
    tab('Advanced');
    fireEvent.click(screen.getByRole('switch', { name: 'Automatically restore tmux' }));
    let finish!: (sealed: string) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
    click('Connect');
    expect(invoke).toHaveBeenCalledWith('credential_seal', { secret: 'one-time' });

    dialog.rerender(<ConnectionDialog {...props} editingConnection={toConnectionConfig(saved)} />);
    await act(async () => { finish('v1:test:too-late'); });
    expect(props.onOpenChange).not.toHaveBeenCalled();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(store.getConnection(saved.id)?.password).toBeFalsy();
    expect(store.getTmuxSession(saved.id)).toBeUndefined();
  });

  describe('shared target and proxy accounts', () => {
    let onConnect: ReturnType<typeof create>;

    beforeEach(async () => {
      onConnect = create();
      tab('Auth');
      choose('Password', /Production/);
      choose('sudo password (optional)', 'Secret only');
      expect(screen.queryByLabelText('Password')).toBeNull();
      tab('Proxy');
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Proxy Type' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: 'HTTP Proxy' }));
      type('Proxy Host', 'proxy.test');
      choose('Proxy Password', /Network/);
      expect((screen.getByLabelText('Proxy Username') as HTMLInputElement).readOnly).toBe(true);
    });

    it('keeps the linked accounts when connecting without a jump host', async () => {
      click('Connect');
      await waitFor(() => expect(onConnect).toHaveBeenCalledOnce());
      expect(onConnect.mock.calls[0][0]).toMatchObject({
        username: 'ops', credentialId: 'account', proxyUsername: 'gateway', proxyCredentialId: 'network',
      });
      expect(store.getConnections()[0]).toMatchObject({
        credentialId: 'account', sudoCredentialId: 'secret', proxyCredentialId: 'network',
      });
      expect(invoke).not.toHaveBeenCalledWith('credential_open', expect.anything());
      expect(invoke).not.toHaveBeenCalledWith('ssh_connect', expect.anything());
    });

    it('hands login, sudo, proxy and jump references to the tab without opening them', async () => {
      tab('Tunnel');
      fireEvent.click(screen.getByRole('switch', { name: 'Enable SSH Tunnel' }));
      type('Tunnel Host', 'jump.test');
      choose('Tunnel Password', /Network/);
      click('Edit as a jump host chain');
      expect(source('Jump host 1').textContent).toContain('Network');
      choose('Jump host 1', /Production/);
      click('Connect');
      await waitFor(() => expect(onConnect).toHaveBeenCalledOnce());
      expect(onConnect.mock.calls[0][0]).toMatchObject({
        username: 'ops', credentialId: 'account', proxyUsername: 'gateway', proxyCredentialId: 'network',
        jumpHosts: [expect.objectContaining({ username: 'ops', credentialId: 'account' })],
      });
      expect(invoke).not.toHaveBeenCalledWith('credential_open', expect.anything());
      expect(invoke).not.toHaveBeenCalledWith('ssh_connect', expect.anything());
      const [saved] = store.getConnections();
      expect(saved).toMatchObject({
        credentialId: 'account', sudoCredentialId: 'secret', proxyCredentialId: 'network',
        jumpHosts: [{ credentialId: 'account' }],
      });
      for (const k of ['password', 'proxyPassword', 'sudoPassword', 'tunnelCredentialId']) expect(saved).not.toHaveProperty(k);
      expect(saved.jumpHosts![0]).not.toHaveProperty('password');
      expect(localStorage.getItem('r-shell-connections')).not.toContain('opened-');
    });
  });

  it.each(['typed', 'shared'])('discards the %s password when switching to keyboard-interactive', async source => {
    const onConnect = create();
    type('Username', 'ops');
    tab('Auth');
    if (source === 'typed') type('Password', 'draft-password');
    else choose('Password', /Production/);
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Authentication Method' }), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: 'Keyboard Interactive' }));
    click('Connect');
    await waitFor(() => expect(onConnect).toHaveBeenCalledOnce());

    expect(onConnect.mock.calls[0][0].authMethod).toBe('keyboard-interactive');
    expect(onConnect.mock.calls[0][0].password).toBeFalsy();
    expect(invoke).not.toHaveBeenCalledWith('credential_seal', { secret: 'draft-password' });
    expect(invoke).not.toHaveBeenCalledWith('credential_open', { sealed: 'v1:test:target' });
    const [saved] = store.getConnections();
    expect(saved.authMethod).toBe('keyboard-interactive');
    expect(saved.credentialId).toBeUndefined();
    expect(saved.password).toBeFalsy();
  });

  it('removes the retained sealed password when editing a saved login to keyboard-interactive', async () => {
    const onSave = edit();
    tab('Auth');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Authentication Method' }), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: 'Keyboard Interactive' }));
    click('Save');
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    const saved = store.getConnection('existing')!;
    expect(saved.authMethod).toBe('keyboard-interactive');
    expect(saved.password).toBeFalsy();
    expect(invoke).not.toHaveBeenCalledWith('credential_open', { sealed: 'v1:test:old' });
  });

  it.each([true, false])('replaces saved RDP password and domain without opening a secret (saving allowed %s)', async allowed => {
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ allowPasswordSaving: allowed }));
    const onSave = edit({ protocol: 'RDP', domain: 'OLD' });
    tab('Auth');
    choose('Password', /Production/);
    tab('Connection');
    expect((screen.getByDisplayValue('CORP') as HTMLInputElement).readOnly).toBe(true);
    expect((screen.getByDisplayValue('ops') as HTMLInputElement).readOnly).toBe(true);
    click('Save');
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    const saved = store.getConnection('existing')!;
    expect(saved).toMatchObject({ domain: 'CORP', username: 'ops', credentialId: 'account' });
    expect(saved).not.toHaveProperty('password');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('limits standard VNC to password-only entries and resolves the desktop password without persisting it', async () => {
    const onConnect = create();
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Protocol' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'VNC' }));
    tab('Auth');
    const menu = openSource('Password');
    expect(menu.queryByRole('option', { name: /Production/ })).toBeNull();
    fireEvent.click(menu.getByRole('option', { name: 'Secret only' }));
    click('Connect');
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith(expect.objectContaining({ password: 'opened-sudo' })));
    const [saved] = store.getConnections();
    expect(saved.vncCredentialId).toBe('secret');
    expect(saved).not.toHaveProperty('password');
    expect(saved).not.toHaveProperty('vncPassword');
  });

  it('asks for a Mac password by default and never stores it or carries over the VNC password', async () => {
    const onConnect = create();
    select('Protocol', 'VNC');
    expect(screen.queryByLabelText('Username')).toBeNull();
    tab('Auth');
    type('Password', 'legacy-vnc');
    tab('Connection');
    select('Authentication', 'macOS Screen Sharing');
    type('Username', 'mac-user');
    click('Connect');
    expect(toast.error).toHaveBeenCalled();
    expect(onConnect).not.toHaveBeenCalled();
    expect(source('Password').textContent).toBe('Ask every time');
    expect(screen.getByLabelText('Password')).toHaveProperty('value', '');
    type('Password', ' use once ');
    click('Connect');
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith(expect.objectContaining({
      protocol: 'VNC', vncAuth: 'macos', username: 'mac-user', password: ' use once ', port: 5900,
    })));
    const [saved] = store.getConnections();
    expect(saved).toMatchObject({ vncAuth: 'macos', username: 'mac-user', askForPassword: true });
    expect(saved).not.toHaveProperty('password');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('hands a pending Mac login to its tab even if a shared account is selected at the prompt', async () => {
    const saved = store.saveConnectionWithId('mac', {
      name: 'Work Mac', host: 'mac.local', username: 'alex', port: 5900, protocol: 'VNC',
      vncAuth: 'macos', authMethod: 'password', askForPassword: true,
    });
    const close = vi.fn();
    const onSave = vi.fn();
    render(<ConnectionDialog open pendingLogin onOpenChange={close} onConnect={vi.fn()}
      onSave={onSave} editingConnection={toConnectionConfig(saved)} />);
    expect(screen.getByLabelText('Username')).toHaveProperty('value', 'alex');
    expect(screen.getByText('mac.local')).toBeTruthy();
    choose('Password', /Production/);
    click('Connect');
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      vncAuth: 'macos', username: 'ops', credentialId: 'account',
    })));
    expect(close).toHaveBeenCalledWith(false);
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(onSave.mock.invocationCallOrder[0]);
  });

  it('links only account credentials for Mac screen sharing and drops any earlier VNC reference', async () => {
    const onConnect = create();
    select('Protocol', 'VNC');
    tab('Auth');
    choose('Password', 'Secret only');
    tab('Connection');
    select('Authentication', 'macOS Screen Sharing');
    tab('Auth');
    const menu = openSource('Password');
    expect(menu.queryByRole('option', { name: 'Secret only' })).toBeNull();
    fireEvent.click(menu.getByRole('option', { name: /Production/ }));
    tab('Connection');
    expect(screen.getByDisplayValue('ops')).toHaveProperty('readOnly', true);
    click('Connect');
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith(expect.objectContaining({
      vncAuth: 'macos', username: 'ops', password: 'opened-target',
    })));
    const [saved] = store.getConnections();
    expect(saved.credentialId).toBe('account');
    for (const key of ['vncCredentialId', 'askForPassword', 'password', 'vncPassword']) expect(saved).not.toHaveProperty(key);
    expect(invoke).not.toHaveBeenCalledWith('credential_open', { sealed: 'v1:test:sudo' });
  });

  it('checks Mac credentials as UTF-8 bytes before saving an explicit manual password', async () => {
    const onSave = edit({ protocol: 'VNC', port: 5900 });
    select('Authentication', 'macOS Screen Sharing');
    expect(screen.getByLabelText('Username')).toHaveProperty('value', '');
    type('Username', '操作员');
    tab('Auth');
    choose('Password', 'Enter manually');
    expect(screen.queryByRole('button', { name: 'Change Password' })).toBeNull();
    type('Password', '密'.repeat(22));
    click('Save');
    expect(toast.error).toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    type('Password', '密'.repeat(21));
    click('Save');
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(store.getConnection('existing')).toMatchObject({
      username: '操作员', vncAuth: 'macos', password: 'v1:test:sealed',
    });
    expect(localStorage.getItem('r-shell-connections')).not.toContain('密');
  });

  it.each(['Standard VNC', 'SSH'])('discards a saved Mac password when changing to %s', async option => {
    const onSave = edit({ protocol: 'VNC', vncAuth: 'macos', port: 5900 });
    expect(screen.getByRole('combobox', { name: 'Authentication' }).textContent).toBe('macOS Screen Sharing');
    select(option === 'SSH' ? 'Protocol' : 'Authentication', option);
    if (option === 'SSH') type('Username', 'ssh-user');
    tab('Auth');
    expect(screen.getByLabelText('Password')).toHaveProperty('value', '');
    expect(screen.queryByRole('button', { name: 'Change Password' })).toBeNull();
    click('Save');
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    const saved = store.getConnection('existing')!;
    expect(saved.vncAuth).toBeUndefined();
    expect(saved.password).toBeFalsy();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('leaves a saved Mac password sealed during edits and removes it without an empty login', async () => {
    const onSave = edit({ protocol: 'VNC', vncAuth: 'macos', port: 5900 });
    tab('Auth');
    click('Remove Password');
    click('Save');
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    const saved = store.getConnection('existing')!;
    expect(saved.vncAuth).toBe('macos');
    expect(saved.password).toBeFalsy();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('passes a one-time password to a pending connection without persisting it or the old one', async () => {
    const onSave = edit();
    tab('Auth');
    choose('Password', 'Ask every time');
    type('Password', 'one-time');
    click('Save');
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ password: 'one-time', askForPassword: true })));
    expect(store.getConnection('existing')).toMatchObject({ askForPassword: true });
    expect(store.getConnection('existing')).not.toHaveProperty('password');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('lets the user detach a missing link and re-enter an independent password', async () => {
    const onSave = edit({ credentialId: 'missing' });
    tab('Auth');
    const trigger = source('Password');
    expect(trigger.getAttribute('aria-invalid')).toBe('true');
    expect(trigger.getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id);
    const menu = openSource('Password');
    expect(menu.getByRole('option', { name: 'Missing credential' }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(menu.getByRole('option', { name: 'Enter manually' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(trigger.hasAttribute('aria-describedby')).toBe(false);
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('');
    type('Password', 'replacement');
    click('Save');
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    const saved = store.getConnection('existing')!;
    expect(saved).not.toHaveProperty('credentialId');
    expect(saved.password).toBe('v1:test:sealed');
  });

  it('never overwrites a newer bulk assignment from the credential manager', async () => {
    const onSave = edit();
    store.updateConnection('existing', { credentialId: 'account' });
    click('Save');
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(onSave).not.toHaveBeenCalled();
    expect(store.getConnection('existing')!.credentialId).toBe('account');
  });

  it.each(['FTP', 'SFTP', 'RDP'])('passes the selected %s account to App without copying its password', async protocol => {
    const onConnect = create();
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Protocol' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: protocol }));
    tab('Auth');
    choose('Password', /Production/);
    click('Connect');
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith(expect.objectContaining({
      username: 'ops', password: 'opened-target', protocol,
      ...(protocol === 'RDP' ? { domain: 'CORP' } : {}),
    })));
    expect(store.getConnections()[0]).toMatchObject({ credentialId: 'account' });
    expect(store.getConnections()[0]).not.toHaveProperty('password');
  });

  it.each(['SSH', 'SFTP'])('offers interactive jump authentication only to prompt-capable sessions (%s)', async protocol => {
    const onSave = edit({
      protocol, jumpHosts: [{ host: 'gateway.example', port: 22, username: 'ops',
        authMethod: 'password', password: 'v1:test:jump' }],
    });
    tab('Tunnel');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Authentication' }), { key: 'ArrowDown' });
    const menu = within(screen.getByRole('listbox'));
    if (protocol === 'SFTP') {
      expect(menu.queryByRole('option', { name: 'Keyboard Interactive' })).toBeNull();
      return;
    }
    fireEvent.click(menu.getByRole('option', { name: 'Keyboard Interactive' }));
    expect(screen.queryByRole('combobox', { name: 'Credential source · Jump host 1' })).toBeNull();
    click('Save');
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    const [hop] = store.getConnection('existing')!.jumpHosts!;
    expect(hop.authMethod).toBe('keyboard-interactive');
    expect(hop.password).toBeUndefined();
  });

  it('clears the old sealed tunnel password when a legacy hop is linked after conversion', async () => {
    const onSave = edit({
      tunnelEnabled: true, tunnelHost: 'jump.test', tunnelPort: 22,
      tunnelUsername: 'ops', tunnelAuthMethod: 'password', tunnelPassword: 'v1:test:legacy',
    });
    tab('Tunnel');
    click('Edit as a jump host chain');
    choose('Jump host 1', /Production/);
    click('Save');
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    const saved = store.getConnection('existing')!;
    expect(saved.jumpHosts![0].credentialId).toBe('account');
    expect(saved.jumpHosts![0]).not.toHaveProperty('password');
    expect(saved.tunnelEnabled).toBe(false);
    expect(JSON.stringify(saved)).not.toContain('v1:test:legacy');
  });

  it('defers credential access until the tab owns the login', async () => {
    const onConnect = create();
    tab('Auth');
    choose('Password', /Production/);
    click('Connect');
    await waitFor(() => expect(onConnect).toHaveBeenCalledOnce());
    expect(invoke).not.toHaveBeenCalledWith('credential_open', expect.anything());
    expect(invoke).not.toHaveBeenCalledWith('ssh_connect', expect.anything());
    expect(store.getConnections()[0].credentialId).toBe('account');
  });

  it('requests a transient password before continuing a pending login', async () => {
    const onSave = edit({ askForPassword: true }, true);
    type('Password', 'use-once');
    click('Connect');
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ password: 'use-once' })));
    expect(localStorage.getItem('r-shell-connections')).not.toContain('use-once');
  });

  it('opens an ask-every-time connection on the auth tab with an empty field', () => {
    edit({ askForPassword: true });
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('');
    expect(source('Password').textContent).toBe('Ask every time');
    expect(screen.queryByRole('button', { name: 'Change Password' })).toBeNull();
  });

  it('creates a credential from typed values and selects it without saving another copy', async () => {
    const onConnect = create();
    type('Username', 'new-user');
    tab('Auth');
    type('Password', 'secret-to-share');
    const login = source('Password').parentElement!;
    fireEvent.click(within(login).getByRole('button', { name: /save as/i }));
    type('Credential name', 'New account');
    click('Save');
    await waitFor(() => expect(screen.queryByLabelText('Credential name')).toBeNull());
    expect(screen.queryByLabelText('Password')).toBeNull();
    click('Connect');
    await waitFor(() => expect(onConnect).toHaveBeenCalledOnce());
    const [saved] = store.getConnections();
    expect(saved.credentialId).toBeTruthy();
    expect(saved).not.toHaveProperty('password');
    expect(localStorage.getItem(CREDENTIALS_KEY)).not.toContain('secret-to-share');
  });
});
