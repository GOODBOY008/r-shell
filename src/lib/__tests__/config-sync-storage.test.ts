import { beforeEach, describe, expect, it } from 'vitest';
import { buildStorageImage, captureConfig, readStorageImage, stable, writeStorageImage } from '../config-sync/storage';
import type { SyncRecords, SyncSnapshot } from '../config-sync/types';
import { newDashboard, newDashboardSource, newDashboardWidget, newDashboardNote } from '../dashboard-config';
import { defaultMonitorConfig, newCommandMonitor } from '../monitor-config';
import { assertLocalKeyBindings, editedKeyRequirements } from '../config-sync/key-bindings';
import type { LocalKeyRequirements } from '../config-sync/key-bindings';
import { ConnectionStorageManager } from '../connection-storage';
import { toConnectionConfig } from '../connection-config';
import { buildSftpConnectRequest, buildSshConnectRequest } from '../ssh-connect-request';

const conn = (id = 'a') => ({ id, name: 'Server', host: 'server', port: 22, username: 'user', protocol: 'SSH', authMethod: 'password', folder: 'All Connections', createdAt: '2020-01-01' });
const serial = { protocol: 'Serial', host: '/dev/ttyUSB0', port: 0, username: '', serialDevice: '/dev/ttyUSB0', baudRate: 115200 };
const snapshot = (records: SyncRecords, version: SyncSnapshot['version'] = 1): SyncSnapshot =>
  ({ version, vaultId: 'test', revision: 1, records, tombstones: [] });
beforeEach(() => localStorage.clear());

