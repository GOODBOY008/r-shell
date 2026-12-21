/**
 * Regression tests: editing a saved SSH connection and toggling advanced
 * options (compression, keepalive) must survive a save → re-open round-trip.
 *
 * Uses the real ConnectionStorageManager + localStorage, so it exercises the
 * same storage path as the desktop app.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { ConnectionDialog, type ConnectionConfig } from '../components/connection-dialog';
import { ConnectionStorageManager, type ConnectionData } from '../lib/connection-storage';
import { toConnectionConfig } from '../lib/connection-config';
import { notify } from '../lib/notifications';
import { APP_SETTINGS_STORAGE_KEY } from '../lib/keyboard-shortcuts';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => vi.fn()),
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
}));

vi.mock('../lib/connection-profiles', () => ({
  ConnectionProfileManager: {
    getProfiles: vi.fn(() => []),
  },
}));

/** Mirror of App.tsx's toConnectionConfig: stored ConnectionData → dialog config. */
function toConfig(data: ConnectionData): ConnectionConfig {
  return {
    id: data.id,
    name: data.name,
    protocol: data.protocol as ConnectionConfig['protocol'],
    host: data.host,
    port: data.port,
    username: data.username,
    authMethod: data.authMethod || 'password',
    password: data.password,
    privateKeyPath: data.privateKeyPath,
    passphrase: data.passphrase,
    proxyType: data.proxyType,
    proxyHost: data.proxyHost,
    proxyPort: data.proxyPort,
    proxyUsername: data.proxyUsername,
    proxyPassword: data.proxyPassword,
    compression: data.compression,
    keepAlive: data.keepAlive,
    keepAliveInterval: data.keepAliveInterval,
    serverAliveCountMax: data.serverAliveCountMax,
  };
}

beforeAll(() => {
  // Radix Select scrolls the focused option into view when it opens.
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  localStorage.clear();
});

async function switchToAdvancedTab() {
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Advanced' }), { button: 0 });
}

it('saves rules before first login and hides saved-rule actions for a one-off session', async ({ onTestFinished }) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  onTestFinished(() => vi.unstubAllGlobals());
  vi.mocked(invoke).mockImplementation(async command => command === 'ssh_connect' ? { success: true } : []);
  const connected = vi.fn();
  render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={connected} />);
  fireEvent.change(screen.getByLabelText('Connection Name'), { target: { value: 'New gateway' } });
  fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'example.com' } });
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'ops' } });
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Port Forwarding' }), { button: 0 });
  fireEvent.click(screen.getByRole('switch', { name: 'Save as persistent connection' }));
  expect(screen.queryByRole('button', { name: 'New rule' })).toBeNull();
  fireEvent.click(screen.getByRole('switch', { name: 'Save as persistent connection' }));
  fireEvent.click(screen.getByRole('button', { name: 'New rule' }));
  fireEvent.click(screen.getByRole('button', { name: 'Dynamic -D' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(connected).toHaveBeenCalledOnce());
  const saved = ConnectionStorageManager.getConnection(connected.mock.calls[0][0].id);
  expect(saved?.forwardRules).toEqual([expect.objectContaining({ kind: 'dynamic', bindPort: 1080, startOnConnect: false })]);
});

