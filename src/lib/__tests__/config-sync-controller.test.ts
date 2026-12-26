import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { captureConfig, readStorageImage } from '../config-sync/storage';
import type { SyncPreview, SyncStatus } from '../config-sync/types';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke, isTauri: () => true }));
vi.mock('../i18n', () => ({ default: { t: (key: string) => key }, applyLanguageFromPreference: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../utils', () => ({ applyTheme: vi.fn(), getSavedTheme: () => 'light' }));
const options = { enabled: true, paused: false, target: { kind: 'webdav' as const, url: 'https://storage.example/dav/', username: 'user' }, credentials: false, managedKeys: false, rememberPassphrase: true };
let status: SyncStatus;
let preview: SyncPreview;
let journal: { id: string; before: ReturnType<typeof readStorageImage>; after: ReturnType<typeof readStorageImage> } | null;

beforeEach(() => {
  vi.resetModules(); invoke.mockReset(); localStorage.clear(); document.body.innerHTML = '<div id="root"></div>';
  status = { options: { ...options }, hasSecret: true, hasSessionToken: false, unlocked: true, initialized: true, lastAppliedId: null };
  const records = captureConfig(); records['settings/theme'] = 'dark';
  preview = { planId: 'plan', firstSync: false, upgradeRequired: false, snapshot: { version: 1, vaultId: 'v', revision: 2, records, tombstones: [] }, conflicts: [], changes: [{ key: 'settings/theme', action: 'update', target: 'local' }] };
  journal = null;
  invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === 'config_sync_status') return status;
    if (command === 'config_sync_prepare') return structuredClone(preview);
    if (command === 'config_sync_commit') return { id: 'batch', snapshot: preview.snapshot };
    if (command === 'config_sync_stage_apply') { journal = args!.journal as typeof journal; return; }
    if (command === 'config_sync_ack') { status.lastAppliedId = args!.id as string; return; }
    if (command === 'config_sync_finish_apply') { journal = null; return; }
    if (command === 'config_sync_recovery') return journal ? { id: journal.id, image: status.lastAppliedId === journal.id ? journal.after : journal.before } : null;
    throw new Error(`Unexpected command: ${command}`);
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
async function controller() { const module = await import('../config-sync/controller'); await module.refreshSyncStatus(); return module; }
const called = (command: string) => invoke.mock.calls.some(args => args[0] === command);

describe('sync commit coordination', () => {
  const hop = { host: 'gate', port: 22, username: 'ops', loginPolicy: 'manual' };
  const connection = { protocol: 'SSH', name: 'Production', host: 'example.org', port: 22, username: 'app' };
  function prepareManualRoute() {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...connection, id: 'a', jumpHosts: [hop] }]));
    preview.snapshot.version = 6;
    preview.snapshot.records['connections/a'] = { ...connection, folderId: '$root' };
  }

  it('holds a remote relaxation until the separate login decision and never connects on consent', async () => {
    prepareManualRoute();
    const sync = await controller();
    await sync.prepareSync(false);
    expect(sync.getSyncView().phase).toBe('review');
    expect(called('config_sync_commit')).toBe(false);
    const review = sync.getSyncView().preview!.reviewLogin!({});
    expect(review.changes).toMatchObject([{ owner: 'Production', endpoint: 'ops@gate:22', effect: 'removed' }]);
    await sync.commitSync({});
    await sync.commitSync({}, true, review.consent);
    expect(called('config_sync_commit')).toBe(false);
    await sync.commitSync({}, false, review.consent);
    expect(invoke).toHaveBeenCalledWith('config_sync_commit', expect.objectContaining({
      allowUpgrade: false, loginConsent: { planId: 'plan', choices: {}, affected: ['connections/a'] },
    }));
    expect(sync.getSyncView().phase).toBe('synced');
    expect(called('ssh_connect')).toBe(false);
  });

  it.each(['connections/a', '@relationships'])('recalculates consent for the selected %s conflict', async key => {
    prepareManualRoute();
    const remote = preview.snapshot.records['connections/a'];
    const local = captureConfig()['connections/a'];
    const side = (value: unknown) => key === '@relationships'
      ? { 'connections/a': value, 'folders/$root': { name: 'All Connections' } } : value;
    preview.conflicts = [{ key, local: side(local), remote: side(remote) }];
    preview.upgradeRequired = true;
    const sync = await controller();
    await sync.prepareSync();
    const plan = sync.getSyncView().preview!;
    const confirmed = plan.reviewLogin!({ [key]: 'remote' });
    expect(confirmed.changes).toHaveLength(1);
    expect(plan.reviewLogin!({ [key]: 'local' }).changes).toEqual([]);
    await sync.commitSync({ [key]: 'remote' });
    expect(called('config_sync_commit')).toBe(false);
    await sync.commitSync({ [key]: 'local' }, false, confirmed.consent);
    expect(sync.getSyncView().error).toBe('SYNC_STALE');
    expect(called('config_sync_commit')).toBe(false);
  });

  it('invalidates consent after local edits, a new plan or an unexpected applied route', async () => {
    prepareManualRoute();
    const sync = await controller();
    await sync.prepareSync();
    const consent = sync.getSyncView().preview!.reviewLogin!({}).consent;
    preview.planId = 'new';
    await sync.prepareSync();
    await sync.commitSync({}, false, consent);
    expect(called('config_sync_commit')).toBe(false);
    await sync.prepareSync();
    const current = sync.getSyncView().preview!.reviewLogin!({}).consent;
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...connection, id: 'a', username: 'changed', jumpHosts: [hop] }]));
    await sync.commitSync({}, false, current);
    expect(called('config_sync_commit')).toBe(false);
    await sync.prepareSync();
    const last = sync.getSyncView().preview!.reviewLogin!({}).consent;
    preview.snapshot.records['connections/a'] = { ...connection, folderId: '$root', host: 'another' };
    await sync.commitSync({}, false, last);
    expect(sync.getSyncView().error).toBe('SYNC_STALE');
    expect(called('config_sync_stage_apply')).toBe(false);
  });

  it('applies new manual rows in background, but never removes such a row unattended', async () => {
    prepareManualRoute();
    localStorage.clear();
    preview.snapshot.records['connections/a'] = { ...connection, folderId: '$root', jumpHosts: [hop] };
    const sync = await controller();
    await sync.prepareSync(false);
    expect(sync.getSyncView().phase).toBe('synced');
    expect(captureConfig()['connections/a']).toMatchObject({ jumpHosts: [hop] });
    delete preview.snapshot.records['connections/a'];
    await sync.prepareSync(false);
    expect(sync.getSyncView().phase).toBe('review');
    sync.discardSyncPreview();
    expect(captureConfig()['connections/a']).toMatchObject({ jumpHosts: [hop] });
  });

  it('requires explicit review before upgrading an existing sync space', async () => {
    preview.upgradeRequired = true;
    preview.snapshot.version = 2;
    const sync = await controller();
    await sync.prepareSync(false);
    expect(called('config_sync_commit')).toBe(false);
    await sync.commitSync({});
    expect(invoke).toHaveBeenCalledWith('config_sync_commit', expect.objectContaining({ allowUpgrade: true }));
  });

  it('holds the whole batch for review when Serial requires a format upgrade', async () => {
    preview.upgradeRequired = true;
    preview.snapshot.version = 4;
    const ssh = { protocol: 'SSH', name: 'Before', host: 'example.org', port: 22, username: 'user' };
    localStorage.setItem('r-shell-connections', JSON.stringify([{ id: 'ssh', ...ssh }]));
    preview.snapshot.records['connections/ssh'] = { ...ssh, name: 'After', folderId: '$root' };
    preview.snapshot.records['connections/console'] = {
      protocol: 'Serial', name: 'Console', host: 'COM3', port: 0, username: '', folderId: '$root',
    };
    const before = readStorageImage();
    const sync = await controller();
    await sync.prepareSync(false);
    expect(sync.getSyncView().phase).toBe('review');
    sync.discardSyncPreview();
    expect(called('config_sync_commit')).toBe(false);
    expect(readStorageImage()).toEqual(before);
    await sync.prepareSync(true);
    await sync.commitSync({});
    expect(invoke).toHaveBeenCalledWith('config_sync_commit', expect.objectContaining({ allowUpgrade: true }));
    expect(captureConfig()).toMatchObject({ 'connections/ssh': { name: 'After' }, 'connections/console': { port: 0 } });
  });

  it('upgrades a legacy snapshot when selecting the cloud group restores RDP audio', async () => {
    const remote = {
      'folders/$root': { name: 'All Connections' },
      'connections/rdp': { protocol: 'RDP', name: 'Desktop', host: 'example.org', port: 3389, username: 'user', folderId: '$root', rdpAudio: false },
    };
    preview.upgradeRequired = true;
    preview.conflicts = [{ key: '@relationships', local: {}, remote }];
    const sync = await controller();
    await sync.prepareSync(false);
    expect(called('config_sync_commit')).toBe(false);
    preview.snapshot.version = 4;
    Object.assign(preview.snapshot.records, remote);
    const choices = { '@relationships': 'remote' } as const;
    await sync.commitSync(choices);
    expect(invoke).toHaveBeenCalledWith('config_sync_commit', expect.objectContaining({ choices, allowUpgrade: true }));
    expect(captureConfig()['connections/rdp']).toMatchObject({ rdpAudio: false });
  });

  it.each([
    ['connections/web', { protocol: 'WEB', name: 'Console', host: 'example.org', port: 443, username: '', folderId: '$root',
      web: { url: 'https://example.org/app', route: { kind: 'direct' } } }, 4],
    ['connections/serial', { protocol: 'Serial', name: 'Console', host: 'COM1', port: 0, username: '', folderId: '$root' }, 4],
    ['profiles/rdp', { protocol: 'RDP', name: 'Desktop', host: 'example.org', port: 3389, username: 'user', rdpAudio: false }, 4],
    ['connections/mac', { protocol: 'VNC', name: 'Mac', host: 'mac.test', port: 5900, username: 'user', folderId: '$root', vncAuth: 'macos' }, 5],
    ['profiles/jump', { ...connection, jumpHosts: [{ ...hop, addressFamily: 'inet6' }] }, 7],
    ['profiles/disabled', { ...connection, identityAgent: 'none', jumpHosts: [{ ...hop, identityFiles: [] }] }, 8],
  ] as const)('validates a conflict choice introducing %s before approving an upgrade', async (key, row, version) => {
    preview.upgradeRequired = true;
    preview.snapshot.version = version === 8 ? 7 : version === 7 ? 6 : version === 5 ? 4 : 3;
    preview.conflicts = [{ key, local: row, remote: null }];
    const sync = await controller();
    await sync.prepareSync(false);
    expect(called('config_sync_commit')).toBe(false);
    // The backend resolves the choice and returns the upgraded snapshot.
    preview.snapshot.version = version;
    preview.snapshot.records[key] = row;
    const choices = { [key]: 'local' } as const;
    await sync.commitSync(choices);
    expect(invoke).toHaveBeenCalledWith('config_sync_commit', expect.objectContaining({ choices, allowUpgrade: true }));
    expect(sync.getSyncView().phase).toBe('synced');
    expect(captureConfig()[key]).toMatchObject(row);
  });

  it('recovers the old apply journal before switching storage and clears its displayed sync time', async () => {
    localStorage.setItem('rshell-config-sync-last-success', 'old time');
    const before = readStorageImage();
    const oldAfter = { ...before, sshClientSettings: JSON.stringify({ theme: 'light' }) };
    journal = { id: 'old', before, after: oldAfter };
    status.lastAppliedId = 'old';
    const next = { ...options, target: { kind: 's3' as const, endpoint: 'https://objects.example', region: 'auto',
      bucket: 'team', prefix: 'sync', addressing: 'path' as const, accessKeyId: 'new-id' } };
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === 'config_sync_configure') {
        expect(journal).toBeNull();
        expect(localStorage.getItem('sshClientSettings')).toBe(oldAfter.sshClientSettings);
        return { ...status, options: next, initialized: false, lastAppliedId: null };
      }
      return original(command, args);
    });
    const sync = await controller();
    await sync.configureSync(next, { secret: 'new secret', sessionToken: 'new token' }, 'new passphrase');
    expect(sync.getSyncView().status?.options.target).toEqual(next.target);
    expect(localStorage.getItem('rshell-config-sync-last-success')).toBeNull();
    expect(called('config_sync_prepare')).toBe(false);
  });

  it('keeps the working provider and automatic schedule after a rejected settings draft', async () => {
    vi.useFakeTimers();
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === 'config_sync_configure') throw new Error('SYNC_S3_ACCESS');
      return original(command, args);
    });
    const sync = await controller();
    const stop = sync.startConfigSync();
    try {
      await expect(sync.configureSync({ ...options, target: { ...options.target, url: 'https://other.example/' } })).rejects.toThrow('SYNC_S3_ACCESS');
      expect(sync.getSyncView().status?.options.target).toEqual(options.target);
      await vi.advanceTimersByTimeAsync(2000);
      expect(called('config_sync_ack')).toBe(true);
    } finally { stop(); }
  });

  it('discards a manual preview with an ambiguous upload and reads the remote revision on retry', async () => {
    const original = invoke.getMockImplementation()!;
    let uploaded = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === 'config_sync_commit' && !uploaded) {
        uploaded = true;
        preview.planId = 'after-read'; preview.snapshot.revision++;
        throw new Error('SYNC_WRITE_UNCERTAIN');
      }
      return original(command, args);
    });
    const sync = await controller(); await sync.prepareSync(true); await sync.commitSync({});
    expect(sync.getSyncView().preview).toBeNull();
    expect(called('config_sync_ack')).toBe(false);
    await sync.prepareSync(true); await sync.commitSync({});
    expect(invoke).toHaveBeenCalledWith('config_sync_commit', expect.objectContaining({ planId: 'after-read' }));
    expect(sync.getSyncView().phase).toBe('synced');
  });
  it.each([false, true])('removes deleted tmux preferences only after a committed sync (rollback=%s)', async rollback => {
    const { ConnectionStorageManager: store } = await import('../connection-storage');
    store.saveConnectionWithId('saved', { protocol: 'SSH', name: 'Test', host: 'test.example', port: 22, username: 'dev' });
    store.setTmuxRestore('saved', true);
    const key = 'r-shell-tmux-restore:saved';
    const before = localStorage.getItem(key);
    expect(before).toBeTruthy();
    const defaultInvoke = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (rollback && command === 'config_sync_ack') throw new Error('SYNC_NETWORK');
      return defaultInvoke(command, args);
    });
    const sync = await controller();
    await sync.prepareSync(true);
    await sync.commitSync({});
    expect(called('config_sync_ack')).toBe(true);
    expect(localStorage.getItem(key)).toBe(rollback ? before : null);
  });
  it('journals before applying and acknowledges only after all stores are written', async () => {
    const sync = await controller(); await sync.prepareSync(true); await sync.commitSync({});
    expect(JSON.parse(localStorage.getItem('sshClientSettings')!).theme).toBe('dark');
    const commands = invoke.mock.calls.map(args => args[0]);
    expect(commands.indexOf('config_sync_stage_apply')).toBeLessThan(commands.indexOf('config_sync_ack'));
    expect(commands.indexOf('config_sync_ack')).toBeLessThan(commands.indexOf('config_sync_finish_apply'));
    expect(sync.getSyncView().phase).toBe('synced'); expect(journal).toBeNull();
  });
  it('never overwrites a local edit made during the upload or advances its baseline', async () => {
    const defaultInvoke = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === 'config_sync_commit') localStorage.setItem('sshClientSettings', JSON.stringify({ theme: 'light' }));
      return defaultInvoke(command, args);
    });
    const sync = await controller(); await sync.prepareSync(true); await sync.commitSync({});
    expect(JSON.parse(localStorage.getItem('sshClientSettings')!).theme).toBe('light');
    expect(called('config_sync_stage_apply')).toBe(false); expect(called('config_sync_ack')).toBe(false);
    expect(sync.getSyncView().error).toBe('SYNC_STALE');
  });
  it('rolls every store back if a local write fails, retaining the old sync baseline', async () => {
    const before = readStorageImage(); const original = Storage.prototype.setItem;
    let failed = false;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'sshClientSettings' && !failed) { failed = true; throw new Error('quota'); }
      return original.call(this, key, value);
    });
    const sync = await controller(); await sync.prepareSync(true); await sync.commitSync({});
    expect(failed).toBe(true); expect(readStorageImage()).toEqual(before);
    expect(called('config_sync_ack')).toBe(false); expect(journal).toBeNull();
  });
  it('recovers forward after a durable acknowledgment if journal cleanup was interrupted', async () => {
    const defaultInvoke = invoke.getMockImplementation()!; let failed = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === 'config_sync_finish_apply' && !failed) { failed = true; throw new Error('SYNC_NETWORK'); }
      return defaultInvoke(command, args);
    });
    const sync = await controller(); await sync.prepareSync(true); await sync.commitSync({});
    expect(JSON.parse(localStorage.getItem('sshClientSettings')!).theme).toBe('dark');
    expect(status.lastAppliedId).toBe('batch'); expect(journal).toBeNull();
  });
  it('validates remote content before allowing any cloud write', async () => {
    preview.snapshot.records['terminal/backgroundImage'] = 'https://tracking.invalid/image';
    const before = readStorageImage(); const sync = await controller(); await sync.prepareSync(true); await sync.commitSync({});
    expect(called('config_sync_commit')).toBe(false); expect(readStorageImage()).toEqual(before);
  });
  it('defers application while another configuration editor is open', async () => {
    const sync = await controller(); await sync.prepareSync(true);
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog" data-state="open"></div>');
    await sync.commitSync({}); expect(called('config_sync_commit')).toBe(false); expect(sync.getSyncView().error).toBe('SYNC_EDITING');
  });
  it('automatically retries a network failure after backoff and stops when disposed', async () => {
    vi.useFakeTimers(); const defaultInvoke = invoke.getMockImplementation()!; let requests = 0;
    invoke.mockImplementation(async (command, args) => {
      if (command === 'config_sync_prepare' && ++requests === 1) throw new Error('SYNC_NETWORK');
      return defaultInvoke(command, args);
    });
    const sync = await controller(); const stop = sync.startConfigSync();
    await vi.advanceTimersByTimeAsync(2000); expect(sync.getSyncView().error).toBe('SYNC_NETWORK');
    await vi.advanceTimersByTimeAsync(11_000); expect(requests).toBe(2); expect(sync.getSyncView().phase).toBe('synced');
    stop(); await vi.advanceTimersByTimeAsync(600_000); expect(requests).toBe(2);
  });
  it('does not replace configuration while an inline rename is being edited', async () => {
    const sync = await controller(); await sync.prepareSync(true);
    const input = document.createElement('input'); document.body.append(input); input.focus();
    await sync.commitSync({}); expect(called('config_sync_commit')).toBe(false);
    input.remove(); await sync.commitSync({}); expect(called('config_sync_ack')).toBe(true);
  });
  it('keeps session input usable while it replaces the stores', async () => {
    document.getElementById('root')!.innerHTML = '<aside><button id="row"></button><button id="tip" data-slot="tooltip-trigger"></button></aside>'
      + '<main><nav></nav><section><form></form><div class="xterm"><textarea></textarea></div></section>'
      + '<div class="cm-editor"></div><div data-remote-desktop-input tabindex="0"></div></main>';
    const at = (selector: string) => document.querySelector<HTMLElement>(selector)!;
    at('form').inert = true;
    const inert = () => ['#root', 'aside', 'main', 'nav', 'section', '.xterm', '.cm-editor', '[data-remote-desktop-input]'].filter(selector => at(selector).inert);
    const defaultInvoke = invoke.getMockImplementation()!;
    let locked: string[] = [];
    let during = (): void => {};
    invoke.mockImplementation(async (command, args) => {
      if (command === 'config_sync_stage_apply') { locked = inert(); during(); }
      return defaultInvoke(command, args);
    });
    const sync = await controller();
    const commit = async (focus: string) => { await sync.prepareSync(true); at(focus).focus(); await sync.commitSync({}); };
    await commit('textarea');
    expect(locked).toEqual(['aside', 'nav']);
    expect(inert()).toEqual([]); expect(document.activeElement).toBe(at('textarea'));
    expect(at('form').inert).toBe(true); // Not this lock's to release.
    // What a browser does to focus inside an inert element: it comes back when the block ends.
    during = () => (document.activeElement as HTMLElement).blur();
    await commit('#row'); expect(document.activeElement).toBe(at('#row'));
    await commit('#tip'); expect(document.activeElement).toBe(document.body);
    // Focus the user moved into a terminal meanwhile stays there.
    during = () => at('textarea').focus();
    await commit('#row'); expect(document.activeElement).toBe(at('textarea'));
    expect(invoke.mock.calls.filter(args => args[0] === 'config_sync_ack')).toHaveLength(4);
  });
  it('does not shorten a server rate-limit delay on focus', async () => {
    vi.useFakeTimers(); const defaultInvoke = invoke.getMockImplementation()!; let requests = 0;
    invoke.mockImplementation(async (command, args) => {
      if (command === 'config_sync_prepare' && ++requests === 1) throw new Error('SYNC_RATE_LIMIT:120');
      return defaultInvoke(command, args);
    });
    const sync = await controller(); const stop = sync.startConfigSync();
    await vi.advanceTimersByTimeAsync(2000); window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(60_000); expect(requests).toBe(1);
    await vi.advanceTimersByTimeAsync(61_000); expect(requests).toBe(2); stop();
  });

  it.each(['SYNC_NETWORK', 'SYNC_RATE_LIMIT:120'])('re-prepares automatic sync after a transient commit failure: %s', async error => {
    vi.useFakeTimers(); const defaultInvoke = invoke.getMockImplementation()!; let commits = 0;
    invoke.mockImplementation(async (command, args) => {
      if (command === 'config_sync_commit' && ++commits === 1) throw new Error(error);
      return defaultInvoke(command, args);
    });
    const sync = await controller(); const stop = sync.startConfigSync();
    try {
      await vi.advanceTimersByTimeAsync(2000);
      expect(sync.getSyncView().error).toBe(error);
      expect(sync.getSyncView().preview).toBeNull();
      expect(called('config_sync_ack')).toBe(false);
      preview.planId = 'fresh-plan'; preview.snapshot.revision = 3; preview.snapshot.records['settings/theme'] = 'light';
      if (error.startsWith('SYNC_RATE_LIMIT')) {
        // Neither focus nor another local edit may bypass Retry-After.
        window.dispatchEvent(new Event('focus'));
        localStorage.setItem('sshClientSettings', JSON.stringify({ theme: 'dark' }));
        await vi.advanceTimersByTimeAsync(60_000); expect(commits).toBe(1);
        await vi.advanceTimersByTimeAsync(61_000);
      } else {
        await vi.advanceTimersByTimeAsync(9000); expect(commits).toBe(1);
        await vi.advanceTimersByTimeAsync(2000);
      }
      expect(commits).toBe(2);
      expect(invoke.mock.calls.filter(([command]) => command === 'config_sync_prepare')).toHaveLength(2);
      expect(invoke.mock.calls.filter(([command]) => command === 'config_sync_commit')[1][1]).toMatchObject({ planId: 'fresh-plan' });
      expect(JSON.parse(localStorage.getItem('sshClientSettings')!).theme).toBe('light');
      expect(sync.getSyncView().phase).toBe('synced');
    } finally { stop(); }
  });

  it('retains an explicitly reviewed preview on a transient manual commit failure', async () => {
    const defaultInvoke = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => { if (command === 'config_sync_commit') throw new Error('SYNC_NETWORK'); return defaultInvoke(command, args); });
    const sync = await controller(); await sync.prepareSync(true); await sync.commitSync({});
    expect(sync.getSyncView().preview?.planId).toBe('plan'); expect(sync.getSyncView().reviewOpen).toBe(true);
    expect(called('config_sync_ack')).toBe(false);
  });

  it.each(['first sync', 'conflict'])('keeps %s waiting for explicit review during automatic sync', async reason => {
    vi.useFakeTimers();
    if (reason === 'first sync') preview.firstSync = true;
    else preview.conflicts = [{ key: 'settings/theme', local: 'light', remote: 'dark' }];
    const sync = await controller(); const stop = sync.startConfigSync();
    try {
      await vi.advanceTimersByTimeAsync(360_000);
      expect(sync.getSyncView().preview?.planId).toBe('plan');
      expect(called('config_sync_commit')).toBe(false);
    } finally { stop(); }
  });

  it('rejects invalid selected public records before the commit request', async () => {
    preview.conflicts = [{ key: 'settings/theme', local: 'invalid-theme', remote: 'dark' }];
    const before = readStorageImage(); const sync = await controller(); await sync.prepareSync(true);
    await sync.commitSync({ 'settings/theme': 'local' });
    expect(sync.getSyncView().error).toBe('SYNC_INVALID_DATA');
    expect(called('config_sync_commit')).toBe(false); expect(readStorageImage()).toEqual(before);
  });

  it.each([
    ['MacIntel', 'Meta+Q', false], ['Win32', 'Alt+F4', false],
    ['MacIntel', 'Meta+Q', true], ['Win32', 'Alt+F4', true],
  ] as const)('resolves reserved shortcuts alongside ordinary conflicts on %s: %s (already listed: %s)', async (platform, chord, alreadyListed) => {
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
    const key = 'shortcuts/newSession';
    preview.snapshot.records[key] = chord;
    preview.conflicts = [{ key: 'settings/theme', local: 'light', remote: 'dark' }];
    if (alreadyListed) preview.conflicts.push({ key, local: null, remote: chord });
    const defaultInvoke = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command !== 'config_sync_commit') return defaultInvoke(command, args);
      const resolved = structuredClone(preview.snapshot); delete resolved.records[key]; resolved.records['settings/theme'] = 'light';
      return { id: 'batch', snapshot: resolved };
    });
    const sync = await controller(); await sync.prepareSync(true);
    expect(sync.getSyncView().error).toBeNull();
    expect(sync.getSyncView().preview?.conflicts.map(conflict => conflict.key)).toEqual(['settings/theme', key]);
    await sync.commitSync({ 'settings/theme': 'local', [key]: 'local' });
    expect(sync.getSyncView().error).toBeNull(); expect(called('config_sync_ack')).toBe(true);
    expect(invoke).toHaveBeenCalledWith('config_sync_commit', expect.objectContaining({ choices: { 'settings/theme': 'local', [key]: 'local' } }));
  });

  it('retries an automatic preview after an editor opened during preparation is closed', async () => {
    vi.useFakeTimers(); const defaultInvoke = invoke.getMockImplementation()!; let prepares = 0;
    invoke.mockImplementation(async (command, args) => {
      if (command === 'config_sync_prepare' && ++prepares === 1) document.body.insertAdjacentHTML('beforeend', '<div role="dialog" data-state="open"></div>');
      return defaultInvoke(command, args);
    });
    const sync = await controller(); const stop = sync.startConfigSync();
    try {
      await vi.advanceTimersByTimeAsync(2000); expect(called('config_sync_commit')).toBe(false);
      document.querySelector('[role="dialog"]')?.remove();
      await vi.advanceTimersByTimeAsync(2000); expect(sync.getSyncView().phase).toBe('synced');
    } finally { stop(); }
  });

  it('validates public conflict choices independently of unresolved jump-host credentials', async () => {
    status.options.credentials = true;
    const hop = (host: string, password: string) => ({ host, port: 22, username: 'user', authMethod: 'password', password });
    localStorage.setItem('r-shell-connections', JSON.stringify([{ id: 'a', name: 'A', host: 'target', port: 22, username: 'user', protocol: 'SSH', folder: 'All Connections',
      password: 'v1:n:local-target', jumpHosts: [hop('local-hop', 'v1:n:local-hop')] }]));
    const localRecords = captureConfig(undefined, true); const remoteRecords = structuredClone(localRecords);
    (remoteRecords['connections/a'] as Record<string, unknown>).jumpHosts = [hop('remote-one', ''), hop('remote-two', '')].map(({ password: _password, ...value }) => value);
    remoteRecords['credentials/connections/a'] = { values: { password: 'v1:n:remote-target', jumpHosts: [{ password: 'v1:n:remote-one' }, { password: 'v1:n:remote-two' }] } };
    preview.snapshot.records = remoteRecords;
    preview.conflicts = [{ key: 'connections/a', local: localRecords['connections/a'], remote: remoteRecords['connections/a'] },
      { key: 'credentials/connections/a', local: { saved: true }, remote: { saved: true } }];
    const defaultInvoke = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => command === 'config_sync_commit'
      ? { id: 'batch', snapshot: { ...preview.snapshot, records: localRecords } } : defaultInvoke(command, args));
    const sync = await controller(); await sync.prepareSync(true);
    await sync.commitSync({ 'connections/a': 'local', 'credentials/connections/a': 'local' });
    expect(sync.getSyncView().error).toBeNull(); expect(called('config_sync_commit')).toBe(true);
    expect(called('config_sync_ack')).toBe(true);
    const saved = JSON.parse(localStorage.getItem('r-shell-connections')!)[0];
    expect(saved.jumpHosts).toHaveLength(1); expect(saved.jumpHosts[0].password).toBe('v1:n:local-hop');
  });
});
