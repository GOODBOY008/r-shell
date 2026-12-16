import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConnectionStorageManager as store, connectionHasCredentials,
  connectionRestoresUnattended, resetStorageCorruptionForTests,
} from '../connection-storage';
import { normalizeWebConnection, parseWebUrl, webConnectionFields, webOrigin } from '../web-connection';

const web = () => ({
  ...webConnectionFields('https://PVE.lan:8006/nodes?mode=compact#console'),
  name: 'Proxmox VE', folder: 'All Connections/Work', tags: ['lab'], favorite: true,
});

describe('direct Web destinations', () => {
  it.each([
    ['https://PVE.lan:8006/nodes?mode=compact#console', 'pve.lan', 8006],
    [' HTTP://[2001:db8::1]/ ', '[2001:db8::1]', 80],
    ['https://例子.测试/', 'xn--fsqu00a.xn--0zwm56d', 443],
  ] as const)('projects %s into list fields', (input, host, port) => {
    expect(webConnectionFields(input)).toMatchObject({ host, port, username: '', protocol: 'WEB' });
  });

  it.each([
    '', 'pve:8006', '//pve.lan', 'https:host', 'https:///node', 'https://', 'http://example.test:0',
    'https://a:65536', 'https://evil\\@example.org', 'https://pve.lan/a b', 'http://a/\nfoo',
    'https://u:p@pve.lan', 'http://@pve.lan', 'ftp://pve.lan', 'javascript:alert(0)',
    'mailto:a@example.org', 'file:///etc/hosts', 'data:text/html,hi',
    'https://a/?%74oken=secret', 'https://a/?x=1&X-Amz-Signature=secret',
    'https://a/#access_token=secret', 'https://a/#/login?code=secret',
  ])('rejects unsafe input without echoing it (%#)', input => {
    expect(() => parseWebUrl(input)).toThrow(/^Invalid web address$/);
  });

  it('derives the endpoint from the URL without leaking the deep link in the list', () => {
    const entry = normalizeWebConnection({ ...web(), host: 'other', port: 22 });
    expect(entry.host).toBe('pve.lan');
    expect(entry.port).toBe(8006);
    expect(entry.web.url).toBe('https://pve.lan:8006/nodes?mode=compact#console');
    expect(webOrigin(entry)).toBe('https://pve.lan:8006');
  });

  it.each([
    { web: undefined }, { web: { url: 'https://other/', route: { kind: 'ssh' } } },
    { web: { ...web().web, token: 'secret' } }, { username: 'root' }, { authMethod: 'auto' },
    { password: 'secret' }, { proxyCredentialId: 'local' }, { profileId: 'local' },
    { jumpHosts: [] }, { forwardRules: [] }, { favorite: 'false' }, { tags: [1] },
  ])('rejects incompatible connection fields (%#)', data => {
    expect(() => normalizeWebConnection({ ...web(), ...data })).toThrow();
  });
});

describe('Web storage and connections-only backups', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStorageCorruptionForTests();
    store.initialize();
  });

  it('keeps tree, favorite and recent metadata without granting session behavior', () => {
    const saved = store.saveConnection(web());
    expect(connectionHasCredentials({ ...saved, password: 'stale' })).toBe(false);
    expect(connectionRestoresUnattended(saved)).toBe(false);
    expect(store.getFavorites()).toEqual([saved]);
    expect(store.getRecentConnections()).toEqual([]);
    const tree = store.buildConnectionTree();
    const work = tree[0].children?.find(c => c.name === 'Work');
    expect(work?.children?.[0]).toMatchObject({ protocol: 'WEB', webOrigin: 'https://pve.lan:8006' });
    expect(JSON.stringify(tree)).not.toContain('compact');
    store.updateLastConnected(saved.id);
    expect(store.getRecentConnections()[0].id).toBe(saved.id);
    const copy = store.saveConnection({ ...store.getConnection(saved.id)!, name: 'Copy' });
    expect(copy.id).not.toBe(saved.id);
    expect(copy.lastConnected).toBeUndefined();
    store.updateConnection(saved.id, webConnectionFields('https://other.lan'));
    expect(store.getConnection(saved.id)).toMatchObject({ host: 'other.lan', port: 443 });
    expect(store.getRecentConnections()).toEqual([]);
  });

  it('keeps the old envelope for normal connections and gives imported Web entries a new identity', () => {
    expect(JSON.parse(store.exportConnections()).connections).toEqual([]);
    const saved = store.saveConnection(web());
    store.updateLastConnected(saved.id);
    const archive = store.exportConnections();
    expect(JSON.parse(archive).version).toBe(4);
    expect(archive).not.toContain('lastConnected');
    expect(JSON.parse(archive).connections).toBeUndefined();
    expect(store.importConnections(archive)).toBe(1);
    const [restored] = store.getConnections();
    expect(restored).toMatchObject(web());
    expect(restored.id).not.toBe(saved.id);
    expect(restored.lastConnected).toBeUndefined();
  });

  it('does not turn a malformed Web entry into a valid one when reading it', () => {
    const saved = store.saveConnection(web());
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...saved, username: 'root' }]));
    expect(() => normalizeWebConnection(store.getConnection(saved.id)!)).toThrow();
    expect(() => store.exportConnections()).toThrow();
  });

  it('rejects stale session saves, malformed routes and legacy Web imports before changing storage', () => {
    const saved = store.saveConnection(web());
    const prev = store.exportConnections();
    const invalid = JSON.parse(prev);
    invalid.configuration.connections[0].web.route.kind = 'ssh';
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => store.saveConnectionWithId(saved.id, { ...web(), protocol: 'SSH', web: undefined })).toThrow();
      expect(() => store.updateConnection(saved.id, { protocol: 'SSH', web: undefined })).toThrow();
      expect(() => store.importConnections(JSON.stringify({ connections: [saved] }))).toThrow();
      expect(() => store.importConnections(JSON.stringify(invalid))).toThrow();
      invalid.configuration.connections[0] = { ...saved, folderId: 'sync-only' };
      expect(() => store.importConnections(JSON.stringify(invalid))).toThrow();
      const session = { protocol: 'SSH', jumpHosts: [saved] };
      expect(() => store.importConnections(JSON.stringify({ connections: [session] }))).toThrow();
      expect(() => store.importConnections(prev, true, new Map([[saved.id, { password: 'x' }]]))).toThrow();
      expect(store.exportConnections()).toBe(prev);
    } finally { log.mockRestore(); }
  });
});