it('edits SSH rules offline and commits them only when saving the connection', async ({ onTestFinished }) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  onTestFinished(() => vi.unstubAllGlobals());
  vi.mocked(invoke).mockResolvedValue([]);
  const saved = ConnectionStorageManager.saveConnectionWithId('gateway', {
    name: 'Gateway', host: 'example.com', port: 22, protocol: 'SSH', username: 'operator', authMethod: 'password',
  });
  const onSave = vi.fn();
  const dialog = render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave} editingConnection={toConnectionConfig(saved)} />);
  const openRules = () => fireEvent.mouseDown(screen.getByRole('tab', { name: 'Port Forwarding' }), { button: 0 });
  openRules();
  fireEvent.click(screen.getByRole('button', { name: 'New rule' }));
  fireEvent.change(screen.getByLabelText('Rule name (optional)'), { target: { value: 'Dev DB' } });
  fireEvent.change(screen.getByLabelText('Listen port'), { target: { value: '15432' } });
  fireEvent.change(screen.getByLabelText('Target port'), { target: { value: '5432' } });
  const auto = screen.getByRole('checkbox', { name: 'Start on connect' });
  expect(auto.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(auto);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Dev DB')).toBeTruthy();
  expect(ConnectionStorageManager.getConnection(saved.id)?.forwardRules).toBeUndefined();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  const updated = ConnectionStorageManager.getConnection(saved.id)!;
  expect(updated.forwardRules).toEqual([{
    ruleId: expect.any(String), kind: 'local', bindAddress: '127.0.0.1', bindPort: 15432,
    targetHost: '127.0.0.1', targetPort: 5432, startOnConnect: true, name: 'Dev DB',
  }]);
  dialog.unmount();
  render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} editingConnection={toConnectionConfig(updated)} />);
  openRules();
  expect(screen.getByText('Dev DB')).toBeTruthy();
  expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'start_forward')).toBe(false);
});

it.for(['deleted', 'repointed'])('keeps copied rules in the editor if the destination was %s', async (change, { onTestFinished }) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const error = vi.spyOn(notify, 'error').mockImplementation(() => {});
  onTestFinished(() => { vi.unstubAllGlobals(); error.mockRestore(); });
  vi.mocked(invoke).mockResolvedValue([]);
  const ssh = { host: 'example.com', port: 22, protocol: 'SSH', username: 'dev' };
  ConnectionStorageManager.saveConnectionWithId('source', {
    ...ssh, name: 'Source', forwardRules: [
      { ruleId: 'proxy', kind: 'dynamic', name: 'Browser', bindAddress: '127.0.0.1', bindPort: 1080, startOnConnect: true },
    ],
  });
  const saved = ConnectionStorageManager.saveConnectionWithId('destination', { ...ssh, name: 'Destination' });
  const onSave = vi.fn();
  render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave} editingConnection={toConnectionConfig(saved)} />);
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Port Forwarding' }), { button: 0 });
  fireEvent.click(screen.getByRole('button', { name: 'Copy from…' }));
  fireEvent.change(screen.getByLabelText('Source connection'), { target: { value: 'source' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Browser' }));
  fireEvent.click(screen.getByRole('button', { name: 'Copy rules' }));
  expect(await screen.findByText('Browser')).toBeTruthy();
  if (change === 'deleted') ConnectionStorageManager.deleteConnection(saved.id);
  else ConnectionStorageManager.updateConnection(saved.id, { host: 'elsewhere.example' });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(error).toHaveBeenCalledWith('Could not save forwarding rules.'));
  expect(onSave).not.toHaveBeenCalled();
  expect(screen.getByText('Browser')).toBeTruthy();
  expect(ConnectionStorageManager.getConnection(saved.id)?.host).toBe(change === 'deleted' ? undefined : 'elsewhere.example');
});

it('does not restore an old automatic rule on a credential-only save', async () => {
  const saved = ConnectionStorageManager.saveConnectionWithId('old-route', {
    name: 'Gateway', host: 'example.com', port: 22, protocol: 'SSH', username: 'dev',
    forwardRules: [{ ruleId: 'old', kind: 'dynamic', name: 'Browser', bindAddress: '127.0.0.1', bindPort: 1080, startOnConnect: true }],
  });
  const onSave = vi.fn();
  render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave} editingConnection={toConnectionConfig(saved)} />);
  ConnectionStorageManager.updateConnection(saved.id, { forwardRules: [] });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(ConnectionStorageManager.getConnection(saved.id)?.forwardRules).toEqual([]);
});

