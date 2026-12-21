import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { CREDENTIALS_KEY } from '../credential-links';
import { openConnectionSecrets, UnreadableSecretError } from '../credential-crypto';
import { buildSshConnectRequest } from '../ssh-connect-request';
import { loginProfile, revisionIsCurrent, watchLoginRevisions } from '../login-revision';
import type { ConnectionData } from '../connection-storage';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const profile = { id: 'a', name: 'host', host: 'target', username: 'me', port: 22, protocol: 'SSH',
  authMethod: 'password', password: 'v1:abc:xyz', createdAt: '' } as const;
const hop = { host: 'gateway', username: 'ops', port: 22, authMethod: 'password', password: 'v1:abc:gateway' } as const;
let stop: (() => void) | undefined;
beforeEach(() => {
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('__TAURI_INTERNALS__', {});
});
afterEach(() => {
  stop?.(); stop = undefined;
  vi.unstubAllGlobals();
  localStorage.removeItem(CREDENTIALS_KEY);
});

describe('SSH credential provenance', () => {
  it('rejects unprepared saved credentials on the plain IPC path', () => {
    expect(() => buildSshConnectRequest('run', profile)).toThrow();
    expect(() => buildSshConnectRequest('run', { ...profile, password: '', jumpHosts: [hop] })).toThrow();
  });
  it('sends sealed fields through the native vault only, dropping inactive credentials', async () => {
    const source = { ...profile, proxyType: 'http', proxyPassword: 'v1:abc:unused', tunnelEnabled: true,
      tunnelPassword: 'v1:abc:unused', jumpHosts: [{ ...hop }, { ...hop, host: 'second', authMethod: 'publickey' as const,
        passphrase: 'v1:abc:phrase' }] };
    await openConnectionSecrets(source, { native: true });
    const request = buildSshConnectRequest('run', source);
    expect(request.sealed_secrets).toEqual({ password: profile.password, 'password.0': hop.password,
      'passphrase.1': 'v1:abc:phrase' });
    const { sealed_secrets: _sealed, ...args } = request;
    expect(JSON.stringify(args)).not.toContain('v1:');
    expect(invoke).not.toHaveBeenCalled();
    expect(source.password).toBe(profile.password);
    expect(hop.password).toBe('v1:abc:gateway');
  });
  it('distinguishes typed values resembling a stored credential from ciphertext in another field', async () => {
    const source = { ...profile, jumpHosts: [{ ...hop }, { ...hop, host: 'next' }] };
    await openConnectionSecrets(source, { native: true, typed: ['password'], typedHops: [{ password: true }] });
    const request = buildSshConnectRequest('run', source);
    expect(request.password).toEqual(profile.password);
    expect(request.jump_hosts?.[0].password).toEqual(hop.password);
    expect(request.sealed_secrets).toEqual({ 'password.1': hop.password });
  });
  it('uses the shared username with the shared sealed credential, never an old inline password', async () => {
    localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([{ id: 'shared', name: 'shared', username: 'actual',
      password: 'v1:shared:pass', updatedAt: '1' }]));
    const source = { ...profile, credentialId: 'shared', password: 'stale' };
    await openConnectionSecrets(source, { native: true, typed: true });
    expect(buildSshConnectRequest('run', source)).toMatchObject({
      username: 'actual', password: null, sealed_secrets: { password: 'v1:shared:pass' },
    });
  });
  it('does not partially mutate an unreadable route in the browser fallback', async () => {
    const source = { ...profile, jumpHosts: [{ ...hop }] };
    vi.mocked(invoke).mockResolvedValueOnce('opened').mockRejectedValueOnce(new Error('locked'));
    await expect(openConnectionSecrets(source)).rejects.toBeInstanceOf(UnreadableSecretError);
    expect(source.jumpHosts[0].password).toBe(hop.password);
    expect(source.password).toBe(profile.password);
  });
});

describe('native login revisions', () => {
  it('revokes only affected profiles, including in-flight resolution and shared password rotation', async () => {
    const rows: ConnectionData[] = [{ ...profile, credentialId: 'account' }, { ...profile, id: 'other' }];
    const account = { id: 'account', name: 'team', username: 'ops', password: 'v1:a:old', updatedAt: '1' };
    localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([account]));
    stop = watchLoginRevisions(() => rows);
    const copy = { ...rows[0] };
    const before = loginProfile(rows[0]);
    const other = loginProfile(rows[1]);
    const opening = openConnectionSecrets(copy, { native: true });
    rows[0].lastConnected = 'now';
    window.dispatchEvent(new Event('rshell-connections-changed'));
    expect(invoke).not.toHaveBeenCalled();
    localStorage.setItem(CREDENTIALS_KEY, JSON.stringify([{ ...account, password: 'v1:a:new' }]));
    window.dispatchEvent(new Event('rshell-shared-credentials-changed'));
    await opening;
    expect(loginProfile(copy)).toEqual(before);
    expect(await revisionIsCurrent('a', before.login_revision)).toBe(false);
    const rotated = loginProfile(rows[0]);
    expect(await revisionIsCurrent('a', rotated.login_revision)).toBe(true);
    rows[0].loginPolicy = 'manual';
    window.dispatchEvent(new Event('rshell-connections-changed'));
    expect(await revisionIsCurrent('a', rotated.login_revision)).toBe(false);
    expect(await revisionIsCurrent('a', loginProfile(rows[0]).login_revision)).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith('ssh_invalidate_login_policy',
      { savedConnectionId: 'a', revision: loginProfile(rows[0]).login_revision });
    expect(loginProfile(rows[1])).toEqual(other);
    expect(await revisionIsCurrent('other', other.login_revision)).toBe(true);
  });
});
