import { describe, expect, it } from 'vitest';
import { allowsBackgroundLogin } from '../login-policy';
import { sshExtendedOptions } from '../ssh-options';

const hop = { host: 'gw', port: 22, username: 'ops', authMethod: 'password' as const };
describe('background SSH login policy', () => {
  it('separates terminal capabilities from explicit login policy', () => {
    expect(allowsBackgroundLogin({ terminalOnly: true })).toBe(false);
    expect(allowsBackgroundLogin({ terminalOnly: true, loginPolicy: 'auto' })).toBe(true);
    expect(allowsBackgroundLogin({ loginPolicy: 'manual' })).toBe(false);
    expect(allowsBackgroundLogin({ authMethod: 'keyboard-interactive', loginPolicy: 'auto' })).toBe(false);
    for (const protocol of ['SFTP', 'RDP', 'VNC', 'FTP']) {
      expect(allowsBackgroundLogin({ protocol, terminalOnly: true, loginPolicy: 'manual' })).toBe(true);
    }
  });
  it('honors each hop, preferring ordered hops even when the chain is empty', () => {
    const route = sshExtendedOptions({ loginPolicy: 'auto', jumpHosts: [hop, { ...hop, loginPolicy: 'manual' }] });
    expect(allowsBackgroundLogin(route)).toBe(false);
    expect(allowsBackgroundLogin({ ...route, protocol: 'SFTP' })).toBe(false);
    expect(allowsBackgroundLogin({ ...route, protocol: 'FTP' })).toBe(true);
    const legacy = { tunnelEnabled: true, tunnelLoginPolicy: 'manual' as const };
    expect(allowsBackgroundLogin(legacy)).toBe(false);
    expect(allowsBackgroundLogin({ ...legacy, jumpHosts: [] })).toBe(true);
  });
});
