import { beforeEach, describe, expect, it } from 'vitest';
import { ConnectionStorageManager as store, forwardingRouteKey } from '@/lib/connection-storage';
import { pruneTmuxPreferences } from '@/lib/tmux-restore';
import { forgetForwardSession, startSavedForwards, tmuxSessionForTab } from '@/lib/forwarding-storage';

const ssh = { protocol: 'SSH', name: 'Build', host: 'example.test', port: 22, username: 'ops' };

describe('tmux device preference', () => {
  beforeEach(() => {
    localStorage.clear();
    store.saveConnectionWithId('saved', { ...ssh, password: 'v1:secret:ciphertext' });
  });

  it('retains a safe per-connection name across renames and opt-out, outside the saved record', () => {
    expect(store.getTmuxSession('saved')).toBeUndefined();
    store.setTmuxRestore('saved', true);
    const session = store.getTmuxSession('saved')!;
    expect(session).toMatch(/^[a-f0-9]{32}$/);
    expect(localStorage.getItem('r-shell-connections')).not.toContain(session);
    expect(localStorage.getItem('r-shell-tmux-restore:saved')).not.toContain('secret');
    store.updateConnection('saved', { name: 'Build (renamed)' });
    store.setTmuxRestore('saved', false);
    expect(store.getTmuxSession('saved')).toBeUndefined();
    store.setTmuxRestore('saved', true);
    expect(store.getTmuxSession('saved')).toBe(session);
    store.saveConnectionWithId('other', ssh);
    store.setTmuxRestore('other', true);
    expect(store.getTmuxSession('other')).not.toBe(session);
  });

  it('requires fresh consent on a changed route or after deletion', () => {
    store.setTmuxRestore('saved', true);
    const session = store.getTmuxSession('saved');
    store.updateConnection('saved', { port: 2222 });
    expect(store.getTmuxSession('saved')).toBeUndefined();
    store.setTmuxRestore('saved', true);
    expect(store.getTmuxSession('saved')).not.toBe(session);
    store.deleteConnection('saved');
    store.saveConnectionWithId('saved', { ...ssh, port: 2222 });
    expect(store.getTmuxSession('saved')).toBeUndefined();
  });

  it('does not silently restore an old opt-in when an edit or sync reverts to the original host', () => {
    store.setTmuxRestore('saved', true);
    const oldRoute = forwardingRouteKey(ssh);
    store.updateConnection('saved', { host: 'elsewhere.test' });
    expect(store.setTmuxRestore('saved', true, oldRoute)).toBe(false);
    expect(store.getTmuxSession('saved')).toBeUndefined();
    store.updateConnection('saved', { host: ssh.host });
    expect(store.getTmuxSession('saved')).toBeUndefined();

    store.setTmuxRestore('saved', true);
    const original = store.getConnection('saved')!;
    pruneTmuxPreferences(JSON.stringify([{ ...original, username: 'different' }]));
    expect(store.getTmuxSession('saved')).toBeUndefined();
  });

  it('does not send a new host’s tmux token to an existing or late SSH login', () => {
    const original = store.getConnection('saved')!;
    startSavedForwards('open-tab', original);
    const updated = store.updateConnection('saved', { host: 'other.test' })!;
    store.setTmuxRestore('saved', true);
    startSavedForwards('late-tab', original);
    expect(tmuxSessionForTab('open-tab', 'saved')).toBeUndefined();
    expect(tmuxSessionForTab('late-tab', 'saved')).toBeUndefined();
    startSavedForwards('open-tab', updated);
    expect(tmuxSessionForTab('open-tab', 'saved')).toBe(store.getTmuxSession('saved'));
    forgetForwardSession('open-tab');
    forgetForwardSession('late-tab');
    expect(tmuxSessionForTab('open-tab', 'saved')).toBeUndefined();
  });

  it('rejects malformed data and ignores non-SSH profiles', () => {
    store.setTmuxRestore('saved', true);
    const key = 'r-shell-tmux-restore:saved';
    const row = JSON.parse(localStorage.getItem(key)!);
    for (const patch of [{ enabled: 'true' }, { session: 'x; echo bad' }, { session: 42 }]) {
      localStorage.setItem(key, JSON.stringify({ ...row, ...patch }));
      expect(store.getTmuxSession('saved')).toBeUndefined();
    }
    localStorage.setItem(key, '{');
    expect(store.getTmuxSession('saved')).toBeUndefined();
    store.updateConnection('saved', { protocol: 'SFTP' });
    store.setTmuxRestore('saved', true);
    expect(store.getTmuxSession('saved')).toBeUndefined();
  });
});
