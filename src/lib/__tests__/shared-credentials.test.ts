import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { bindCredential, CREDENTIALS_KEY, deleteCredential, getCredentials, getCredentialUsages, parseCredentials, saveCredential, type CredentialRole } from '../shared-credentials';
import { openConnectionSecrets } from '../credential-crypto';
import { ConnectionStorageManager as store, connectionHasCredentials, type ConnectionData } from '../connection-storage';
import { ConnectionProfileManager as profiles } from '../connection-profiles';
import { buildDesktopConnectRequest } from '../desktop-connect';
import { buildSshConnectRequest } from '../ssh-connect-request';
import { toConnectionConfig } from '../connection-config';

vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
}));

const login = { name: 'ops', username: 'ops', password: ' original ' };
const ssh = { name: 'box', protocol: 'SSH', host: 'box.test', username: 'ops', port: 22, authMethod: 'password' as const };
const sealed = (password: string) => 'v1:mock:' + btoa('!' + password);
const open = async (id: string) => {
  const row = { ...store.getConnection(id)! };
  await openConnectionSecrets(row);
  return row;
};

beforeEach(() => {
  localStorage.clear();
  vi.mocked(invoke).mockReset().mockImplementation(async (command, args) => {
    const fields = args as Record<string, string>;
    if (command === 'credential_seal') return sealed(fields.secret);
    if (command === 'credential_open') return atob(fields.sealed.split(':')[2]).slice(1);
    throw new Error('unexpected command');
  });
});
afterEach(() => localStorage.clear());

