import { describe, expect, it } from 'vitest';
import { connectionHasCredentials, connectionRestoresUnattended, type ConnectionData } from '../connection-storage';

function makeConnection(overrides: Partial<ConnectionData> = {}): ConnectionData {
  return {
    id: 'conn-1',
    name: 'Test',
    host: 'example.com',
    port: 22,
    username: 'user',
    protocol: 'SSH',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('connectionHasCredentials', () => {
  describe('SSH', () => {
    it('password auth requires a stored password', () => {
      expect(connectionHasCredentials(makeConnection({ authMethod: 'password' }))).toBe(false);
      expect(connectionHasCredentials(makeConnection({ authMethod: 'password', password: 'secret' }))).toBe(true);
    });

    // Regression for issue #122: hosts that allow passwordless login store a
    // blank password, which used to be treated as "no credentials" and blocked
    // connecting entirely.
    it('treats a blank password as a valid credential (passwordless hosts)', () => {
      expect(connectionHasCredentials(makeConnection({ authMethod: 'password', password: '' }))).toBe(true);
    });

    // An *absent* password FIELD (undefined/null in hand-edited or imported
    // rows) is unconfigured, not "blank password": buildSshConnectRequest
    // would serialize it to null and the backend would reject it outright.
    it('treats an absent password field as unconfigured', () => {
      expect(connectionHasCredentials(makeConnection({ authMethod: 'password', password: undefined }))).toBe(false);
      // Hand-edited or imported rows can also carry an explicit null.
      expect(connectionHasCredentials(makeConnection({ authMethod: 'password', password: null as unknown as string }))).toBe(false);
    });

    it('publickey auth works without a saved key path (backend falls back to default key)', () => {
      expect(connectionHasCredentials(makeConnection({ authMethod: 'publickey' }))).toBe(true);
    });

    it('keyboard-interactive needs no stored secret (every factor is asked at connect time)', () => {
      expect(connectionHasCredentials(makeConnection({ authMethod: 'keyboard-interactive' }))).toBe(true);
    });

    it('defaults to password auth when authMethod is missing', () => {
      expect(connectionHasCredentials(makeConnection({ authMethod: undefined }))).toBe(false);
      expect(connectionHasCredentials(makeConnection({ authMethod: undefined, password: 'secret' }))).toBe(true);
    });
  });

  describe('SFTP', () => {
    it('anonymous auth is always credential-complete', () => {
      expect(connectionHasCredentials(makeConnection({ protocol: 'SFTP', authMethod: 'anonymous' }))).toBe(true);
    });

    it('password auth requires a stored password', () => {
      expect(connectionHasCredentials(makeConnection({ protocol: 'SFTP', authMethod: 'password' }))).toBe(false);
      expect(connectionHasCredentials(makeConnection({ protocol: 'SFTP', authMethod: 'password', password: 'secret' }))).toBe(true);
    });

    it('publickey auth works without a saved key path', () => {
      expect(connectionHasCredentials(makeConnection({ protocol: 'SFTP', authMethod: 'publickey' }))).toBe(true);
    });
  });

  describe('FTP', () => {
    it('anonymous auth is always credential-complete', () => {
      expect(connectionHasCredentials(makeConnection({ protocol: 'FTP', authMethod: 'anonymous' }))).toBe(true);
    });

    it('password auth requires a stored password', () => {
      expect(connectionHasCredentials(makeConnection({ protocol: 'FTP', authMethod: 'password' }))).toBe(false);
      expect(connectionHasCredentials(makeConnection({ protocol: 'FTP', authMethod: 'password', password: 'secret' }))).toBe(true);
    });
  });

  describe('Desktop protocols', () => {
    it('requires account credentials to restore Mac Screen Sharing without user interaction', () => {
      const mac = makeConnection({ protocol: 'VNC', vncAuth: 'macos' });
      expect(connectionHasCredentials(mac)).toBe(false);
      expect(connectionHasCredentials({ ...mac, username: ' ', password: 'secret' })).toBe(false);
      expect(connectionHasCredentials({ ...mac, vncCredentialId: 'vnc-password' })).toBe(false);
      expect(connectionRestoresUnattended({ ...mac, credentialId: 'account' })).toBe(true);
      const saved = { ...mac, password: 'v1:nonce:' + 'x'.repeat(128) };
      expect(connectionRestoresUnattended(saved)).toBe(true);
      expect(connectionRestoresUnattended({ ...saved, askForPassword: true })).toBe(false);
    });

    it('RDP and VNC connect without stored credentials (remote host shows its own login)', () => {
      expect(connectionHasCredentials(makeConnection({ protocol: 'RDP' }))).toBe(true);
      expect(connectionHasCredentials(makeConnection({ protocol: 'VNC' }))).toBe(true);
      expect(connectionHasCredentials(makeConnection({ protocol: 'RDP', authMethod: 'password' }))).toBe(true);
    });
  });
});

describe('connectionRestoresUnattended', () => {
  it.each(['Telnet', 'Raw', 'Serial'])('ignores old SSH login prompts and jump hosts for %s', protocol => {
    const stream = makeConnection({
      protocol, username: '', askForPassword: true,
      jumpHosts: [{ host: 'gateway', port: 22, username: 'user', authMethod: 'keyboard-interactive' }],
    });
    expect(connectionHasCredentials(stream)).toBe(true);
    expect(connectionRestoresUnattended(stream)).toBe(true);
  });

  it('restores password and key logins that need nothing typed', () => {
    expect(connectionRestoresUnattended(makeConnection({ authMethod: 'password', password: 'secret' }))).toBe(true);
    expect(connectionRestoresUnattended(makeConnection({ authMethod: 'publickey' }))).toBe(true);
  });

  it('leaves keyboard-interactive logins to the placeholder (the code must be typed)', () => {
    expect(connectionRestoresUnattended(makeConnection({ authMethod: 'keyboard-interactive' }))).toBe(false);
  });

  it('leaves a menu gateway to the placeholder even when the first factor is a stored password', () => {
    // A gateway verifies the password, then asks for a one-time code it has
    // usually already sent. Dialing it at startup would text a code to nobody
    // and still end on a placeholder, so only an explicit Connect runs it.
    const gateway = makeConnection({ authMethod: 'password', password: 'secret', terminalOnly: true });
    expect(connectionHasCredentials(gateway)).toBe(true);
    expect(connectionRestoresUnattended(gateway)).toBe(false);
    // The same profile without the gateway marker still restores on its own.
    expect(connectionRestoresUnattended({ ...gateway, terminalOnly: false })).toBe(true);
  });

  it('defers a key-authenticated target when its route requires an interactive jump login', () => {
    const target = makeConnection({ authMethod: 'publickey' });
    const legacy = { ...target, tunnelEnabled: true, tunnelAuthMethod: 'keyboard-interactive' as const };
    expect(connectionRestoresUnattended(legacy)).toBe(false);
    expect(connectionRestoresUnattended({ ...legacy, tunnelEnabled: false })).toBe(true);
    // An explicit ordered route takes precedence over the legacy tunnel fields.
    expect(connectionRestoresUnattended({ ...legacy, jumpHosts: [] })).toBe(true);
    expect(connectionRestoresUnattended({
      ...target, jumpHosts: [
        { host: 'outer', port: 22, username: 'ops', authMethod: 'auto' },
        { host: 'inner', port: 22, username: 'ops', authMethod: 'keyboard-interactive' },
      ],
    })).toBe(false);
  });

  it('leaves records without credentials to the placeholder', () => {
    expect(connectionRestoresUnattended(makeConnection({ authMethod: 'password' }))).toBe(false);
  });
});
