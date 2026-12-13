import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionStorageManager as storage } from '../connection-storage';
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

  it('starts only opted-in rules using the SSH tab and original connection IDs', () => {
    startSavedForwards('duplicate', host);
    expect(startForward).toHaveBeenCalledExactlyOnceWith('duplicate', local, host.id);
    saveForwardRules(host.id, [dynamic]);
    startSavedForwards('duplicate', host);
    expect(startForward).toHaveBeenCalledTimes(1);
  });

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