describe('portable configuration projection', () => {
  it('keeps rules device-local and retains opt-in only for the same SSH route', () => {
    const forwardRules = [{ ruleId: 'proxy', name: 'Proxy', kind: 'dynamic', bindAddress: '127.0.0.1', bindPort: 1080, startOnConnect: true }];
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), forwardRules }]));
    const before = readStorageImage();
    const records = captureConfig(before);
    const row = records['connections/a'] as Record<string, unknown>;
    expect(row).not.toHaveProperty('forwardRules');
    const apply = () => JSON.parse(buildStorageImage(snapshot(records), before, false)['r-shell-connections']!)[0];
    row.name = 'Renamed';
    expect(apply().forwardRules).toEqual(forwardRules);
    row.host = 'new-host';
    expect(apply().forwardRules).toEqual([{ ...forwardRules[0], startOnConnect: false }]);
    row.forwardRules = forwardRules;
    expect(apply).toThrow('SYNC_VERSION');
  });

  it('carries managed key references on targets, hops and tunnel without requiring local paths', () => {
    const key = 'SHA256:' + 'A'.repeat(43);
    const hop = { host: 'jump', port: 22, username: 'admin', authMethod: 'publickey', managedKeyId: key };
    const connection = { ...conn(), authMethod: 'publickey', managedKeyId: key, jumpHosts: [hop],
      tunnelEnabled: true, tunnelAuthMethod: 'publickey', tunnelManagedKeyId: key,
      syncKeyRequirements: { target: true, tunnel: true, hops: [true] } };
    localStorage.setItem('r-shell-connections', JSON.stringify([connection]));
    const records = captureConfig();
    expect(records['connections/a']).not.toHaveProperty('localKeyRequirements');
    localStorage.clear();
    const after = buildStorageImage({ ...snapshot(records), version: 2 }, readStorageImage(), false);
    const restored = JSON.parse(after['r-shell-connections']!)[0];
    expect(restored).toMatchObject({ managedKeyId: key, tunnelManagedKeyId: key, jumpHosts: [hop] });
    expect(() => assertLocalKeyBindings(restored)).not.toThrow();
  });

  it('syncs explicit policies without authentication state and retains local opt-outs', () => {
    const hop = { host: 'gate', username: 'ops', port: 22, authMethod: 'password', loginPolicy: 'manual' };
    const record = { ...conn(), loginPolicy: 'auto', tunnelLoginPolicy: 'manual', jumpHosts: [hop] };
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...record, attemptId: 'private', authResponses: ['private'] }]));
    localStorage.setItem('r-shell-connection-profiles', JSON.stringify([{ ...record, id: 'profile' }]));
    const records = captureConfig();
    expect(JSON.stringify(records)).not.toContain('private');
    expect(() => buildStorageImage(snapshot(records, 5), readStorageImage(), false)).toThrow('SYNC_VERSION');
    localStorage.clear();
    localStorage.setItem('sshClientSettings', JSON.stringify({ autoReconnect: false, restoreSessionsOnStartup: false }));
    writeStorageImage(buildStorageImage(snapshot(records, 6), readStorageImage(), false));
    for (const key of ['r-shell-connections', 'r-shell-connection-profiles']) {
      expect(JSON.parse(localStorage.getItem(key)!)[0]).toMatchObject({
        loginPolicy: 'auto', tunnelLoginPolicy: 'manual', jumpHosts: [hop],
      });
    }
    expect(JSON.parse(localStorage.getItem('sshClientSettings')!)).toMatchObject({
      autoReconnect: false, restoreSessionsOnStartup: false,
    });
  });

  it.each([{ loginPolicy: 'default' }, { tunnelLoginPolicy: null },
    { jumpHosts: [{ host: 'gw', port: 22, username: 'ops', loginPolicy: false }] },
  ])('rejects a malformed policy locally and in remote v6 data (%#)', fields => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), ...fields }]));
    expect(() => captureConfig()).toThrow('SYNC_INVALID_DATA');
    localStorage.clear();
    const records = captureConfig();
    const { id: _id, folder: _folder, createdAt: _at, ...row } = conn();
    records['connections/a'] = { ...row, folderId: '$root', ...fields };
    expect(() => buildStorageImage(snapshot(records, 6), readStorageImage(), false)).toThrow('SYNC_INVALID_DATA');
  });

  it.each(['connections/a', 'profiles/p'])('preserves the v7 first hop and rechecks credentials on address family changes in %s', owner => {
    const hop = { host: 'jump', port: 22, username: 'user', addressFamily: 'inet6' };
    const target = { ...conn(), password: 'v1:n:target' };
    if (owner === 'profiles/p') {
      localStorage.setItem('r-shell-connections', JSON.stringify([{ ...target, profileId: 'p' }]));
      localStorage.setItem('r-shell-connection-profiles', JSON.stringify([{ ...conn('p'), jumpHosts: [hop] }]));
    } else {
      localStorage.setItem('r-shell-connections', JSON.stringify([{ ...target, jumpHosts: [hop] }]));
    }
    const before = readStorageImage();
    const records = captureConfig();
    expect(records[owner]).toMatchObject({ jumpHosts: [hop] });
    expect(() => buildStorageImage(snapshot(records, 6), before, false)).toThrow('SYNC_VERSION');
    const future = snapshot(records);
    Object.assign(future, { version: 9 });
    expect(() => buildStorageImage(future, before, false)).toThrow('SYNC_VERSION');
    const apply = () => buildStorageImage(snapshot(records, 7), before, false);
    expect(JSON.parse(apply()['r-shell-connections']!)[0].password).toBe(target.password);
    (records[owner] as { jumpHosts: typeof hop[] }).jumpHosts[0].addressFamily = 'inet';
    const after = apply();
    expect(JSON.parse(after['r-shell-connections']!)[0].password).toBeUndefined();
    const key = owner === 'profiles/p' ? 'r-shell-connection-profiles' : 'r-shell-connections';
    expect(JSON.parse(after[key]!)[0].jumpHosts).toEqual([{ ...hop, addressFamily: 'inet' }]);
  });

  const gateway = { host: 'gw', port: 22, username: 'ops' };
  it('keeps agent RSA preferences device-local on the same route', () => {
    const agent = { authMethod: 'auto', preferAgentRsaSha512: true };
    const before = { 'r-shell-connections': JSON.stringify([{ ...conn(), ...agent, jumpHosts: [{ ...gateway, ...agent }] }]) };
    const records = captureConfig(before);
    expect(JSON.stringify(records)).not.toContain('preferAgentRsaSha512');
    const apply = () => JSON.parse(buildStorageImage(snapshot(records), before, false)['r-shell-connections']!)[0];
    expect(apply()).toMatchObject({ ...agent, jumpHosts: [agent] });
    Object.assign(records['connections/a'] as object, { host: 'different' });
    expect(JSON.stringify(apply())).not.toContain('preferAgentRsaSha512');
  });

  it.each([false, true])('keeps local identity restrictions across a v7 family change (credentials %s)', credentials => {
    const policy = { authMethod: 'auto', identityAgent: 'none', identityFiles: [], identitiesOnly: true };
    const previous = { ...conn(), ...policy, passphrase: 'v1:n:old',
      jumpHosts: [{ ...gateway, ...policy }, { ...gateway, host: 'inner', authMethod: 'auto',
        identityFiles: ['/local/key'], identityAgent: '/local/socket', passphrase: 'v1:n:hop' }] };
    const before = { 'r-shell-connections': JSON.stringify([previous]) };
    // v7 had no way to express the two opt-outs. The route edit still
    // invalidates both credentials and positive device-specific selectors.
    const remote = { ...conn(), authMethod: 'auto', identitiesOnly: true,
      jumpHosts: [{ ...gateway, addressFamily: 'inet', authMethod: 'auto', identitiesOnly: true },
        { ...gateway, host: 'inner', authMethod: 'auto' }] };
    const records = captureConfig({ 'r-shell-connections': JSON.stringify([remote]) }, credentials);
    const after = buildStorageImage(snapshot(records, 7), before, credentials);
    const saved = JSON.parse(after['r-shell-connections']!)[0];
    expect(saved.passphrase).toBeUndefined();
    expect(saved.jumpHosts[1]).toEqual(remote.jumpHosts[1]);
    const config = toConnectionConfig(saved);
    for (const build of [buildSshConnectRequest, buildSftpConnectRequest]) {
      const request = build('a', config);
      expect(request).toMatchObject({ identity_agent: 'none', identity_files: [], identities_only: true });
      expect(request.jump_hosts?.[0]).toMatchObject({ ...policy, addressFamily: 'inet' });
    }
  });

  it.each(['connections/a', 'profiles/a'])('syncs only explicit discovery opt-outs in %s, including on a new device', owner => {
    const storage = owner.startsWith('profiles/') ? 'r-shell-connection-profiles' : 'r-shell-connections';
    const restricted = { identityFiles: [], identityAgent: 'none' };
    const saved = { ...conn(), authMethod: 'auto', ...restricted,
      jumpHosts: [{ ...gateway, authMethod: 'auto', identityAgent: '/local/socket', identityFiles: ['/local/key'] },
        { ...gateway, host: 'inner', authMethod: 'auto', ...restricted }] };
    const records = captureConfig({ [storage]: JSON.stringify([saved]) });
    expect(JSON.stringify(records)).not.toContain('/local/');
    expect(() => buildStorageImage(snapshot(records, 7), {}, false)).toThrow('SYNC_VERSION');
    const existing = { ...saved, identityFiles: ['/other/key'], identityAgent: '/other/socket',
      jumpHosts: [{ ...gateway, authMethod: 'auto' }, { ...gateway, host: 'inner', authMethod: 'auto', identityAgent: '/other/socket' }] };
    for (const before of [{}, { [storage]: JSON.stringify([existing]) }]) {
      const after = buildStorageImage(snapshot(records, 8), before, false);
      const restored = JSON.parse(after[storage]!)[0];
      expect(restored).toMatchObject(restricted);
      expect(restored.jumpHosts[1]).toMatchObject(restricted);
      expect(() => assertLocalKeyBindings(restored)).toThrow();
      expect(captureConfig(after)[owner]).toEqual(records[owner]);
    }
  });

  it.each([{ identityAgent: '/tmp/socket' }, { identityAgent: null }, { identityFiles: ['key'] },
    { identityFiles: [''] }, { identityFiles: false }])('rejects non-policy identity selectors on the wire (%#)', invalid => {
    const records = captureConfig({ 'r-shell-connections': JSON.stringify([{ ...conn(), jumpHosts: [gateway] }]) });
    const row = records['connections/a'] as { jumpHosts: object[] };
    for (const entry of [row, row.jumpHosts[0]]) {
      Object.assign(entry, invalid);
      expect(() => buildStorageImage(snapshot(records, 8), {}, false)).toThrow('SYNC_INVALID_DATA');
      for (const k of Object.keys(invalid)) Reflect.deleteProperty(entry, k);
    }
  });

  it.each([
    { addressFamily: 'inet' },
    { jumpHosts: [{ ...gateway, addressFamily: 'any' }] },
    { jumpHosts: [{ ...gateway, addressFamily: null }] },
    { jumpHosts: [gateway, { ...gateway, addressFamily: 'inet6' }] },
  ])('rejects unsupported address family settings during capture and apply (%#)', fields => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), ...fields }]));
    expect(() => captureConfig()).toThrow('SYNC_INVALID_DATA');
    localStorage.setItem('r-shell-connections', JSON.stringify([conn()]));
    const records = captureConfig();
    Object.assign(records['connections/a'] as object, fields);
    expect(() => buildStorageImage(snapshot(records, 7), readStorageImage(), false)).toThrow();
  });

  it('preserves terminal-only mode when a gateway is synced to another device', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), terminalOnly: true }]));
    const records = captureConfig();
    localStorage.clear();
    writeStorageImage(buildStorageImage(snapshot(records), readStorageImage(), false));
    expect(ConnectionStorageManager.getConnection('a')?.terminalOnly).toBe(true);
  });

  it('round trips the Arabic preference', () => {
    localStorage.setItem('r-shell-language', 'ar-EG');
    const records = captureConfig();
    expect(records['language/preference']).toBe('ar-EG');
    localStorage.clear();
    writeStorageImage(buildStorageImage(snapshot(records), readStorageImage(), false));
    expect(localStorage.getItem('r-shell-language')).toBe('ar-EG');
  });

  it('round trips the Brazilian Portuguese preference', () => {
    localStorage.setItem('r-shell-language', 'pt-BR');
    const records = captureConfig();
    expect(records['language/preference']).toBe('pt-BR');
    localStorage.clear();
    writeStorageImage(buildStorageImage(snapshot(records), readStorageImage(), false));
    expect(localStorage.getItem('r-shell-language')).toBe('pt-BR');
  });

  it.each([1, 2, 3] as const)('rejects unupgraded connection and profile fields in a v%i apply batch', version => {
    localStorage.setItem('r-shell-connections', JSON.stringify([conn()]));
    const before = readStorageImage();
    const records = captureConfig();
    (records['connections/a'] as { name: string }).name = 'Renamed';
    for (const fields of [
      { protocol: 'Serial', port: 0 }, { serialDevice: 'COM3' }, { baudRate: 9600 },
      { protocol: 'RDP', rdpAudio: true }, { rdpAudio: false },
    ]) {
      const row = { name: 'Other', host: 'host', port: 22, username: 'user', ...fields };
      for (const extra of [{ 'connections/b': { ...row, folderId: '$root' } }, { 'profiles/b': row }]) {
        expect(() => buildStorageImage(snapshot({ ...records, ...extra }, version), before, false)).toThrow('SYNC_VERSION');
      }
    }
    expect(readStorageImage()).toEqual(before);
  });

  it('round trips Serial endpoints with no network port or credentials', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), ...serial }]));
    const records = captureConfig();
    expect(records['connections/a']).toMatchObject(serial);
    localStorage.clear();
    writeStorageImage(buildStorageImage(snapshot(records, 4), readStorageImage(), false));
    expect(ConnectionStorageManager.getConnection('a')).toMatchObject(serial);
    expect(captureConfig()).toEqual(records);
  });

  it.each([
    { baudRate: 0 }, { baudRate: 1.5 }, { baudRate: 0x1_0000_0000 }, { serialDevice: '  ' },
    { protocol: 'SSH' }, { proxyPort: 0 }, { tunnelPort: 0 },
    { jumpHosts: [{ host: 'jump', port: 0, username: 'user' }] },
  ])('rejects invalid Serial settings and zero network ports on capture and apply: %j', changes => {
    const endpoint = { ...serial, ...changes };
    const records = captureConfig();
    records['connections/a'] = { ...endpoint, name: 'Console', folderId: '$root' };
    expect(() => buildStorageImage(snapshot(records, 4), readStorageImage(), false)).toThrow('SYNC_INVALID_DATA');
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), ...endpoint }]));
    expect(() => captureConfig()).toThrow('SYNC_INVALID_DATA');
  });

  it('syncs the RDP scaling preference while preserving the device last-used mode', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), protocol: 'RDP', rdpScalingMode: 'remember', rdpLastScalingMode: 'native' }]));
    const before = readStorageImage(); const records = captureConfig(before);
    expect(records['connections/a']).toMatchObject({ rdpScalingMode: 'remember' });
    expect(records['connections/a']).not.toHaveProperty('rdpLastScalingMode');
    (records['connections/a'] as Record<string, unknown>).rdpScalingMode = 'fit';
    const after = buildStorageImage(snapshot(records), before, false);
    expect(JSON.parse(after['r-shell-connections']!)[0]).toMatchObject({ rdpScalingMode: 'fit', rdpLastScalingMode: 'native' });
  });

  it.each([true, false])('syncs an explicit RDP audio preference (%s) in v4', rdpAudio => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), protocol: 'RDP', port: 3389, rdpAudio }]));
    const records = captureConfig();
    localStorage.clear();
    const apply = () => buildStorageImage(snapshot(records, 4), readStorageImage(), false);
    expect(JSON.parse(apply()['r-shell-connections']!)[0].rdpAudio).toBe(rdpAudio);
    (records['connections/a'] as Record<string, unknown>).rdpAudio = 'true';
    expect(apply).toThrow('SYNC_INVALID_DATA');
  });

  it('requires v5 for Mac logins and never reuses a local password across VNC modes', () => {
    const mac = { ...conn(), protocol: 'VNC', port: 5900, vncAuth: 'macos', password: 'v1:device:sealed' };
    localStorage.setItem('r-shell-connections', JSON.stringify([mac]));
    const before = readStorageImage();
    const records = captureConfig(before);
    expect(records['connections/a']).toMatchObject({ vncAuth: 'macos' });
    for (const version of [1, 2, 3, 4] as const) {
      expect(() => buildStorageImage(snapshot(records, version), before, false)).toThrow('SYNC_VERSION');
    }
    const apply = () => JSON.parse(buildStorageImage(snapshot(records, 5), before, false)['r-shell-connections']!)[0];
    expect(apply()).toMatchObject(mac);
    delete (records['connections/a'] as Record<string, unknown>).vncAuth;
    expect(apply()).not.toHaveProperty('password');
    expect(readStorageImage()).toEqual(before);
  });

  it.each([
    { protocol: 'VNC', vncAuth: 'unknown' }, { protocol: 'VNC', vncAuth: null },
    { protocol: 'SSH', vncAuth: 'macos' }, { jumpHosts: [{ ...conn(), vncAuth: 'macos' }] },
  ])('rejects invalid Mac authentication settings on capture and apply (%#)', fields => {
    const records = captureConfig();
    records['connections/a'] = { name: 'Host', host: 'server', username: 'user', port: 5900, folderId: '$root', ...fields };
    expect(() => buildStorageImage(snapshot(records, 5), readStorageImage(), false)).toThrow('SYNC_INVALID_DATA');
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), ...fields }]));
    expect(() => captureConfig()).toThrow('SYNC_INVALID_DATA');
  });

  it('keeps clipboard consent on this device for the same RDP target only', () => {
    const remote = { ...conn(), protocol: 'RDP', port: 3389, rdpClipboard: true };
    localStorage.setItem('r-shell-connections', JSON.stringify([remote]));
    const before = readStorageImage();
    const records = captureConfig(before);
    expect(records['connections/a']).not.toHaveProperty('rdpClipboard');
    const applied = () => JSON.parse(buildStorageImage(snapshot(records), before, false)['r-shell-connections']!)[0];
    expect(applied().rdpClipboard).toBe(true);
    (records['connections/a'] as Record<string, unknown>).host = 'another-server';
    expect(applied().rdpClipboard).toBeUndefined();

    ConnectionStorageManager.importConnections(JSON.stringify({ connections: [remote] }));
    expect(ConnectionStorageManager.getConnections()[0].rdpClipboard).toBeUndefined();
  });

  it('round trips all defaults without change and preserves device-only preferences', () => {
    const deviceSettings = {
      autostart: true, hostKeyVerification: false, updateProxy: 'http://127.0.0.1:8080',
      copyOnSelect: true, rightClickPaste: true,
    };
    localStorage.setItem('sshClientSettings', JSON.stringify(deviceSettings));
    const before = readStorageImage(); const records = captureConfig(before);
    for (const key of Object.keys(deviceSettings)) expect(records[`settings/${key}`]).toBeUndefined();
    writeStorageImage(buildStorageImage(snapshot(records), before, false));
    expect(stable(captureConfig())).toBe(stable(records));
    expect(JSON.parse(localStorage.getItem('sshClientSettings')!)).toMatchObject(deviceSettings);
  });

  it('strips every local path and nested credential, not just top-level passwords', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), password: 'v1:nonce:cipher', privateKeyPath: '/Users/me/key', identityAgent: '/tmp/agent',
      sshConfigSource: { path: '/Users/me/.ssh/config', snapshot: { password: 'secret' } },
      jumpHosts: [{ host: 'jump', port: 22, username: 'jump', authMethod: 'password', password: 'v1:n:c', identityFiles: ['/Users/me/jump'] }] }]));
    const record = captureConfig(); const encoded = stable(record);
    for (const value of ['v1:', '/Users/', '/tmp/agent', 'sshConfigSource', 'identityFiles']) expect(encoded).not.toContain(value);
    expect(captureConfig(undefined, true)['credentials/connections/a']).toEqual({ values: { password: 'v1:nonce:cipher', jumpHosts: [{ password: 'v1:n:c' }] } });
  });

  it('preserves opt-out credentials locally only while the authentication route matches', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), password: 'v1:n:c', privateKeyPath: '/local/key' }]));
    const before = readStorageImage(); const records = captureConfig();
    const renamed = structuredClone(records); (renamed['connections/a'] as Record<string, unknown>).name = 'Renamed';
    expect(JSON.parse(buildStorageImage(snapshot(renamed), before, false)['r-shell-connections']!)[0]).toMatchObject({ password: 'v1:n:c', privateKeyPath: '/local/key' });
    (renamed['connections/a'] as Record<string, unknown>).proxyHost = 'another';
    const moved = JSON.parse(buildStorageImage(snapshot(renamed), before, false)['r-shell-connections']!)[0];
    expect(moved.password).toBeUndefined(); expect(moved.privateKeyPath).toBeUndefined();
  });

  it('retains blank passwords and refuses plaintext or unrecognized secret fields', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), password: '' }]));
    const records = captureConfig(undefined, true);
    expect(records['credentials/connections/a']).toEqual({ values: { password: '' } });
    const after = buildStorageImage(snapshot(records), readStorageImage(), true);
    expect(JSON.parse(after['r-shell-connections']!)[0].password).toBe('');
    records['credentials/connections/a'] = { values: { password: 'plaintext' } };
    expect(() => buildStorageImage(snapshot(records), readStorageImage(), true)).toThrow('SYNC_LOCAL_SECRET');
  });

  it('requires explicit local key binding on another device without sharing key paths', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), authMethod: 'publickey', privateKeyPath: '/Users/a/key' }]));
    const records = captureConfig(); localStorage.clear();
    const restored = JSON.parse(buildStorageImage(snapshot(records), readStorageImage(), false)['r-shell-connections']!)[0] as { syncKeyRequirements: LocalKeyRequirements; privateKeyPath?: string };
    expect(restored.privateKeyPath).toBeUndefined(); expect(restored.syncKeyRequirements.target).toBe(true);
    expect(() => assertLocalKeyBindings(restored)).toThrow();
    expect(() => assertLocalKeyBindings({ ...restored, privateKeyPath: 'C:\\Users\\a\\key' })).not.toThrow();
    expect(stable(records)).not.toContain('/Users/a/key');
  });

  it('ends a key requirement on every device once the editor removes that key', () => {
    const required = { target: true, tunnel: false, hops: [] };
    const ended = { target: false, tunnel: false, hops: [], ended: { target: true, tunnel: false, hops: [] } };
    const bound = { ...conn(), authMethod: 'publickey', privateKeyPath: '/Users/a/key', syncKeyRequirements: required };
    // A device that has not selected its key yet must not end the requirement by synchronizing.
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...bound, privateKeyPath: '' }]));
    expect(captureConfig()['connections/a']).toHaveProperty('localKeyRequirements', required);
    for (const edited of [{ ...bound, privateKeyPath: '' }, { ...bound, authMethod: 'auto', privateKeyPath: '', identityFiles: [''] }]) {
      localStorage.setItem('r-shell-connections', JSON.stringify([{ ...edited, syncKeyRequirements: editedKeyRequirements(edited, bound) }]));
      expect(captureConfig()['connections/a']).toHaveProperty('localKeyRequirements', ended);
    }
    const edited = { ...bound, privateKeyPath: '' };
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...edited, syncKeyRequirements: editedKeyRequirements(edited, bound) }]));
    const records = captureConfig();
    // Another device gives up its own key file, so that it does not raise the requirement again.
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...bound, privateKeyPath: 'C:\\Users\\a\\key', identityFiles: ['C:\\Users\\a\\other'], identityAgent: 'agent' }]));
    const applied = JSON.parse(buildStorageImage(snapshot(records), readStorageImage(), false)['r-shell-connections']!)[0] as Record<string, unknown>;
    expect(applied).toMatchObject({ authMethod: 'publickey', identityAgent: 'agent', syncKeyRequirements: ended });
    for (const field of ['privateKeyPath', 'identityFiles']) expect(applied).not.toHaveProperty(field);
    expect(() => assertLocalKeyBindings(applied)).not.toThrow();
    localStorage.setItem('r-shell-connections', JSON.stringify([applied]));
    expect(captureConfig()['connections/a']).toEqual(records['connections/a']);
    // Selecting a key again asks every device for its own key, as before.
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...applied, privateKeyPath: '/Users/a/new' }]));
    expect(captureConfig()['connections/a']).toHaveProperty('localKeyRequirements', required);
  });

  it('removes only the key files an editor marked as removed', () => {
    const hop = (authMethod: string, identityFiles?: string[]) => ({ host: 'jump', port: 22, username: 'user', authMethod, privateKeyPath: '/local/hop', ...(identityFiles ? { identityFiles } : {}) });
    const local = { ...conn(), authMethod: 'auto', privateKeyPath: '/local/key', identityFiles: [] as string[],
      tunnelEnabled: true, tunnelHost: 'tunnel', tunnelPort: 22, tunnelUsername: 'user', tunnelAuthMethod: 'publickey', tunnelKeyPath: '/local/tunnel',
      jumpHosts: [hop('publickey'), hop('publickey'), hop('auto', [])] };
    localStorage.setItem('r-shell-connections', JSON.stringify([local]));
    const records = captureConfig();
    const record = records['connections/a'] as { localKeyRequirements?: LocalKeyRequirements };
    expect(record.localKeyRequirements).toEqual({ target: true, tunnel: true, hops: [true, true, true] });
    const apply = () => JSON.parse(buildStorageImage(snapshot(records, 8), readStorageImage(), false)['r-shell-connections']!)[0] as typeof local;
    // A record that merely lacks the flags, such as a stale one that won a conflict, removes nothing.
    delete record.localKeyRequirements;
    expect(apply()).toMatchObject({ privateKeyPath: '/local/key', identityFiles: [], tunnelKeyPath: '/local/tunnel',
      jumpHosts: [{ privateKeyPath: '/local/hop' }, { privateKeyPath: '/local/hop' }, { privateKeyPath: '/local/hop', identityFiles: [] }] });
    record.localKeyRequirements = { target: false, tunnel: false, hops: [true, false, false], ended: { target: true, tunnel: true, hops: [false, true, true] } };
    const applied = apply();
    expect(applied.privateKeyPath).toBeUndefined();
    expect(applied.identityFiles).toEqual([]); // "No identity files" is a setting, not a key.
    expect(applied.tunnelKeyPath).toBeUndefined();
    expect(applied.jumpHosts.map(h => h.privateKeyPath)).toEqual(['/local/hop', undefined, undefined]);
    expect(applied.jumpHosts[2].identityFiles).toEqual([]);
  });

  it.each(['r-shell-connections', 'r-shell-connection-folders', 'r-shell-connection-profiles', 'r-shell-command-snippets',
    'sshClientSettings', 'terminalAppearance', 'rshell-editor-config', 'r-shell-monitor-config', 'r-shell-dashboards'])('never turns corrupt %s into defaults or deletions', key => {
    localStorage.setItem(key, '{broken'); expect(() => captureConfig()).toThrow(); expect(localStorage.getItem(key)).toBe('{broken');
  });

  it('keeps stable IDs and resolves a renamed parent for new children', () => {
    const records = captureConfig();
    records['folders/f'] = { name: 'Office', parentId: '$root' };
    records['connections/a'] = { name: 'Server', host: 'server', port: 22, username: 'user', protocol: 'SSH', folderId: 'f' };
    const after = buildStorageImage(snapshot(records), readStorageImage(), false);
    expect(JSON.parse(after['r-shell-connections']!)[0]).toMatchObject({ id: 'a', folder: 'All Connections/Office' });
    delete records['folders/f']; expect(() => buildStorageImage(snapshot(records), readStorageImage(), false)).toThrow('SYNC_REFERENCES');
  });

  it('does not serialize session activity, snippet statistics or local execution flags', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), lastConnected: '2026-01-01' }]));
    localStorage.setItem('r-shell-command-snippets', JSON.stringify([{ id: 's', name: 'List', command: 'ls', tags: [], usageCount: 5, lastUsedAt: 'today' }]));
    const records = captureConfig();
    expect(stable(records)).not.toContain('lastConnected'); expect(stable(records)).not.toContain('usageCount');
    expect(stable(records['monitors/$global'])).not.toContain('enabled');
  });

  it('retires only orphaned local monitor overrides after deleting a connection', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([conn(), conn('kept')]));
    const config = { ...defaultMonitorConfig(), modules: [{ ...newCommandMonitor(), name: 'Load', command: 'uptime' }] };
    const storedMonitors = JSON.stringify({ version: 1, global: defaultMonitorConfig(), overrides: { a: config, kept: config } });
    localStorage.setItem('r-shell-monitor-config', storedMonitors);
    expect(ConnectionStorageManager.deleteConnection('a')).toBe(true);
    localStorage.setItem('sshClientSettings', JSON.stringify({ theme: 'dark' }));
    const records = captureConfig();
    expect(records['connections/a']).toBeUndefined(); expect(records['monitors/a']).toBeUndefined();
    expect(records['monitors/kept']).toBeDefined(); expect(records['settings/theme']).toBe('dark');
    expect(localStorage.getItem('r-shell-monitor-config')).toBe(storedMonitors);
    const before = readStorageImage();
    writeStorageImage(buildStorageImage(snapshot(records), before, false));
    expect(Object.keys(JSON.parse(localStorage.getItem('r-shell-monitor-config')!).overrides)).toEqual(['kept']);
    const invalidRemote = { ...records, 'monitors/missing': records['monitors/kept'] };
    expect(() => buildStorageImage(snapshot(invalidRemote), before, false)).toThrow('SYNC_REFERENCES');
  });

  it('retires deleted dashboard targets and orphaned cards while preserving surviving sources and notes', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([conn(), conn('kept')]));
    const board = newDashboard('Fleet');
    const shared = { ...newDashboardSource(), name: 'Shared', command: 'uptime', connectionIds: ['a', 'kept'] };
    const orphan = { ...newDashboardSource(), name: 'Deleted target', command: 'free', connectionIds: ['a'] };
    const survivor = { ...newDashboardWidget(shared.id), name: 'Load' };
    const removed = { ...newDashboardWidget(orphan.id), name: 'Memory' };
    const note = { ...newDashboardNote(), name: 'Runbook', content: 'Keep this note.' };
    board.sources = [shared, orphan]; board.widgets = [survivor, removed, note];
    const empty = { ...newDashboard('Deleted targets'), sources: [orphan], widgets: [removed] };
    const stored = JSON.stringify({ version: 3, dashboards: [board, empty] });
    localStorage.setItem('r-shell-dashboards', stored);
    expect(ConnectionStorageManager.deleteConnection('a')).toBe(true);
    localStorage.setItem('sshClientSettings', JSON.stringify({ theme: 'dark' }));
    const records = captureConfig();
    expect(records[`dashboards/${board.id}`]).toMatchObject({ sources: [{ ...shared, connectionIds: ['kept'] }], widgets: [survivor, note] });
    expect(records[`dashboards/${empty.id}`]).toMatchObject({ sources: [], widgets: [] });
    expect(records['settings/theme']).toBe('dark');
    expect(localStorage.getItem('r-shell-dashboards')).toBe(stored);
    const before = readStorageImage();
    writeStorageImage(buildStorageImage(snapshot(records), before, false));
    const applied = JSON.parse(localStorage.getItem('r-shell-dashboards')!);
    expect(applied.dashboards[0]).toMatchObject({ id: board.id, sources: [{ ...shared, connectionIds: ['kept'] }], widgets: [survivor, note] });
    const invalidRemote = structuredClone(records);
    (invalidRemote[`dashboards/${board.id}`] as typeof board).sources[0].connectionIds.push('a');
    expect(() => buildStorageImage(snapshot(invalidRemote), before, false)).toThrow('SYNC_REFERENCES');
    localStorage.setItem('r-shell-dashboards', JSON.stringify({ version: 3, dashboards: [{ ...board, sources: [{ ...orphan, command: 42 }] }] }));
    expect(() => captureConfig()).toThrow('SYNC_INVALID_DATA');
  });

  it.each([
    { keepAliveInterval: 90 }, { compression: false }, { connectTimeout: 60 },
    { keepAlive: false }, { serverAliveCountMax: 8 }, { requireKnownHostKey: true }, { identitiesOnly: false },
  ])('preserves local authentication when only jump-host options change: %j', updates => {
    const saved = { ...conn(), authMethod: 'publickey', password: 'v1:n:target', passphrase: 'v1:n:target-passphrase', privateKeyPath: '/local/target',
      jumpHosts: [{ host: 'jump', port: 22, username: 'jump-user', authMethod: 'publickey', password: 'v1:n:hop', passphrase: 'v1:n:hop-passphrase',
        privateKeyPath: '/local/jump', identityFiles: ['/local/identity'], identityAgent: '/local/agent',
        keepAliveInterval: 30, compression: true, connectTimeout: 10, keepAlive: true, serverAliveCountMax: 3, identitiesOnly: true }] };
    localStorage.setItem('r-shell-connections', JSON.stringify([saved]));
    const before = readStorageImage(); const records = captureConfig();
    const hops = (records['connections/a'] as { jumpHosts: Record<string, unknown>[] }).jumpHosts;
    Object.assign(hops[0], updates);
    const restored = JSON.parse(buildStorageImage(snapshot(records), before, false)['r-shell-connections']!)[0];
    expect(restored).toMatchObject({ password: saved.password, passphrase: saved.passphrase, privateKeyPath: saved.privateKeyPath });
    expect(restored.jumpHosts[0]).toMatchObject({ ...saved.jumpHosts[0], ...updates });
  });

  it('preserves connection credentials when only inherited profile jump-host tuning changes', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), profileId: 'profile', password: 'v1:n:target', privateKeyPath: '/local/target' }]));
    localStorage.setItem('r-shell-connection-profiles', JSON.stringify([{ id: 'profile', name: 'Profile', host: 'profile.test', port: 22, username: 'user', authMethod: 'auto',
      jumpHosts: [{ host: 'jump', port: 22, username: 'user', authMethod: 'auto', keepAliveInterval: 10 }] }]));
    const before = readStorageImage(); const records = captureConfig();
    (records['profiles/profile'] as { jumpHosts: { keepAliveInterval: number }[] }).jumpHosts[0].keepAliveInterval = 90;
    expect(JSON.parse(buildStorageImage(snapshot(records), before, false)['r-shell-connections']!)[0])
      .toMatchObject({ password: 'v1:n:target', privateKeyPath: '/local/target' });
  });

  it.each([{ host: 'other' }, { port: 2222 }, { username: 'other' }, { authMethod: 'password' }])('does not reuse authentication after a jump-host identity change: %j', updates => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), password: 'v1:n:target', privateKeyPath: '/local/target',
      jumpHosts: [{ host: 'jump', port: 22, username: 'user', authMethod: 'publickey', password: 'v1:n:hop', privateKeyPath: '/local/hop' }] }]));
    const before = readStorageImage(); const records = captureConfig();
    Object.assign((records['connections/a'] as { jumpHosts: Record<string, unknown>[] }).jumpHosts[0], updates);
    const restored = JSON.parse(buildStorageImage(snapshot(records), before, false)['r-shell-connections']!)[0];
    expect(restored.password).toBeUndefined(); expect(restored.privateKeyPath).toBeUndefined();
    expect(restored.jumpHosts[0].password).toBeUndefined(); expect(restored.jumpHosts[0].privateKeyPath).toBeUndefined();
  });

  it('preserves local dashboard icons by identity across sync, even when the name changes', () => {
    const board = { ...newDashboard('Fleet'), icon: 'server' };
    localStorage.setItem('r-shell-dashboards', JSON.stringify({ version: 3, dashboards: [board] }));
    const records = captureConfig();
    const remote = records[`dashboards/${board.id}`] as { name: string };
    expect(remote).not.toHaveProperty('icon');
    records['dashboards/other'] = { ...remote };
    remote.name = 'Renamed';
    const after = buildStorageImage(snapshot(records), readStorageImage(), false);
    const { dashboards } = JSON.parse(after['r-shell-dashboards']!);
    expect(dashboards[0]).toMatchObject({ id: board.id, name: 'Renamed', icon: 'server' });
    expect(dashboards[1]).not.toHaveProperty('icon');
  });

  it('pauses new or changed monitor commands and dashboards, but preserves layout-only edits', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([conn()]));
    const monitor = { ...newCommandMonitor(), name: 'Load', command: 'uptime' };
    const config = { ...defaultMonitorConfig(), modules: [monitor] };
    localStorage.setItem('r-shell-monitor-config', JSON.stringify({ version: 1, global: config, overrides: {} }));
    const board = newDashboard('Status'); const source = { ...newDashboardSource(), name: 'Load', command: 'uptime', connectionIds: ['a'] };
    board.sources = [source]; board.widgets = [{ ...newDashboardWidget(source.id), name: 'Value' }];
    localStorage.setItem('r-shell-dashboards', JSON.stringify({ version: 3, dashboards: [board] }));
    const before = readStorageImage(); const records = captureConfig();
    const same = buildStorageImage(snapshot(records), before, false);
    expect(JSON.parse(same['r-shell-monitor-config']!).global.modules[0].enabled).toBe(true);
    expect(JSON.parse(same['r-shell-dashboards']!).dashboards[0].paused).toBe(false);
    const changed = structuredClone(records);
    const updated = changed['monitors/$global'] as { modules: { command: string }[] }; updated.modules[0].command = 'free';
    (changed[`dashboards/${board.id}`] as { sources: { command: string }[] }).sources[0].command = 'free';
    const after = buildStorageImage(snapshot(changed), before, false);
    expect(JSON.parse(after['r-shell-monitor-config']!).global.modules[0].enabled).toBe(false);
    expect(JSON.parse(after['r-shell-dashboards']!).dashboards[0].paused).toBe(true);
    writeStorageImage(after); expect(stable(captureConfig())).toBe(stable(changed));
  });

  it('rejects unknown cloud fields and unsafe backgrounds without writing anything', () => {
    const before = readStorageImage(); const records = captureConfig(); records['settings/hostKeyVerification'] = false;
    expect(() => buildStorageImage(snapshot(records), before, false)).toThrow('SYNC_VERSION');
    delete records['settings/hostKeyVerification']; records['terminal/backgroundImage'] = 'https://remote/tracker';
    expect(() => buildStorageImage(snapshot(records), before, false)).toThrow(); expect(readStorageImage()).toEqual(before);
  });
});