it('drops shared credentials and automatic SSH forwarding rules when switching to Telnet', async () => {
  const saved = ConnectionStorageManager.saveConnectionWithId('linked', {
    name: 'Console', host: 'example.com', port: 22, protocol: 'SSH', username: 'operator',
    authMethod: 'password', credentialId: 'operator', sudoCredentialId: 'sudo', terminalOnly: true,
    forwardRules: [{ ruleId: 'old', kind: 'dynamic', name: 'Browser', bindAddress: '127.0.0.1', bindPort: 1080, startOnConnect: true }],
  });
  vi.mocked(invoke).mockClear();
  const onSave = vi.fn();
  render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave} editingConnection={toConnectionConfig(saved)} />);
  fireEvent.keyDown(screen.getByLabelText('Protocol'), { key: 't' });
  expect(await screen.findByText(/Saving removes stored credentials/)).toBeTruthy();
  expect(screen.getAllByRole('tab')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
  for (const row of [ConnectionStorageManager.getConnection(saved.id), onSave.mock.calls[0][0]]) {
    expect(row).toMatchObject({ protocol: 'Telnet', port: 23, username: '' });
    for (const field of ['credentialId', 'sudoCredentialId', 'terminalOnly', 'forwardRules']) {
      expect(row).not.toHaveProperty(field);
    }
  }
  expect(invoke).not.toHaveBeenCalled();
});

it.each([['Telnet', 23], ['Raw', 0], ['Serial', 0]] as const)(
  'edits a saved %s profile without reusing obsolete credentials', async (protocol, port) => {
    const saved = ConnectionStorageManager.saveConnectionWithId('legacy', {
      name: 'Legacy', host: protocol === 'Serial' ? 'COM3' : 'example.com', port, protocol,
      username: 'operator', authMethod: 'password', password: 'v1:nonce:password',
      askForPassword: protocol === 'Raw' ? true : undefined,
      jumpHosts: [{ host: 'proxy', port: 22, username: 'ops', authMethod: 'password', password: 'v1:nonce:jump' }],
    });
    vi.mocked(invoke).mockClear();
    const onSave = vi.fn();
    render(<ConnectionDialog open pendingLogin onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave} editingConnection={toConnectionConfig(saved)} />);

    const save = screen.getByRole('button', { name: 'Save' });
    expect(screen.getByRole('combobox', { name: 'Protocol' }).textContent).toBe(protocol);
    expect(screen.getByText(/Saving removes stored credentials/)).toBeTruthy();
    if (protocol === 'Serial') {
      expect(screen.getByLabelText('Serial device')).toHaveProperty('value', 'COM3');
      fireEvent.change(screen.getByLabelText('Baud rate'), { target: { value: '57600' } });
    } else if (protocol === 'Raw') {
      expect(save).toHaveProperty('disabled', true);
      fireEvent.change(screen.getByLabelText('Port'), { target: { value: '1234' } });
    }
    fireEvent.click(save);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const stored = ConnectionStorageManager.getConnection(saved.id)!;
    expect(stored).toMatchObject({ protocol, port: protocol === 'Raw' ? 1234 : port, username: '' });
    expect(stored.password).toBeUndefined();
    expect(stored.askForPassword).toBeUndefined();
    expect(stored.jumpHosts).toBeUndefined();
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('password');
    expect(invoke).not.toHaveBeenCalled();
    if (protocol === 'Serial') {
      expect(toConnectionConfig(stored)).toMatchObject({ host: 'COM3', serialDevice: 'COM3', baudRate: 57600 });
    }
  },
);

