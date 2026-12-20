/**
 * Regression: a sealed secret that cannot be decrypted is an unavailable
 * credential, not a password.
 *
 * With a mismatched master key `credential_open` rejects and the sealed
 * `v1:<nonce>:<ciphertext>` string used to stay on the record. The connect
 * request then carried the ciphertext as the password (a 111-byte "password"
 * for a 12-character secret), the server rejected the first factor and the
 * user was told to "check your credentials" — advice that could never work.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const lifecycle = vi.hoisted(() => ({ invoke: vi.fn(), toast: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => lifecycle.invoke(...args),
}));

vi.mock('sonner', () => ({
  toast: { error: lifecycle.toast, success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import { openConnectionSecrets, UnreadableSecretError } from '../credential-crypto';
import { buildSftpConnectRequest, buildSshConnectRequest, unopenedCredentialFields } from '../ssh-connect-request';

const SEALED = 'v1:bm9uY2U=:Y2lwaGVydGV4dA==';

function sealedPasswordConnection(id: string) {
  return {
    id,
    name: `Server ${id}`,
    protocol: 'SSH',
    host: 'example.com',
    port: 22,
    username: 'root',
    authMethod: 'password',
    password: SEALED,
  };
}

beforeEach(() => {
  lifecycle.invoke.mockReset();
  lifecycle.toast.mockReset();
  lifecycle.invoke.mockImplementation((command: string) => {
    if (command === 'credential_open') return Promise.reject(new Error('invalid tag'));
    return Promise.resolve({});
  });
});

describe('openConnectionSecrets with an unreadable secret', () => {
  it('fails closed instead of keeping the ciphertext as a credential', async () => {
    const record: Record<string, unknown> = { ...sealedPasswordConnection('unreadable') };

    // The error carries the re-entry prompt, not a generic credentials message.
    await expect(openConnectionSecrets(record)).rejects.toThrow(/could not be decrypted/);
    await expect(openConnectionSecrets(record)).rejects.toBeInstanceOf(UnreadableSecretError);
    // The caller keeps its sealed value (no plaintext leak), but it is never
    // treated as usable: the rejection sends every connect flow to needs-input.
    expect(record.password).toBe(SEALED);
  });

  it('reports the failure to the user, naming the connection', async () => {
    await expect(openConnectionSecrets({ ...sealedPasswordConnection('reported') })).rejects.toThrow();

    expect(lifecycle.toast).toHaveBeenCalledWith(
      'A saved secret could not be decrypted. Enter the password again to connect.',
      { description: 'Server reported' },
    );
  });

  it('reports it once per connection, even when restore retries', async () => {
    await expect(openConnectionSecrets({ ...sealedPasswordConnection('retried') })).rejects.toThrow();
    await expect(openConnectionSecrets({ ...sealedPasswordConnection('retried') })).rejects.toThrow();

    expect(lifecycle.toast).toHaveBeenCalledTimes(1);
  });

  it('fails closed for an unreadable jump-host secret too', async () => {
    const record: Record<string, unknown> = {
      ...sealedPasswordConnection('hop'),
      jumpHosts: [{ host: 'jump', port: 22, username: 'ops', authMethod: 'password', password: SEALED }],
    };

    await expect(openConnectionSecrets(record)).rejects.toThrow(/could not be decrypted/);
  });

  it('names the connection, not the anonymous jump host, in a hop failure', async () => {
    const hop = { host: 'jump', port: 22, username: 'ops', authMethod: 'password', password: SEALED };
    for (const id of ['first', 'second']) {
      await expect(openConnectionSecrets({ ...sealedPasswordConnection(id), jumpHosts: [{ ...hop }] }))
        .rejects.toThrow(/could not be decrypted/);
    }

    // A hop has no id or name of its own: without the owner it would report
    // one nameless toast for every connection sharing it.
    expect(lifecycle.toast).toHaveBeenCalledTimes(2);
    expect(lifecycle.toast.mock.calls.map(([, options]) => options)).toEqual([
      { description: 'Server first' },
      { description: 'Server second' },
    ]);
  });

  it('stays silent during an unattended restore but still fails closed', async () => {
    const record: Record<string, unknown> = { ...sealedPasswordConnection('unattended') };

    await expect(openConnectionSecrets(record, { notify: false })).rejects.toThrow(/could not be decrypted/);
    expect(record.password).toBe(SEALED);
    expect(lifecycle.toast).not.toHaveBeenCalled();
  });

  it('fails closed for a VNC password that only exists in the legacy vncPassword field', async () => {
    // VNC is password-only and older records kept the secret in `vncPassword`
    // with `password` empty. Treating that field as unused would dial with no
    // password at all and the server would answer "check your credentials",
    // although the editor offers a password field the user can repair.
    const record: Record<string, unknown> = {
      id: 'vnc-legacy',
      name: 'Screen',
      protocol: 'VNC',
      host: 'example.com',
      port: 5900,
      username: '',
      authMethod: 'password',
      password: '',
      vncPassword: SEALED,
    };

    await expect(openConnectionSecrets(record)).rejects.toBeInstanceOf(UnreadableSecretError);
    expect(record.vncPassword).toBe(SEALED);
  });
});

describe('openConnectionSecrets with a secret this login does not send', () => {
  it('keeps a stale sealed password on a managed-key login instead of blocking it', async () => {
    // A password left behind when the account moved to a managed key. The
    // request sends no password for publickey auth and the dialog renders no
    // password field, so failing here would strand the connection.
    const record: Record<string, unknown> = {
      ...sealedPasswordConnection('managed-key'),
      authMethod: 'publickey',
      managedKeyId: 'SHA256:example',
      privateKeyPath: '',
      password: SEALED,
      passphrase: SEALED,
    };

    await expect(openConnectionSecrets(record)).resolves.toBeUndefined();
    // Left in storage form: it is not a credential and it is not a leak.
    expect(record.password).toBe(SEALED);
    expect(record.passphrase).toBe(SEALED);
    expect(lifecycle.toast).not.toHaveBeenCalled();
  });

  it('keeps a disabled tunnel’s secrets and a managed-key passphrase sealed', async () => {
    const record: Record<string, unknown> = {
      ...sealedPasswordConnection('tunnel'),
      password: 'opened-password',
      tunnelEnabled: false,
      tunnelPassword: SEALED,
      tunnelPassphrase: SEALED,
      tunnelManagedKeyId: 'SHA256:tunnel',
    };

    await expect(openConnectionSecrets(record)).resolves.toBeUndefined();
    expect(record.tunnelPassword).toBe(SEALED);
    expect(record.tunnelPassphrase).toBe(SEALED);
    expect(lifecycle.toast).not.toHaveBeenCalled();
  });

  it('still opens the credential the login does send', async () => {
    lifecycle.invoke.mockImplementation((command: string) => {
      if (command === 'credential_open') return Promise.resolve('opened-password');
      return Promise.resolve({});
    });
    const record: Record<string, unknown> = { ...sealedPasswordConnection('opened') };

    await expect(openConnectionSecrets(record)).resolves.toBeUndefined();
    expect(record.password).toBe('opened-password');
  });
});

describe('connect requests never carry sealed secrets', () => {
  it('strips an undecrypted password, passphrase and tunnel secret from the SSH request', () => {
    const request = buildSshConnectRequest('prod', {
      ...sealedPasswordConnection('request'),
      passphrase: SEALED,
      tunnelEnabled: true,
      tunnelHost: 'jump',
      tunnelPort: 22,
      tunnelUsername: 'ops',
      tunnelAuthMethod: 'password',
      tunnelPassword: SEALED,
      tunnelPassphrase: SEALED,
      jumpHosts: [{
        host: 'jump', port: 22, username: 'ops', authMethod: 'password',
        password: SEALED, passphrase: SEALED,
      }],
    });

    expect(JSON.stringify(request)).not.toContain('v1:');
    expect(request.password).toBeNull();
    expect(request.passphrase).toBeNull();
    expect(request.tunnel_password).toBeNull();
    expect(request.tunnel_passphrase).toBeNull();
    expect(request.jump_hosts?.[0]).not.toHaveProperty('password');
    expect(request.jump_hosts?.[0]).not.toHaveProperty('passphrase');
  });

  it('strips an undecrypted password from the SFTP request', () => {
    const request = buildSftpConnectRequest('sftp', {
      ...sealedPasswordConnection('sftp'),
      passphrase: SEALED,
      tunnelEnabled: true,
      tunnelHost: 'jump',
      tunnelPort: 22,
      tunnelUsername: 'ops',
      tunnelAuthMethod: 'password',
      tunnelPassword: SEALED,
    });

    expect(JSON.stringify(request)).not.toContain('v1:');
    expect(request.password).toBe('');
    expect(request.passphrase).toBeNull();
    expect(request.tunnel_password).toBeNull();
  });

  it('still sends a password that openConnectionSecrets returned', () => {
    const request = buildSshConnectRequest('prod', {
      ...sealedPasswordConnection('opened'),
      password: 'real-password',
    });
    expect(request.password).toBe('real-password');
  });
});

describe('unopenedCredentialFields', () => {
  it('reports only the credentials this login would send', () => {
    // Password auth: the password is the credential, so a sealed passphrase is
    // irrelevant and must not block the login.
    expect(unopenedCredentialFields({ ...sealedPasswordConnection('a'), passphrase: SEALED }))
      .toEqual(['password']);
    // Public-key auth uses the passphrase, not the password.
    expect(unopenedCredentialFields({
      ...sealedPasswordConnection('b'), authMethod: 'publickey', password: SEALED, passphrase: SEALED,
    })).toEqual(['passphrase']);
    // Keyboard-interactive asks the server for every factor: no local secret.
    expect(unopenedCredentialFields({
      ...sealedPasswordConnection('c'), authMethod: 'keyboard-interactive',
    })).toEqual([]);
  });

  it('flags sealed tunnel and jump-host secrets, and ignores a disabled tunnel', () => {
    const source = {
      ...sealedPasswordConnection('d'),
      tunnelEnabled: true,
      tunnelHost: 'jump',
      tunnelPort: 22,
      tunnelUsername: 'ops',
      tunnelAuthMethod: 'password',
      tunnelPassword: SEALED,
      jumpHosts: [{ host: 'jump', port: 22, username: 'ops', authMethod: 'password' as const, password: SEALED }],
    };
    expect(unopenedCredentialFields(source)).toEqual(['password', 'tunnelPassword', 'password']);
    expect(unopenedCredentialFields({ ...source, tunnelEnabled: false, password: 'opened' })).toEqual(['password']);
    expect(unopenedCredentialFields({ ...source, tunnelPassword: 'opened', jumpHosts: [], password: 'opened' }))
      .toEqual([]);
  });

  it('ignores passphrases the key store owns, on the target, the tunnel and a hop', () => {
    // A managed key keeps its passphrase in the keychain and the request sends
    // no file, so a sealed passphrase left from the previous key source cannot
    // block the login.
    expect(unopenedCredentialFields({
      ...sealedPasswordConnection('managed'),
      authMethod: 'publickey',
      managedKeyId: 'SHA256:target',
      passphrase: SEALED,
    })).toEqual([]);
    expect(unopenedCredentialFields({
      ...sealedPasswordConnection('managed-tunnel'),
      password: 'opened',
      tunnelEnabled: true,
      tunnelHost: 'jump',
      tunnelPort: 22,
      tunnelUsername: 'ops',
      tunnelAuthMethod: 'publickey',
      tunnelManagedKeyId: 'SHA256:tunnel',
      tunnelPassphrase: SEALED,
      jumpHosts: [{
        host: 'jump', port: 22, username: 'ops', authMethod: 'publickey' as const,
        managedKeyId: 'SHA256:tunnel', passphrase: SEALED,
      }],
    })).toEqual([]);
  });
});
