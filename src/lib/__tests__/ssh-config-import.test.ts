import { beforeEach, describe, expect, it } from 'vitest';
import {
  compareSshImport,
  importSnapshot,
  mergeSshImport,
  SshImportPolicyReview,
  type SshImportEntry,
  type SshImportPreview,
} from '../ssh-config-import';
import { ConnectionStorageManager } from '../connection-storage';
import { withoutSecrets } from '../credential-crypto';
import { toConnectionConfig } from '../connection-config';
import { forwardingRouteKey } from '../ssh-route';
import { buildSftpConnectRequest, buildSshConnectRequest } from '../ssh-connect-request';

const entry = (alias = 'prod'): SshImportEntry => ({
  alias,
  importable: true,
  diagnostics: [],
  config: {
    host: '192.0.2.1',
    port: 22,
    username: 'app',
    authMethod: 'auto',
    identityFiles: ['/keys/app'],
    identityAgent: 'none',
    identitiesOnly: true,
    connectTimeout: 35,
    compression: false,
    keepAlive: true,
    keepAliveInterval: 30,
    serverAliveCountMax: 4,
    jumpHosts: [
      {
        host: 'bastion',
        port: 2222,
        username: 'admin',
        authMethod: 'auto',
        identityFiles: ['/keys/jump'],
      },
    ],
  },
});
const preview = (...entries: SshImportEntry[]): SshImportPreview => ({
  sourcePath: '/home/me/.ssh/config',
  entries,
  diagnostics: [],
});
const initial = () =>
  mergeSshImport([], preview(entry()), [{ alias: 'prod' }], 'All Connections/Work');

