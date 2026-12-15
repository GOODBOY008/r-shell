import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionStorageManager as storage } from '../connection-storage';
import { CREDENTIALS_KEY, getCredentials, withCredentialNames } from '../credential-links';
import { saveForwardRules, startSavedForwards, useForwardConnection } from '../forwarding-storage';
import { startForward, type ForwardRule } from '../port-forwarding';
import { notify } from '../notifications';

vi.mock('../port-forwarding', () => ({ startForward: vi.fn() }));
vi.mock('../notifications', () => ({ notify: { error: vi.fn() } }));

const host = { id: 'gateway', protocol: 'SSH', host: 'example.org', port: 22, username: 'dev', name: 'Gateway' };
const local: ForwardRule = {
  ruleId: 'db', name: 'DB', kind: 'local', bindAddress: '127.0.0.1', bindPort: 15432,
  targetHost: 'db.internal', targetPort: 5432, startOnConnect: true,
};
const dynamic: ForwardRule = {
  ruleId: 'proxy', name: 'Browser', kind: 'dynamic', bindAddress: '127.0.0.1', bindPort: 1080, startOnConnect: false,
};
const account = { id: 'fleet', name: 'Fleet', username: 'dev', password: 'v1:key:sealed', updatedAt: 'now' };

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.mocked(startForward).mockResolvedValue({ ok: true });
  storage.saveConnectionWithId(host.id, { ...host, forwardRules: [local, dynamic] });
});