describe('Web connections in sync v4', () => {
  const web = { url: 'https://example.org:8443/console?tab=hosts#list', route: { kind: 'direct' } };
  const fields = { protocol: 'WEB', name: 'Console', host: 'example.org', port: 8443, username: '', web,
    favorite: true, tags: ['ops'], description: 'Hosts', sortOrder: 5 };
  const local = { ...fields, id: 'a', createdAt: '2025-01-01', lastConnected: '2026-02-02', folder: 'All Connections' };
  const remote = { ...fields, folderId: '$root' };
  const v4 = (extra: SyncRecords = {}): SyncSnapshot => ({
    ...snapshot({ ...captureConfig(), 'connections/a': remote, ...extra }), version: 4,
  });

  it('projects only public fields and keeps device history only for an unchanged URL', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...local, host: 'stale', port: 80 }]));
    const before = readStorageImage();
    const records = captureConfig(before, true);
    expect(records['connections/a']).toEqual(remote);
    expect(records['credentials/connections/a']).toBeUndefined();
    const apply = () => JSON.parse(buildStorageImage({ ...snapshot(records), version: 4 }, before, true)['r-shell-connections']!);
    expect(apply()).toEqual([local]);
    records['connections/a'] = { ...remote, web: { ...web, url: 'https://example.org:8443/other' } };
    expect(apply()[0]).not.toHaveProperty('lastConnected');
    localStorage.clear();
    writeStorageImage(buildStorageImage({ ...snapshot(records), version: 4 }, readStorageImage(), false));
    expect(captureConfig()).toEqual(records);
  });

  it('does not move SSH credentials or forwarding rules to Web connections that reuse an ID', () => {
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...conn(), password: 'v1:n:c', credentialId: 'user',
      privateKeyPath: '/key', forwardRules: [{ startOnConnect: true }], lastConnected: local.lastConnected }]));
    const after = buildStorageImage(v4(), readStorageImage(), false);
    expect(JSON.parse(after['r-shell-connections']!)).toEqual([{ ...fields, id: 'a', folder: local.folder, createdAt: expect.any(String) }]);
  });

  it.each([1, 2, 3] as const)('fails closed on a Web connection in a v%i snapshot', version => {
    expect(() => buildStorageImage({ ...v4(), version }, readStorageImage(), false)).toThrow('SYNC_VERSION');
  });

  it('rejects unsupported routes, mismatched projections, unsafe URLs and non-Web fields', () => {
    const before = readStorageImage();
    const apply = (changes: object) => buildStorageImage(v4({ 'connections/a': { ...remote, ...changes } }), before, false);
    for (const changes of [{ host: 'other' }, { port: 443 }, { username: 'someone' }, { protocol: 'SSH' },
      { web: null }, { web: { ...web, route: { kind: 'ssh' } } }, { web: { ...web, url: 'https://user:pw@example.org:8443/' } },
      { web: { ...web, url: 'https://example.org:8443/?token=secret' } }, { credentialId: 'id' }, { authMethod: 'password' },
      { serialDevice: '/dev/ttyUSB0' }, { baudRate: 9600 },
      { forwardRules: [] }, { profileId: 'profile' }, { lastConnected: local.lastConnected }]) {
      expect(() => apply(changes)).toThrow(/^SYNC_/);
    }
    expect(() => buildStorageImage(v4({ 'profiles/p': fields }), before, false)).toThrow();
    expect(readStorageImage()).toEqual(before);
    for (const changes of [{ password: 'v1:n:c' }, { protocol: 'SSH' }, { web: undefined }]) {
      localStorage.setItem('r-shell-connections', JSON.stringify([{ ...local, ...changes }]));
      expect(() => captureConfig(undefined, true)).toThrow(/^SYNC_/);
    }
  });

  it('rejects credential, monitor and dashboard references to a Web destination', () => {
    const before = readStorageImage();
    const attempts = [
      { 'credentials/connections/a': { values: { password: 'v1:n:c' } } },
      { 'monitors/a': captureConfig()['monitors/$global'] },
      { 'dashboards/b': { sources: [{ connectionIds: ['a'] }] } },
    ];
    for (const extra of attempts) {
      expect(() => buildStorageImage(v4(extra), before, false)).toThrow('SYNC_REFERENCES');
    }
  });

  it('drops stale Web targets and leaves existing SSH monitor commands enabled', () => {
    const global = { ...defaultMonitorConfig(), modules: [{ ...newCommandMonitor(), name: 'Load', command: 'uptime' }] };
    const board = newDashboard('Status');
    board.sources = [{ ...newDashboardSource(), name: 'Load', command: 'uptime', connectionIds: ['a', 'ssh'] }];
    localStorage.setItem('r-shell-connections', JSON.stringify([conn('ssh')]));
    localStorage.setItem('r-shell-monitor-config', JSON.stringify({ version: 1, global, overrides: { a: global } }));
    localStorage.setItem('r-shell-dashboards', JSON.stringify({ version: 3, dashboards: [board] }));
    const before = readStorageImage();
    localStorage.setItem('r-shell-connections', JSON.stringify([conn('ssh'), local]));
    const records = captureConfig();
    expect(records['monitors/a']).toBeUndefined();
    expect(records[`dashboards/${board.id}`]).toMatchObject({ sources: [{ connectionIds: ['ssh'] }] });
    const after = buildStorageImage({ ...snapshot(records), version: 4 }, before, false);
    expect(JSON.parse(after['r-shell-monitor-config']!).global.modules[0].enabled).toBe(true);
  });
});