it('saves the default RDP scaling and shows it when the connection is reopened', async () => {
  const saved = ConnectionStorageManager.saveConnectionWithId('rdp-scaling', {
    name: 'Remote Desktop', host: 'example.com', port: 3389, protocol: 'RDP',
    username: 'operator', authMethod: 'password', rdpResolution: 'retina',
  });
  const onSave = vi.fn();
  const dialog = render(
    <ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave} editingConnection={toConnectionConfig(saved)} />,
  );
  const scaling = screen.getByRole('combobox', { name: 'Default Scaling' });
  expect(scaling.textContent).toBe('Remember Last Used');
  fireEvent.keyDown(scaling, { key: 'ArrowDown' });
  expect(await screen.findByRole('option', { name: 'Fit to Window' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('option', { name: '1:1' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  const updated = ConnectionStorageManager.getConnection(saved.id)!;
  expect(updated).toMatchObject({ rdpResolution: 'retina', rdpScalingMode: 'native' });

  dialog.unmount();
  render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} editingConnection={toConnectionConfig(updated)} />);
  expect(screen.getByRole('combobox', { name: 'Default Scaling' }).textContent).toBe('1:1');
});

it('connects and saves a new RDP connection with the selected audio and clipboard settings', async () => {
  const onConnect = vi.fn();
  render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={onConnect} />);
  expect(screen.queryByRole('switch', { name: 'Share Clipboard' })).toBeNull();
  expect(screen.queryByRole('switch', { name: 'Play remote audio on this device' })).toBeNull();
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Protocol' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: 'RDP' }));
  fireEvent.change(screen.getByLabelText('Connection Name'), { target: { value: 'Remote Desktop' } });
  fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'example.com' } });
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'operator' } });
  const audio = screen.getByRole('switch', { name: 'Play remote audio on this device' });
  expect(audio.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(audio);
  fireEvent.click(screen.getByRole('switch', { name: 'Share Clipboard' }));
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  const expected = { protocol: 'RDP', rdpAudio: true, rdpClipboard: true };
  await waitFor(() => expect(onConnect).toHaveBeenCalledWith(expect.objectContaining(expected)));
  expect(ConnectionStorageManager.getConnection(onConnect.mock.calls[0][0].id)).toMatchObject(expected);
});

it.each([
  ['rdpClipboard', 'Share Clipboard'],
  ['rdpAudio', 'Play remote audio on this device'],
] as const)('keeps %s off until enabled and persists both choices', async (field, name) => {
  const saved = ConnectionStorageManager.saveConnectionWithId('rdp-options', {
    name: 'Remote Desktop', host: 'example.com', port: 3389, protocol: 'RDP',
    username: 'operator', authMethod: 'password',
  });
  for (const enabled of [true, false]) {
    const onSave = vi.fn();
    const editing = toConnectionConfig(ConnectionStorageManager.getConnection(saved.id)!);
    const dialog = render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave} editingConnection={editing} />);
    const toggle = screen.getByRole('switch', { name });
    expect(toggle.getAttribute('aria-checked')).toBe(String(!enabled));
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ [field]: enabled })));
    expect(ConnectionStorageManager.getConnection(saved.id)?.[field]).toBe(enabled);
    dialog.unmount();
  }
});

it('requires fresh clipboard consent if the RDP server changes', () => {
  const saved = ConnectionStorageManager.saveConnectionWithId('rdp-clipboard', {
    name: 'Remote Desktop', host: 'example.com', port: 3389, protocol: 'RDP',
    username: 'operator', authMethod: 'password', rdpClipboard: true,
  });
  render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} editingConnection={toConnectionConfig(saved)} />);
  const toggle = screen.getByRole('switch', { name: 'Share Clipboard' });
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'other.example.com' } });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(toggle);
  fireEvent.change(screen.getByLabelText('Port'), { target: { value: '3390' } });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
});