describe('OpenSSH import merge', () => {
  beforeEach(() => localStorage.clear());
  it('keeps the local agent preference out of snapshots and scopes it to each SSH/SFTP signer', () => {
    const [saved] = initial();
    saved.preferAgentRsaSha512 = true;
    saved.jumpHosts![0].preferAgentRsaSha512 = true;
    const incoming = entry();
    incoming.config.jumpHosts[0].connectTimeout = 12;
    incoming.config.jumpHosts.push({ ...incoming.config.jumpHosts[0], host: 'inner' });
    const [next] = mergeSshImport([saved], preview(incoming), [{ alias: 'prod' }], 'All Connections');
    expect(JSON.stringify(next.sshConfigSource)).not.toContain('preferAgentRsaSha512');
    const config = toConnectionConfig(next);
    config.identityAgent = undefined;
    for (const build of [buildSshConnectRequest, buildSftpConnectRequest]) {
      const request = build('ssh', config);
      expect(request.prefer_agent_rsa_sha512).toBe(true);
      expect(request.jump_hosts?.map(h => h.preferAgentRsaSha512)).toEqual([true, undefined]);
    }
  });

  it('keeps a family constraint on the gateway through save, SSH/SFTP, reimport and removal', () => {
    const incoming = entry();
    const apply = () => ConnectionStorageManager.importSshConfig(
      preview(incoming), [{ alias: 'prod' }], 'All Connections'
    );
    const routes = new Set<string>();
    for (const family of ['inet', 'inet6', undefined] as const) {
      incoming.config.jumpHosts[0].addressFamily = family;
      apply();
      const saved = ConnectionStorageManager.getConnections()[0];
      routes.add(forwardingRouteKey(saved));
      expect(saved.sshConfigSource?.snapshot.jumpHosts[0].addressFamily).toBe(family);
      expect(compareSshImport(preview().sourcePath, incoming, [saved]).status).toBe('unchanged');
      const config = toConnectionConfig(saved);
      for (const request of [buildSshConnectRequest('ssh', config), buildSftpConnectRequest('sftp', config)]) {
        expect(request.jump_hosts?.[0].addressFamily).toBe(family);
        expect(request).not.toHaveProperty('addressFamily');
      }
    }
    expect(routes.size).toBe(3);
  });

  it('retains a local IP version when a reimport conflicts with the edited jump chain', () => {
    const [saved] = initial();
    saved.jumpHosts![0].addressFamily = 'inet6';
    saved.jumpHosts![0].credentialId = 'v6-gateway';
    saved.loginPolicy = 'auto';
    const incoming = entry();
    incoming.config.jumpHosts[0].addressFamily = 'inet';
    const source = preview(incoming);
    expect(compareSshImport(source.sourcePath, incoming, [saved]).status).toBe('conflict');
    const [kept] = mergeSshImport([saved], source, [{ alias: 'prod' }], 'All Connections');
    expect(kept.jumpHosts![0].addressFamily).toBe('inet6');
    expect(kept.jumpHosts![0].credentialId).toBe('v6-gateway');
    expect(kept.loginPolicy).toBe('auto');
    const [changed] = mergeSshImport([saved], source, [{ alias: 'prod', useSource: ['jumpHosts'] }], 'All Connections');
    expect(changed.jumpHosts![0].addressFamily).toBe('inet');
    expect(changed.jumpHosts![0].credentialId).toBeUndefined();
    expect(changed.loginPolicy).toBeUndefined();
  });

  it('requires a new forwarding opt-in when an imported alias changes destination', () => {
    const rules = [{ ruleId: 'proxy', name: 'Proxy', kind: 'dynamic' as const, bindAddress: '127.0.0.1', bindPort: 1080, startOnConnect: true }];
    const saved = [{ ...initial()[0], forwardRules: rules }];
    const incoming = entry();
    incoming.config.host = 'new-host';
    const result = mergeSshImport(saved, preview(incoming), [{ alias: 'prod' }], 'All Connections');
    expect(result[0].forwardRules).toEqual([{ ...rules[0], startOnConnect: false }]);
    expect(saved[0].forwardRules[0].startOnConnect).toBe(true);
  });
  it('keeps matching jump credentials but never sends an existing shared login to a retargeted alias', () => {
    const saved = initial();
    saved[0].authMethod = 'password';
    saved[0].credentialId = 'fleet';
    saved[0].sudoCredentialId = 'admin';
    saved[0].jumpHosts![0].credentialId = 'bastion';
    const incoming = entry();
    incoming.config.host = 'replacement';
    incoming.config.jumpHosts[0].compression = true;
    const [updated] = mergeSshImport(saved, preview(incoming), [{ alias: 'prod' }], 'All Connections');
    expect(updated.credentialId).toBeUndefined();
    expect(updated.sudoCredentialId).toBeUndefined();
    expect(updated.askForPassword).toBe(true);
    expect(updated.jumpHosts![0].credentialId).toBe('bastion');
  });
  it('keeps policies for unchanged account paths only and never copies them into source snapshots', () => {
    const saved = initial();
    saved[0].loginPolicy = 'auto';
    saved[0].jumpHosts![0].loginPolicy = 'manual';
    const incoming = entry();
    incoming.config.jumpHosts[0].compression = true;
    incoming.config.loginPolicy = 'manual';
    incoming.config.jumpHosts[0].loginPolicy = 'auto';
    const update = () => mergeSshImport(saved, preview(incoming), [{ alias: 'prod' }], 'All Connections')[0];
    const tuned = update();
    expect(tuned.loginPolicy).toBe('auto');
    expect(tuned.jumpHosts![0].loginPolicy).toBe('manual');
    expect(JSON.stringify(tuned.sshConfigSource)).not.toContain('loginPolicy');
    incoming.config.username = 'replacement';
    expect(update().loginPolicy).toBeUndefined();
    expect(update().jumpHosts![0].loginPolicy).toBe('manual');
  });

  it('does not move auto to a different upstream path even when the final host is unchanged', () => {
    const saved = initial();
    saved[0].loginPolicy = 'auto';
    saved[0].jumpHosts![0].loginPolicy = 'auto';
    const incoming = entry();
    incoming.config.jumpHosts.unshift({ host: 'outer', username: 'ops', port: 22, authMethod: 'auto' });
    const [updated] = mergeSshImport(saved, preview(incoming), [{ alias: 'prod' }], 'All Connections');
    expect(updated.loginPolicy).toBeUndefined();
    expect(updated.jumpHosts!.map(hop => hop.loginPolicy)).toEqual([undefined, undefined]);
  });

  it('distinguishes repeated visits to the same jump account', () => {
    const repeated = entry();
    repeated.config.jumpHosts.push({ ...repeated.config.jumpHosts[0] });
    const saved = mergeSshImport([], preview(repeated), [{ alias: 'prod' }], 'All Connections');
    saved[0].jumpHosts![0].loginPolicy = 'auto';
    saved[0].jumpHosts![1].loginPolicy = 'manual';
    repeated.config.jumpHosts[1].compression = true;
    const [updated] = mergeSshImport(saved, preview(repeated), [{ alias: 'prod' }], 'All Connections');
    expect(updated.jumpHosts!.map(hop => hop.loginPolicy)).toEqual(['auto', 'manual']);
  });

  it('carries a matching legacy tunnel restriction into an ordered jump', () => {
    const saved = initial();
    delete saved[0].jumpHosts;
    Object.assign(saved[0], { tunnelEnabled: true, tunnelHost: 'bastion', tunnelPort: 2222,
      tunnelUsername: 'admin', tunnelAuthMethod: 'password', tunnelLoginPolicy: 'manual' });
    const incoming = entry();
    incoming.config.jumpHosts[0].authMethod = 'password';
    const [updated] = mergeSshImport(saved, preview(incoming), [{ alias: 'prod', useSource: ['jumpHosts'] }], 'All Connections');
    expect(updated.jumpHosts![0].loginPolicy).toBe('manual');
    expect(updated.tunnelLoginPolicy).toBeUndefined();
    expect(updated.tunnelEnabled).toBe(false);
  });

  it('requires a new decision for removed manual hops, changed choices or changed accounts', () => {
    const saved = initial();
    saved[0].jumpHosts![0].loginPolicy = 'manual';
    saved[0].jumpHosts![0].password = 'v1:nonce:secret';
    saved[0].jumpHosts![0].compression = true; // makes this a conflict
    const before = JSON.stringify(saved);
    localStorage.setItem('r-shell-connections', before);
    const incoming = entry();
    incoming.config.jumpHosts = [];
    const source = preview(entry('new'), incoming);
    const importRows = (loginConsent?: string) => ConnectionStorageManager.importSshConfig(source, [
      { alias: 'prod', useSource: ['jumpHosts'], loginConsent }, { alias: 'new', loginConsent },
    ], 'All Connections');
    expect(mergeSshImport(saved, source, [{ alias: 'prod' }], 'All Connections')[0].jumpHosts![0].loginPolicy).toBe('manual');
    let decision: SshImportPolicyReview | undefined;
    try { importRows(); } catch (error) {
      if (error instanceof SshImportPolicyReview) decision = error;
      else throw error;
    }
    expect(decision?.changes).toMatchObject([{ endpoint: 'admin@bastion:2222', effect: 'removed' }]);
    expect(JSON.stringify(decision)).not.toContain('secret');
    const loginConsent = decision!.consent;
    expect(() => ConnectionStorageManager.importSshConfig(source, [
      { alias: 'prod', useSource: ['jumpHosts', 'port'], loginConsent },
    ], 'All Connections')).toThrow(SshImportPolicyReview);
    incoming.config.username = 'other';
    expect(() => importRows(loginConsent)).toThrow(SshImportPolicyReview);
    expect(localStorage.getItem('r-shell-connections')).toBe(before);
    incoming.config.username = 'app';
    expect(importRows(loginConsent)).toBe(2);
    expect(ConnectionStorageManager.getConnections()[0].jumpHosts).toEqual([]);
  });

  it('keeps aliases on the same endpoint distinct and embeds unselected jump hosts', () => {
    const result = mergeSshImport(
      [],
      preview(entry(), entry('admin')),
      [{ alias: 'prod' }, { alias: 'admin' }],
      'All Connections'
    );
    expect(result).toHaveLength(2);
    expect(result[0].id).not.toBe(result[1].id);
    expect(result[0].jumpHosts).toHaveLength(1);
    expect(result[0].sshConfigSource?.alias).toBe('prod');
  });
  it('is idempotent and matches by canonical source + alias instead of IP', () => {
    const saved = initial();
    expect(mergeSshImport(saved, preview(entry()), [{ alias: 'prod' }], 'All Connections')).toEqual(
      saved
    );
    expect(
      mergeSshImport(
        saved,
        { ...preview(entry()), sourcePath: '/another/config' },
        [{ alias: 'prod' }],
        'All Connections'
      )
    ).toHaveLength(2);
  });
  it('applies non-conflicting source changes and preserves local metadata and credentials', () => {
    const saved = initial();
    Object.assign(saved[0], {
      name: 'Production',
      folder: 'Local',
      notes: 'Keep me',
      favorite: true,
      sortOrder: 7,
      password: 'v1:n:c',
      host: 'local-edit',
    });
    const incoming = entry();
    incoming.config.port = 2222;
    const result = mergeSshImport(saved, preview(incoming), [{ alias: 'prod' }], 'Other');
    expect(result[0]).toMatchObject({
      ...saved[0],
      port: 2222,
      sshConfigSource: { path: '/home/me/.ssh/config', alias: 'prod', snapshot: incoming.config },
    });
  });
  it('defaults conflicts to local and accepts source values only for chosen fields', () => {
    const saved = initial();
    saved[0].host = 'local';
    saved[0].port = 2200;
    const incoming = entry();
    incoming.config.host = 'source';
    incoming.config.port = 2201;
    const comparison = compareSshImport(preview().sourcePath, incoming, saved);
    expect(comparison.status).toBe('conflict');
    expect(comparison.changes.map((c) => c.conflict)).toEqual([true, true]);
    const result = mergeSshImport(
      saved,
      preview(incoming),
      [{ alias: 'prod', useSource: ['port'] }],
      'All Connections'
    );
    expect(result[0]).toMatchObject({ host: 'local', port: 2201, id: saved[0].id });
    expect(compareSshImport(preview().sourcePath, incoming, result).status).toBe('unchanged');
  });
  it('does not delete hosts removed from the source', () => {
    const saved = initial();
    expect(mergeSshImport(saved, preview(), [], 'All Connections')).toEqual(saved);
  });
  it('preserves sealed jump credentials while excluding all credentials from snapshots and exports', () => {
    const saved = initial();
    saved[0].jumpHosts![0].password = 'v1:nonce:secret';
    const incoming = entry();
    incoming.config.jumpHosts[0].connectTimeout = 50;
    const result = mergeSshImport(saved, preview(incoming), [{ alias: 'prod' }], 'All Connections');
    expect(result[0].jumpHosts![0].password).toBe('v1:nonce:secret');
    expect(JSON.stringify(result[0].sshConfigSource)).not.toContain('secret');
    incoming.config.password = 'never';
    incoming.config.jumpHosts[0].passphrase = 'never';
    expect(JSON.stringify(importSnapshot(incoming.config))).not.toContain('never');
    expect(JSON.stringify(withoutSecrets(result))).not.toContain('v1:');
  });
  it('rejects unconvertible hosts and ambiguous bindings without changing input', () => {
    const saved = initial();
    const old = JSON.stringify(saved);
    const blocked = entry();
    blocked.importable = false;
    expect(() =>
      mergeSshImport(saved, preview(blocked), [{ alias: 'prod' }], 'All Connections')
    ).toThrow();
    expect(() =>
      mergeSshImport(
        [...saved, { ...saved[0], id: 'duplicate' }],
        preview(entry()),
        [{ alias: 'prod' }],
        'All Connections'
      )
    ).toThrow();
    expect(JSON.stringify(saved)).toBe(old);
  });
  it('refuses writes when either store is corrupt', () => {
    const corrupt = '{broken';
    localStorage.setItem('r-shell-connections', corrupt);
    expect(() =>
      ConnectionStorageManager.importSshConfig(
        preview(entry()),
        [{ alias: 'prod' }],
        'All Connections'
      )
    ).toThrow();
    expect(localStorage.getItem('r-shell-connections')).toBe(corrupt);
  });
  it('persists once and retains all import options through editing and SSH/SFTP request building', () => {
    ConnectionStorageManager.getFolders();
    const incoming = entry();
    incoming.config.requireKnownHostKey = true;
    incoming.config.jumpHosts[0].requireKnownHostKey = true;
    ConnectionStorageManager.importSshConfig(
      preview(incoming),
      [{ alias: 'prod' }],
      'All Connections'
    );
    const saved = ConnectionStorageManager.getConnections()[0];
    const config = toConnectionConfig(saved);
    for (const request of [
      buildSshConnectRequest('tab', config),
      buildSftpConnectRequest('tab', config),
    ]) {
      expect(request).toMatchObject({
        auth_method: 'auto',
        identity_files: ['/keys/app'],
        identity_agent: 'none',
        identities_only: true,
        require_known_host_key: true,
        connect_timeout: 35,
        jump_hosts: incoming.config.jumpHosts,
      });
    }
    expect(saved.sshConfigSource?.snapshot).toMatchObject({
      requireKnownHostKey: true,
      jumpHosts: [{ requireKnownHostKey: true }],
    });
  });
});