describe('forwarding rules', () => {
  it('keeps the live list in sync with the saved connection and never creates a placeholder for unsaved tabs', () => {
    const { result } = renderHook(() => useForwardConnection(host.id));
    expect(result.current).toEqual({ savedId: host.id, rules: [local, dynamic] });
    act(() => { expect(saveForwardRules(host.id, [dynamic])).toBe(true); });
    expect(result.current.rules).toEqual([dynamic]);
    expect(storage.getConnection(host.id)).toMatchObject(host);
    act(() => { storage.deleteConnection(host.id); });
    expect(result.current).toEqual({ savedId: null, rules: [] });
    expect(saveForwardRules(host.id, [local])).toBe(false);
    expect(storage.getConnections()).toEqual([]);
  });

  it('rejects a live save when either the rules or SSH route changed before the storage event', () => {
    const sessionId = 'copy-destination';
    startSavedForwards(sessionId, host);
    const expected = { rules: [local, dynamic], sessionId };
    const edited = { ...local, name: 'Edited in another window' };
    storage.updateConnection(host.id, { forwardRules: [edited] });
    expect(saveForwardRules(host.id, [dynamic], expected)).toBe(false);
    expect(storage.getConnection(host.id)?.forwardRules).toEqual([edited]);

    storage.updateConnection(host.id, { host: 'other.example', forwardRules: [dynamic] });
    expect(saveForwardRules(host.id, [], { rules: [dynamic], sessionId })).toBe(false);
    expect(storage.getConnection(host.id)?.forwardRules).toEqual([dynamic]);
  });

  it('starts only opted-in rules using the SSH tab and original connection IDs', () => {
    startSavedForwards('duplicate', host);
    expect(startForward).toHaveBeenCalledExactlyOnceWith('duplicate', local, host.id);
    saveForwardRules(host.id, [dynamic]);
    startSavedForwards('duplicate', host);
    expect(startForward).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['login', { credentialId: account.id }],
    ['proxy', { proxyType: 'socks5' as const, proxyHost: 'proxy', proxyPort: 1080, proxyCredentialId: account.id, proxyUsername: 'dev' }],
    ['tunnel', { tunnelEnabled: true, tunnelHost: 'bastion', tunnelCredentialId: account.id, tunnelUsername: 'dev' }],
    ['jump host', { jumpHosts: [
      { host: 'first', username: 'other', port: 22, authMethod: 'auto' as const },
      { host: 'second', username: 'dev', port: 22, authMethod: 'password' as const, credentialId: account.id },
    ] }],
  ])('checks the current shared %s name against the identity used at login', (_, link) => {
    localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([account]));
    const old = storage.saveConnectionWithId(host.id, { ...host, ...link, forwardRules: [local, dynamic] });
    startSavedForwards('original', old);
    const previous = renderHook(() => useForwardConnection(host.id, 'original'));
    expect(previous.result.current.savedId).toBe(host.id);
    act(() => {
      localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([{ ...account, username: 'renamed' }]));
      window.dispatchEvent(new Event('rshell-connections-changed'));
    });
    expect(previous.result.current.savedId).toBeNull();
    vi.mocked(startForward).mockClear();
    startSavedForwards('pending', old);
    expect(startForward).not.toHaveBeenCalled();
    const current = withCredentialNames(old, getCredentials());
    startSavedForwards('fresh', current);
    expect(startForward).toHaveBeenCalledExactlyOnceWith('fresh', local, host.id);
    const fresh = renderHook(() => useForwardConnection(host.id, 'fresh'));
    expect(fresh.result.current.rules).toEqual([local, dynamic]);
    act(() => { storage.updateConnection(host.id, { ...current, notes: 'Edited notes' }); });
    expect(fresh.result.current.rules).toEqual([local, dynamic]);
    expect(previous.result.current.savedId).toBeNull();
  });

  it.each(['edit', 'batch'])('disables inherited rules on %s rebind even if stored name snapshots match', (mode) => {
    localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([{ ...account, username: 'renamed' }, { ...account, id: 'other' }]));
    const row = storage.saveConnectionWithId(host.id, { ...host, credentialId: account.id, forwardRules: [local] });
    const rebound = { ...row, credentialId: 'other' };
    if (mode === 'batch') storage.applyCredentialBindings([rebound]);
    else storage.updateConnection(host.id, rebound);
    expect(storage.getConnection(host.id)?.forwardRules?.[0].startOnConnect).toBe(false);
  });

  it.each(['[]', 'corrupt', JSON.stringify([{ ...account, username: undefined }])])(
    'never trusts a matching snapshot when the linked identity cannot be resolved (%#)', (raw) => {
      localStorage.setItem(CREDENTIALS_KEY, raw);
      const row = storage.saveConnectionWithId(host.id, { ...host, credentialId: account.id, forwardRules: [local] });
      startSavedForwards('unknown', row);
      expect(startForward).not.toHaveBeenCalled();
      expect(renderHook(() => useForwardConnection(host.id, 'unknown')).result.current.savedId).toBeNull();
    },
  );

  it('does not apply rules after switching hosts mid-login, for an unsaved tab, or for a non-SSH login', () => {
    startSavedForwards('unsaved', { ...host, id: undefined });
    startSavedForwards('files', { ...host, protocol: 'SFTP' });
    storage.updateConnection(host.id, { host: 'other' });
    startSavedForwards('duplicate', host);
    expect(startForward).not.toHaveBeenCalled();
  });

  it('keeps authorization on rename, but changing the SSH route requires a new opt-in', () => {
    const session = 'live-before-edit';
    startSavedForwards(session, host);
    const { result } = renderHook(() => useForwardConnection(host.id, session));
    act(() => { storage.updateConnection(host.id, { name: 'Renamed' }); });
    expect(result.current.rules[0].startOnConnect).toBe(true);
    const jumpHosts = [{ host: 'bastion', username: 'dev', port: 22, authMethod: 'auto' as const }];
    act(() => { storage.updateConnection(host.id, { jumpHosts }); });
    expect(storage.getConnection(host.id)?.forwardRules?.[0].startOnConnect).toBe(false);
    expect(result.current.savedId).toBeNull();
    act(() => { saveForwardRules(host.id, [local]); });
    expect(result.current.rules).toEqual([]);
    startSavedForwards('slow-login', host);
    expect(startForward).toHaveBeenCalledTimes(1);
    startSavedForwards('new-login', { ...host, jumpHosts });
    expect(startForward).toHaveBeenCalledTimes(2);
  });

  it('starts peers independently and surfaces a failure without rejecting the SSH login', async () => {
    const remote = { ...local, ruleId: 'api', kind: 'remote' as const };
    saveForwardRules(host.id, [local, remote]);
    vi.mocked(startForward).mockResolvedValueOnce({ ok: false, error: 'Port in use' });
    startSavedForwards('tab', host);
    expect(startForward).toHaveBeenCalledTimes(2);
    expect(startForward).toHaveBeenLastCalledWith('tab', remote, host.id);
    await vi.waitFor(() => expect(notify.error).toHaveBeenCalledWith(expect.any(String), { description: 'Port in use' }));
  });

  it('drops malformed rules, duplicate IDs, runtime fields and non-boolean authorizations', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...host, forwardRules: [
      null, { ...local, targetPort: -1 }, { ...dynamic, runId: 'abc', startOnConnect: 'true' },
      { ...dynamic, startOnConnect: true }, { ...local, kind: 'udp' },
    ] }]));
    expect(storage.getConnection(host.id)?.forwardRules).toEqual([dynamic]);
    startSavedForwards('tab', host);
    expect(startForward).not.toHaveBeenCalled();
  });

  it('imports definitions but requires fresh opt-in before opening ports', () => {
    storage.importConnections(storage.exportConnections());
    const imported = storage.getConnections()[0];
    expect(imported.forwardRules).toEqual([{ ...local, startOnConnect: false }, dynamic]);
    startSavedForwards('tab', imported);
    expect(startForward).not.toHaveBeenCalled();
  });
});