it('ends a synchronized key requirement only when the edit removes the key (#344)', async () => {
  const required = { target: true, tunnel: false, hops: [] };
  const stored = () => ConnectionStorageManager.getConnection('synced-key')!;
  const edit = async (keyPath?: string) => {
    const onSave = vi.fn();
    const dialog = render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave} editingConnection={toConnectionConfig(stored())} />);
    if (keyPath !== undefined) {
      fireEvent.mouseDown(screen.getByRole('tab', { name: 'Auth' }), { button: 0 });
      fireEvent.change(await screen.findByLabelText('Private Key File'), { target: { value: keyPath } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    dialog.unmount();
    // The save can reconnect an open tab, which must see the same decision.
    expect(onSave.mock.calls[0][0].syncKeyRequirements).toEqual(stored().syncKeyRequirements);
  };
  ConnectionStorageManager.saveConnectionWithId('synced-key', {
    name: 'Synced', host: 'example.com', port: 22, protocol: 'SSH', username: 'ops',
    authMethod: 'publickey', privateKeyPath: '', syncKeyRequirements: required,
  });
  await edit(); // Still waiting for its key on this device.
  expect(stored().syncKeyRequirements).toEqual(required);
  await edit('/local/key');
  expect(stored()).toMatchObject({ privateKeyPath: '/local/key', syncKeyRequirements: required });
  await edit('');
  expect(stored()).toMatchObject({ privateKeyPath: '',
    syncKeyRequirements: { target: false, tunnel: false, hops: [], ended: { target: true, tunnel: false, hops: [] } } });
});

describe('edit advanced options round-trip (real storage)', () => {
  it.each([false, true])('removes a target secret while retaining jump credentials (saving enabled: %s)', async (savePassword) => {
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ allowPasswordSaving: savePassword }));
    const jumpHosts = [{ host: 'jump', port: 22, username: 'ops', authMethod: 'password' as const, password: 'v1:nonce:jump' }];
    const saved = ConnectionStorageManager.saveConnectionWithId('remove-target', {
      name: 'Imported', host: 'target', port: 22, username: 'app', protocol: 'SSH',
      authMethod: 'password', password: 'v1:nonce:target', jumpHosts,
    });
    const onSave = vi.fn();
    render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave} editingConnection={toConnectionConfig(saved)} />);
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Auth' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Password' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(ConnectionStorageManager.getConnection('remove-target')).toMatchObject({ password: '', jumpHosts });
  });

  it.each([false, true])('keeps a removed tunnel secret removed when converting to a jump chain (saving enabled: %s)', async (allowPasswordSaving) => {
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ allowPasswordSaving }));
    const saved = ConnectionStorageManager.saveConnectionWithId('convert-tunnel', {
      name: 'Legacy', host: 'target', port: 22, username: 'app', protocol: 'SSH', authMethod: 'auto',
      tunnelEnabled: true, tunnelHost: 'jump', tunnelPort: 22, tunnelUsername: 'ops',
      tunnelAuthMethod: 'password', tunnelPassword: 'v1:nonce:jump', tunnelLoginPolicy: 'manual',
    });
    const onSave = vi.fn();
    render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave} editingConnection={toConnectionConfig(saved)} />);
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Tunnel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Tunnel Password' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit as a jump host chain' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(ConnectionStorageManager.getConnection('convert-tunnel')).toMatchObject({
      tunnelPassword: '', jumpHosts: [{ host: 'jump', username: 'ops', password: '', loginPolicy: 'manual' }],
    });
  });

  it.each([false, true])('retains imported identities, source and sealed credentials after a connect attempt: %s', async (decrypted) => {
    const endpoint = { host: 'prod', port: 22, username: 'deploy', authMethod: 'auto' as const, identityFiles: ['/first', '/second'], identityAgent: 'none', identitiesOnly: true, connectTimeout: 45, password: 'v1:nonce:target', jumpHosts: [{ host: 'jump', port: 2222, username: 'ops', authMethod: 'password' as const, password: 'v1:nonce:ciphertext' }] };
    const saved = ConnectionStorageManager.saveConnectionWithId('imported', { ...endpoint, name: 'Custom label', notes: 'Keep notes', protocol: 'SSH', sshConfigSource: { path: '/ssh/config', alias: 'prod', snapshot: { ...endpoint, jumpHosts: [] } } });
    const onSave = vi.fn();
    const editing = toConnectionConfig(saved);
    if (decrypted) {
      editing.password = 'transient-target';
      editing.jumpHosts = editing.jumpHosts!.map(h => ({ ...h, password: 'transient-hop' }));
    }
    render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave} editingConnection={editing} />);
    expect(screen.queryByDisplayValue('v1:nonce:ciphertext')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(ConnectionStorageManager.getConnection('imported')).toMatchObject({ ...endpoint, name: 'Custom label', notes: 'Keep notes', sshConfigSource: saved.sshConfigSource });
  });
  it('saves tmux restore locally, only on request, and disables it for menu gateways', async () => {
    const saved = ConnectionStorageManager.saveConnectionWithId('ssh-1', {
      name: 'Build server', host: 'build.test', port: 22, protocol: 'SSH', username: 'ops', authMethod: 'password',
    });
    const open = () => render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()}
      editingConnection={toConnectionConfig(ConnectionStorageManager.getConnection(saved.id)!)} />);
    const toggle = () => screen.getByRole('switch', { name: 'Automatically restore tmux' });
    const dialog = open();
    await switchToAdvancedTab();
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle());
    expect(ConnectionStorageManager.getTmuxSession(saved.id)).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(ConnectionStorageManager.getTmuxSession(saved.id)).toMatch(/^[a-f0-9]{32}$/));
    dialog.unmount();

    open();
    await switchToAdvancedTab();
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('switch', { name: 'Terminal only' }));
    expect(toggle().hasAttribute('disabled')).toBe(true);
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(ConnectionStorageManager.getTmuxSession(saved.id)).toBeUndefined());
  });

  it('does not launch a pending SSH login if the tmux opt-out could not be saved', async ({ onTestFinished }) => {
    const saved = ConnectionStorageManager.saveConnectionWithId('pending', {
      name: 'Server', host: 'build.test', port: 22, protocol: 'SSH', username: 'ops', authMethod: 'password',
    });
    ConnectionStorageManager.setTmuxRestore(saved.id, true);
    const error = vi.spyOn(notify, 'error').mockImplementation(() => {});
    const save = vi.spyOn(ConnectionStorageManager, 'setTmuxRestore').mockImplementation(() => { throw new Error('quota'); });
    onTestFinished(() => { save.mockRestore(); error.mockRestore(); });
    const onSave = vi.fn();
    render(<ConnectionDialog open pendingLogin onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave}
      editingConnection={toConnectionConfig(saved)} />);
    await switchToAdvancedTab();
    fireEvent.click(screen.getByRole('switch', { name: 'Automatically restore tmux' }));
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(error).toHaveBeenCalledWith('Could not save settings'));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('binds an unsaved tmux opt-in to the selected route, even during a pending login', async () => {
    const saved = ConnectionStorageManager.saveConnectionWithId('ssh-pending', {
      name: 'Server', host: 'first.test', port: 22, protocol: 'SSH', username: 'ops', authMethod: 'password',
    });
    const onSave = vi.fn();
    render(<ConnectionDialog open pendingLogin onOpenChange={vi.fn()} onConnect={vi.fn()} onSave={onSave}
      editingConnection={toConnectionConfig(saved)} />);
    await switchToAdvancedTab();
    fireEvent.click(screen.getByRole('switch', { name: 'Automatically restore tmux' }));
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Connection' }), { button: 0 });
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'second.test' } });
    await switchToAdvancedTab();
    expect(screen.getByRole('switch', { name: 'Automatically restore tmux' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(ConnectionStorageManager.getConnection(saved.id)?.host).toBe('second.test');
    expect(ConnectionStorageManager.getTmuxSession(saved.id)).toBeUndefined();
  });

  it('enables tmux for a new saved SSH connection but never a one-off login', async () => {
    vi.mocked(invoke).mockImplementation(async command => command === 'ssh_connect' ? { success: true } : []);
    const connected = vi.fn();
    render(<ConnectionDialog open onOpenChange={vi.fn()} onConnect={connected} />);
    fireEvent.change(screen.getByLabelText('Connection Name'), { target: { value: 'Build' } });
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'build.test' } });
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'ops' } });
    await switchToAdvancedTab();
    const persist = screen.getByRole('switch', { name: 'Save as persistent connection' });
    const toggle = screen.getByRole('switch', { name: 'Automatically restore tmux' });
    fireEvent.click(persist);
    expect(toggle.hasAttribute('disabled')).toBe(true);
    fireEvent.click(persist);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(connected).toHaveBeenCalledOnce());
    expect(ConnectionStorageManager.getTmuxSession(connected.mock.calls[0][0].id)).toBeDefined();
  });

  it('persists and reopens terminal-only mode through the saved connection editor', async () => {
    const saved = ConnectionStorageManager.saveConnectionWithId('menu', {
      name: 'Gateway', host: 'menu.example', port: 22, protocol: 'SSH', username: 'ops', authMethod: 'password',
    });
    const renderEditor = (record: ConnectionData) => render(
      <ConnectionDialog open onOpenChange={vi.fn()} onConnect={vi.fn()} editingConnection={toConnectionConfig(record)} />,
    );
    const toggle = () => screen.getByRole('switch', { name: 'Terminal only' });
    const view = renderEditor(saved);
    await switchToAdvancedTab();
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(ConnectionStorageManager.getConnection(saved.id)?.terminalOnly).toBe(true));
    view.unmount();

    renderEditor(ConnectionStorageManager.getConnection(saved.id)!);
    await switchToAdvancedTab();
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(ConnectionStorageManager.getConnection(saved.id)!.terminalOnly ?? false).toBe(false));
  });

  it('compression OFF survives save → re-open as OFF', async () => {
    ConnectionStorageManager.saveConnectionWithId('c1', {
      name: 'My Server',
      host: 'example.com',
      port: 22,
      username: 'root',
      protocol: 'SSH',
      authMethod: 'password',
      compression: true,
      keepAlive: true,
      keepAliveInterval: 60,
      serverAliveCountMax: 3,
    });

    const editing = toConfig(ConnectionStorageManager.getConnection('c1')!);

    // First edit session: turn compression OFF and save.
    const { unmount } = render(
      <ConnectionDialog
        open
        onOpenChange={vi.fn()}
        onConnect={vi.fn()}
        editingConnection={editing}
      />,
    );
    await switchToAdvancedTab();
    const compression = await screen.findByRole('switch', { name: 'Enable Compression' });
    expect(compression.getAttribute('data-state')).toBe('checked');
    fireEvent.click(compression);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // handleSave is async (seals secrets via IPC) — wait for the persist.
    await waitFor(() => {
      expect(ConnectionStorageManager.getConnection('c1')?.compression).toBe(false);
    });
    unmount();

    // The stored value must now be false.
    const stored = ConnectionStorageManager.getConnection('c1')!;
    expect(stored.compression).toBe(false);

    // Second edit session: re-open from storage and assert the switch is OFF.
    render(
      <ConnectionDialog
        open
        onOpenChange={vi.fn()}
        onConnect={vi.fn()}
        editingConnection={toConfig(stored)}
      />,
    );
    await switchToAdvancedTab();
    expect(screen.getByRole('switch', { name: 'Enable Compression' }).getAttribute('data-state')).toBe('unchecked');
  });

  it('keepalive interval edit survives save → re-open', async () => {
    ConnectionStorageManager.saveConnectionWithId('c1', {
      name: 'My Server',
      host: 'example.com',
      port: 22,
      username: 'root',
      protocol: 'SSH',
      authMethod: 'password',
      compression: true,
      keepAlive: true,
      keepAliveInterval: 60,
      serverAliveCountMax: 3,
    });

    const editing = toConfig(ConnectionStorageManager.getConnection('c1')!);

    const { unmount } = render(
      <ConnectionDialog
        open
        onOpenChange={vi.fn()}
        onConnect={vi.fn()}
        editingConnection={editing}
      />,
    );
    await switchToAdvancedTab();
    const intervalInput = screen.getByLabelText('Interval (seconds)');
    fireEvent.change(intervalInput, { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(ConnectionStorageManager.getConnection('c1')?.keepAliveInterval).toBe(30);
    });
    unmount();

    expect(ConnectionStorageManager.getConnection('c1')?.keepAliveInterval).toBe(30);
  });
});