describe('shared credential sync projection', () => {
  const store = 'r-shell-shared-credentials';
  const account = { id: 'account-id', name: 'Fleet account', username: 'user', domain: 'corp', updatedAt: '2026-01-01', password: 'v1:device:sealed' };
  const vnc = { id: 'vnc-id', name: 'Screen', updatedAt: '2026-01-01', password: 'v1:device:screen' };
  const hop = { host: 'jump', port: 22, username: 'user', authMethod: 'password', credentialId: account.id };
  const connection = { ...conn(), credentialId: account.id, sudoCredentialId: account.id,
    proxyCredentialId: account.id, tunnelCredentialId: account.id, jumpHosts: [hop] };
  beforeEach(() => {
    localStorage.setItem(store, JSON.stringify([account, vnc]));
    localStorage.setItem('r-shell-connections', JSON.stringify([connection,
      { ...conn('vnc'), protocol: 'VNC', vncCredentialId: vnc.id }]));
    localStorage.setItem('r-shell-connection-profiles', JSON.stringify([{ ...conn('profile'), credentialId: account.id }]));
  });

  it('binds Mac logins to accounts and standard VNC to password-only entries in the same vault', () => {
    const mac = { ...conn('mac'), protocol: 'VNC', port: 5900, vncAuth: 'macos', credentialId: account.id };
    localStorage.setItem('r-shell-connections', JSON.stringify([mac, { ...conn('vnc'), protocol: 'VNC', vncCredentialId: vnc.id }]));
    const publicRecords = captureConfig();
    expect(publicRecords['connections/mac']).toMatchObject({ vncAuth: 'macos', askForPassword: true });
    expect(stable(publicRecords)).not.toContain(account.id);
    const records = captureConfig(undefined, true);
    localStorage.clear();
    const apply = () => buildStorageImage(snapshot(records, 5), readStorageImage(), true);
    const after = apply();
    expect(JSON.parse(after['r-shell-connections']!)).toMatchObject([
      { vncAuth: 'macos', credentialId: account.id }, { vncCredentialId: vnc.id },
    ]);
    expect(captureConfig(after, true)).toEqual(records);
    const original = records['credentials/connections/mac'];
    records['credentials/connections/mac'] = records['credentials/connections/vnc'];
    expect(apply).toThrow('SYNC_REFERENCES');
    records['credentials/connections/mac'] = original;
    records['credentials/connections/vnc'] = original;
    expect(apply).toThrow('SYNC_REFERENCES');
  });

  it.each([3, 4] as const)('transfers each account once and binds references to its authenticated owner in v%i', version => {
    const records = captureConfig(undefined, true);
    expect(stable(records).match(/v1:device:sealed/g)).toHaveLength(1);
    expect(records['credentials/connections/a']).toMatchObject({ values: {
      credentialId: account.id, sudoCredentialId: account.id, proxyCredentialId: account.id,
      tunnelCredentialId: account.id, jumpHosts: [{ credentialId: account.id }],
    } });
    expect(records['credentials/profiles/profile']).toEqual({ values: { credentialId: account.id } });
    expect(stable(records['connections/a'])).not.toContain(account.id);
    localStorage.clear();
    const after = buildStorageImage({ ...snapshot(records), version }, readStorageImage(), true);
    expect(JSON.parse(after[store]!)).toEqual([account, vnc]);
    const [target, screen] = JSON.parse(after['r-shell-connections']!);
    expect(target).toMatchObject({ credentialId: account.id, jumpHosts: [hop] });
    expect(screen.vncCredentialId).toBe(vnc.id);
    expect(screen.askForPassword).toBeUndefined();
    expect(target.askForPassword).toBeUndefined();
    expect(JSON.parse(after['r-shell-connection-profiles']!)[0].credentialId).toBe(account.id);
    expect(captureConfig(after, true)).toEqual(records);
  });

  it('preserves opted-out device bindings only on unchanged destinations and cannot authorize another local vault', () => {
    const records = captureConfig();
    for (const forbidden of [account.id, vnc.id, account.name, vnc.name, 'v1:']) expect(stable(records)).not.toContain(forbidden);
    const before = readStorageImage();
    const apply = () => buildStorageImage({ ...snapshot(records), version: 3 }, before, false);
    expect(apply()[store]).toEqual(before[store]);
    expect(JSON.parse(apply()['r-shell-connections']!)[0]).toMatchObject({ credentialId: account.id, jumpHosts: [hop] });
    (records['connections/a'] as Record<string, unknown>).host = 'different';
    const moved = JSON.parse(apply()['r-shell-connections']!)[0];
    expect(moved).toMatchObject({ askForPassword: true, proxyCredentialId: '?', tunnelCredentialId: '?', jumpHosts: [{ credentialId: '?' }] });
    expect(moved.credentialId).toBeUndefined();
    expect(moved.sudoCredentialId).toBeUndefined();
    (records['connections/a'] as Record<string, unknown>).proxyCredentialId = account.id;
    expect(apply).toThrow('SYNC_INVALID_DATA');
  });

  it.each([false, true])('projects current login names and retains unchanged local bindings (credential sync: %s)', include => {
    const forwardRules = [{ ruleId: 'proxy', startOnConnect: true }];
    localStorage.setItem('r-shell-connections', JSON.stringify([
      { ...connection, profileId: 'profile', forwardRules },
      { ...conn('desktop'), protocol: 'RDP', domain: 'old', credentialId: account.id },
    ]));
    localStorage.setItem(store, JSON.stringify([{ ...account, username: 'rotated', domain: 'new-domain', notes: 'private note' }, vnc]));
    const before = readStorageImage();
    localStorage.clear(); // capture and apply must both use the supplied image
    const records = captureConfig(before, include);
    expect(records['connections/a']).toMatchObject({
      username: 'rotated', proxyUsername: 'rotated', tunnelUsername: 'rotated', jumpHosts: [{ username: 'rotated' }],
    });
    expect(records['connections/desktop']).toMatchObject({ username: 'rotated', domain: 'new-domain' });
    expect(records['profiles/profile']).toMatchObject({ username: 'rotated' });
    const current = { ...snapshot(records), version: 3 as const };
    const applied = buildStorageImage(current, before, include);
    expect(JSON.parse(applied['r-shell-connections']!)[0]).toMatchObject({
      credentialId: account.id, proxyCredentialId: account.id, tunnelCredentialId: account.id,
      jumpHosts: [{ credentialId: account.id }], forwardRules,
    });
    expect(JSON.parse(applied['r-shell-connection-profiles']!)[0]).toMatchObject({ credentialId: account.id });
    expect(captureConfig(applied, include)).toEqual(records);
    if (!include) {
      for (const forbidden of [account.id, account.name, 'private note', 'v1:', 'sharedCredentials/', 'credentials/']) {
        expect(stable(records)).not.toContain(forbidden);
      }
      const other = buildStorageImage(current, readStorageImage(), false);
      expect(other[store]).toBeNull();
      const desktop = JSON.parse(other['r-shell-connections']!).find((c: { id: string }) => c.id === 'desktop');
      expect(desktop).toMatchObject({ username: 'rotated', domain: 'new-domain', askForPassword: true });
      expect(desktop.credentialId).toBeUndefined();
      (records['connections/a'] as Record<string, unknown>).port = 2222;
      const moved = JSON.parse(buildStorageImage(current, before, false)['r-shell-connections']!)[0];
      expect(moved.credentialId).toBeUndefined();
      expect(moved.forwardRules[0].startOnConnect).toBe(false);
    }
  });

  it('rejects corrupt local data, unsealed entries, dangling references and inline fallbacks', () => {
    const records = captureConfig(undefined, true);
    const apply = () => buildStorageImage({ ...snapshot(records), version: 3 }, readStorageImage(), true);
    const key = 'sharedCredentials/' + account.id;
    const saved = records[key];
    delete records[key];
    expect(apply).toThrow('SYNC_REFERENCES');
    records[key] = { name: 'Broken', username: 'user', updatedAt: 'now', values: { password: 'plain' } };
    expect(apply).toThrow('SYNC_LOCAL_SECRET');
    records[key] = saved;
    records['credentials/connections/a'] = { values: { credentialId: account.id, password: 'v1:n:stale' } };
    expect(apply).toThrow('SYNC_INVALID_DATA');
    localStorage.setItem(store, '{corrupt');
    expect(() => captureConfig(undefined, true)).toThrow('SYNC_LOCAL_SECRET');
    expect(() => captureConfig(undefined, false)).not.toThrow();
  });
});