describe('shared credential store', () => {
  it('rotates all aliases without changing any connection, retaining legacy empty passwords', async () => {
    store.saveConnectionWithId('a', { ...ssh, password: sealed(login.password) });
    store.saveConnectionWithId('b', { ...ssh, protocol: 'SFTP', password: sealed('other') });
    store.saveConnectionWithId('c', { ...ssh, password: '' });
    const targets = getCredentialUsages().filter(u => u.role === 'password' && u.id !== 'c');
    const created = await saveCredential({ name: 'fleet', username: login.username, source: targets[0] });
    expect(store.getConnection('a')!.password).toBe(sealed(login.password));
    bindCredential(created.id, targets);
    const snapshot = localStorage.getItem('r-shell-connections');
    expect(snapshot).not.toContain('v1:');
    expect(await open('a')).toMatchObject({ password: login.password });
    const updated = await saveCredential({ id: created.id, ...login, password: 'replacement' });
    expect(updated.id).toBe(created.id);
    expect(localStorage.getItem('r-shell-connections')).toBe(snapshot);
    expect(localStorage.getItem(CREDENTIALS_KEY)).not.toContain('replacement');
    for (const id of ['a', 'b']) {
      expect((await open(id)).password).toBe('replacement');
      expect(store.getConnection(id)).not.toHaveProperty('password');
    }
    const c = store.getConnection('c')!;
    expect(c.password).toBe('');
    expect(connectionHasCredentials(c)).toBe(true);
    expect(() => deleteCredential(created.id)).toThrow();
  });

  it('does not unlock stale login secrets for interactive endpoints while resolving a password hop', async () => {
    const entry = await saveCredential(login);
    const row = {
      ...ssh, authMethod: 'keyboard-interactive' as const, credentialId: entry.id,
      jumpHosts: [
        { ...ssh, host: 'jump1', credentialId: entry.id, authMethod: 'keyboard-interactive' as const },
        { ...ssh, host: 'jump2', password: sealed('retained'), authMethod: 'keyboard-interactive' as const },
        { ...ssh, host: 'jump3', password: sealed('needed') },
      ],
    };
    vi.mocked(invoke).mockClear();
    await openConnectionSecrets(row);
    const req = buildSshConnectRequest('session', row);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('credential_open', { sealed: sealed('needed') });
    expect(req.password).toBeNull();
    expect(req.jump_hosts?.map(hop => hop.password)).toEqual([undefined, undefined, 'needed']);
    expect(JSON.stringify(req)).not.toContain(entry.id);
  });

  it('seals typed strings literally and never opens a sudo-only reference during login', async () => {
    const sudo = await saveCredential({ name: 'sudo', password: 'v1:looks:sealed' });
    expect(sudo.password).toBe(sealed('v1:looks:sealed'));
    store.saveConnectionWithId('o', { ...ssh, password: '', sudoCredentialId: sudo.id, sudoPassword: sealed('old') });
    vi.mocked(invoke).mockClear();
    const auth = await open('o');
    expect(auth.sudoPassword).toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
    expect(getCredentialUsages().filter(u => u.credentialId)).toMatchObject([{ role: 'sudoPassword' }]);
  });

  it('resolves desktop accounts, VNC password-only and separate proxy credentials', async () => {
    const domain = await saveCredential({ ...login, domain: 'CORP' });
    const remote = await saveCredential({ name: 'viewer', password: 'screen' });
    store.saveConnectionWithId('rdp', { ...ssh, protocol: 'RDP', credentialId: domain.id, domain: 'OLD', password: sealed('old') });
    store.saveConnectionWithId('vnc', { ...ssh, protocol: 'VNC', vncCredentialId: remote.id, password: sealed('old'),
      vncPassword: sealed('old'), proxyType: 'socks5', proxyHost: 'jump', proxyCredentialId: domain.id });
    expect(buildDesktopConnectRequest(await open('rdp'))).toMatchObject({ username: 'ops', domain: 'CORP', password: login.password });
    expect(buildDesktopConnectRequest(await open('vnc'))).toMatchObject({ password: 'screen', proxy_username: 'ops', proxy_password: login.password });
    expect(store.getConnection('vnc')).not.toHaveProperty('vncPassword');
    expect(store.getConnection('vnc')).not.toHaveProperty('password');
    await saveCredential({ ...login, id: domain.id, username: 'renamed' });
    expect(buildDesktopConnectRequest(await open('rdp'))).toMatchObject({ username: 'renamed', domain: null });
  });

  it('uses an account role for Mac Screen Sharing, including bulk assignment and rotation', async () => {
    const account = await saveCredential(login);
    const secret = await saveCredential({ name: 'VNC', password: 'legacy' });
    store.saveConnectionWithId('mac', {
      ...ssh, protocol: 'VNC', port: 5900, vncAuth: 'macos', askForPassword: true,
    });
    const usages = getCredentialUsages();
    expect(usages).toMatchObject([{ role: 'password', id: 'mac', username: 'ops' }]);
    expect(() => bindCredential(secret.id, usages)).toThrow();
    bindCredential(account.id, usages);
    const saved = store.getConnection('mac')!;
    expect(saved.credentialId).toBe(account.id);
    expect(saved).not.toHaveProperty('askForPassword');
    expect(saved).not.toHaveProperty('password');
    await saveCredential({ id: account.id, name: 'Updated', username: 'admin', password: 'rotated' });
    expect(await open('mac')).toMatchObject({ username: 'admin', password: 'rotated' });
  });

  it('rejects mismatched Mac and standard VNC references before opening a password', async () => {
    const account = await saveCredential(login);
    const secret = await saveCredential({ name: 'VNC', password: 'legacy' });
    vi.mocked(invoke).mockClear();
    for (const links of [
      { credentialId: account.id },
      { vncAuth: 'macos', vncCredentialId: secret.id },
      { vncAuth: 'macos', credentialId: secret.id },
      { vncAuth: 'macos', credentialId: account.id, vncCredentialId: secret.id },
    ]) {
      await expect(openConnectionSecrets({ protocol: 'VNC', ...links })).rejects.toThrow();
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it('supports multiple roles per connection and recomputes profile and ordered hop references', async () => {
    const entry = await saveCredential(login);
    const hop = { ...ssh, host: 'bastion', password: sealed('old') };
    store.saveConnectionWithId('box', { ...ssh, jumpHosts: [hop], proxyType: 'socks5', proxyHost: 'intranet', proxyUsername: 'ops' });
    const rows = getCredentialUsages();
    bindCredential(entry.id, rows);
    const saved = store.getConnection('box')!;
    expect(toConnectionConfig(saved)).toMatchObject({ credentialId: entry.id, proxyCredentialId: entry.id,
      sudoCredentialId: entry.id, jumpHosts: [{ credentialId: entry.id }] });
    expect(saved.jumpHosts![0]).not.toHaveProperty('password');
    const request = buildSshConnectRequest('session', await open('box'));
    expect(request).toMatchObject({ password: login.password, proxy_password: null, jump_hosts: [{ password: login.password }] });
    expect(getCredentialUsages().filter(u => u.credentialId === entry.id)).toHaveLength(4);
    profiles.saveProfile({ ...ssh, jumpHosts: [{ ...hop, credentialId: entry.id }] });
    store.deleteConnection('box');
    expect(getCredentialUsages().find(u => u.credentialId)).toMatchObject({ profile: true, role: 'jump:0' });
    expect(() => deleteCredential(entry.id)).toThrow();
    profiles.clearAll();
    deleteCredential(entry.id);
    expect(getCredentials()).toEqual([]);
  });

  it('keeps a tmux grant on password rotation but retires it on a login identity change', async () => {
    const account = await saveCredential(login);
    store.saveConnectionWithId('saved', { ...ssh, credentialId: account.id });
    store.setTmuxRestore('saved', true);
    const session = store.getTmuxSession('saved');
    expect(session).toBeDefined();
    await saveCredential({ id: account.id, ...login, password: 'replacement' });
    expect(store.getTmuxSession('saved')).toBe(session);
    await saveCredential({ id: account.id, name: login.name, username: 'new-user' });
    await saveCredential({ id: account.id, name: login.name, username: login.username });
    expect(store.getTmuxSession('saved')).toBeUndefined();
  });

  it('projects edited names in the tree, recent lists and bulk preview without rewriting the login snapshot', async () => {
    store.initialize();
    const item = await saveCredential(login);
    store.saveConnectionWithId('a', { ...ssh, credentialId: item.id });
    await saveCredential({ id: item.id, username: 'ops-new', name: 'operators' });
    expect(store.getRecentConnections()[0].username).toBe('ops-new');
    expect(store.buildConnectionTree()[0].children?.find(c => c.id === 'a')?.username).toBe('ops-new');
    expect(getCredentialUsages().find(u => u.credentialId === item.id)?.username).toBe('ops-new');
    expect(store.getConnection('a')?.username).toBe('ops');
    expect((await open('a')).username).toBe('ops-new');
  });

  it('rejects a missing or wrong-kind credential without using stale inline secrets', async () => {
    const onlyPassword = await saveCredential({ name: 'console', password: 'view' });
    for (const id of ['gone', onlyPassword.id]) {
      const row = { ...ssh, credentialId: id, password: 'old' };
      await expect(openConnectionSecrets(row)).rejects.toThrow();
    }
    const loginEntry = await saveCredential(login);
    vi.mocked(invoke).mockRejectedValueOnce(new Error('locked'));
    await expect(openConnectionSecrets({ ...ssh, credentialId: loginEntry.id })).rejects.toThrow();
    await expect(openConnectionSecrets({ ...ssh, proxyCredentialId: '?' })).resolves.toBeUndefined();
    await expect(openConnectionSecrets({ ...ssh, proxyType: 'socks5', proxyCredentialId: '?' })).rejects.toThrow();
  });

  it('fails an entire batch on stale targets and disables auto-forwarding after an account switch', async () => {
    const updated = await saveCredential({ ...login, username: 'new-user' });
    store.saveConnectionWithId('a', { ...ssh, forwardRules: [{ ruleId: 'rule', name: 'forward', kind: 'dynamic', bindAddress: '127.0.0.1', bindPort: 1080, startOnConnect: true }] });
    store.saveConnectionWithId('b', ssh);
    const selected = getCredentialUsages().filter(u => u.role === 'password');
    store.updateConnection('b', { host: 'changed' });
    const before = localStorage.getItem('r-shell-connections');
    expect(() => bindCredential(updated.id, selected)).toThrow();
    expect(localStorage.getItem('r-shell-connections')).toBe(before);
    bindCredential(updated.id, [selected[0]]);
    expect(store.getConnection('a')!.forwardRules?.[0].startOnConnect).toBe(false);
  });

  it.each([
    ['password', 22, { port: 2222 }],
    ['vncPassword', 5900, { port: 5901 }],
    ['sudoPassword', 22, { port: 2222 }],
    ['proxyPassword', 1080, { proxyPort: 1081 }],
    ['tunnelPassword', 2201, { tunnelPort: 2202 }],
    ['jump:0', 2301, { jumpHosts: [{ ...ssh, port: 2302 }] }],
  ] satisfies Array<[CredentialRole, number, Partial<ConnectionData>]>)('rejects the whole batch when the %s port changes after selection', async (role, originalPort, changes) => {
    const vnc = role === 'vncPassword';
    const entry = await saveCredential(vnc ? { name: 'viewer', password: 'view' } : login);
    store.saveConnectionWithId('first', ssh);
    store.saveConnectionWithId('second', {
      ...ssh, ...(vnc && { protocol: 'VNC', port: 5900 }),
      proxyType: 'socks5', proxyHost: ssh.host, proxyPort: 1080,
      tunnelEnabled: true, tunnelHost: ssh.host, tunnelPort: 2201,
      jumpHosts: role === 'jump:0' ? [{ ...ssh, port: 2301 }] : undefined,
    });
    const usages = getCredentialUsages();
    const first = usages.find(u => u.id === 'first' && u.role === 'sudoPassword')!;
    const second = usages.find(u => u.id === 'second' && u.role === role)!;
    store.updateConnection('second', changes);
    const before = localStorage.getItem('r-shell-connections');
    expect(() => bindCredential(entry.id, [first, second])).toThrow();
    expect(localStorage.getItem('r-shell-connections')).toBe(before);
    expect(second.port).toBe(originalPort);
    const refreshed = getCredentialUsages().find(u => u.id === 'second' && u.role === role)!;
    bindCredential(entry.id, [first, refreshed]);
    expect(getCredentialUsages().filter(u => u.credentialId === entry.id)).toHaveLength(2);
  });

  it('fails closed on malformed storage and refuses to overwrite local data', async () => {
    const entry = await saveCredential(login);
    expect(() => parseCredentials(JSON.stringify([entry, entry]))).toThrow();
    expect(() => parseCredentials(JSON.stringify([{ ...entry, password: 'raw' }]))).toThrow();
    localStorage.setItem('r-shell-connection-profiles', '{');
    expect(() => deleteCredential(entry.id)).toThrow();
    localStorage.setItem(CREDENTIALS_KEY, '{');
    await expect(saveCredential(login)).rejects.toThrow();
    expect(localStorage.getItem(CREDENTIALS_KEY)).toBe('{');
  });

  it('honors disabled password saving and does not persist prompt-only secrets', async () => {
    localStorage.setItem('sshClientSettings', JSON.stringify({ allowPasswordSaving: false }));
    await expect(saveCredential(login)).rejects.toThrow();
    for (const protocol of ['SSH', 'RDP', 'VNC']) {
      store.saveConnectionWithId('one', { ...ssh, protocol, password: sealed('once'), askForPassword: true });
      const saved = store.getConnection('one')!;
      expect(connectionHasCredentials(saved)).toBe(false);
      expect(saved).not.toHaveProperty('password');
    }
  });
});
