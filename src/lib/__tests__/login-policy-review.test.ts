import { describe, it, expect } from 'vitest';
import { importLoginPolicyChanges, loginPolicyRelaxations } from '../login-policy-review';

const target = { id: 'id', protocol: 'SSH', host: 'app', port: 22, username: 'ops', name: 'Production' };
const gate = { host: 'gate', port: 22, username: 'me', loginPolicy: 'manual' as const };
const route = { ...target, jumpHosts: [gate] };

describe('login policy review', () => {
  it('identifies each removed manual account even if another hop still requires manual login', () => {
    const before = { ...route, loginPolicy: 'manual', password: 'secret', jumpHosts: [gate, gate] };
    const changes = loginPolicyRelaxations(before, route);
    expect(changes).toMatchObject([
      { endpoint: 'ops@app:22', effect: 'default', backgroundAllowed: false },
      { endpoint: 'me@gate:22', effect: 'removed', backgroundAllowed: false },
    ]);
    expect(JSON.stringify(changes)).not.toContain('secret');
    expect(loginPolicyRelaxations(route, { ...target, jumpHosts: [{ ...gate, username: 'different' }] })).toHaveLength(1);
    expect(loginPolicyRelaxations(route, { ...target, jumpHosts: [{ ...gate, loginPolicy: 'auto' }] }))
      .toMatchObject([{ effect: 'auto', backgroundAllowed: true }]);
  });

  it('compares a legacy tunnel and reordered jumps by identity', () => {
    const old = { ...target, tunnelEnabled: true, tunnelHost: gate.host, tunnelUsername: gate.username, tunnelLoginPolicy: 'manual' };
    const two = { ...target, jumpHosts: [{ ...gate, host: 'outer' }, gate] };
    expect(loginPolicyRelaxations(old, two)).toEqual([]);
    expect(loginPolicyRelaxations(two, { ...target, jumpHosts: [...two.jumpHosts].reverse() })).toEqual([]);
    expect(loginPolicyRelaxations(old, { ...old, jumpHosts: [] })).toMatchObject([{ effect: 'removed' }]);
  });

  it('includes implicit manual routes and excludes stale terminal flags on non-SSH protocols', () => {
    expect(loginPolicyRelaxations({ ...target, terminalOnly: true }, target)).toHaveLength(1);
    expect(loginPolicyRelaxations({ ...target, authMethod: 'keyboard-interactive' }, target)).toHaveLength(1);
    expect(loginPolicyRelaxations({ ...target, protocol: 'VNC', terminalOnly: true }, target)).toEqual([]);
    expect(loginPolicyRelaxations({ ...route, protocol: 'SFTP' }, target)).toHaveLength(1);
  });

  it('reviews replaced rows, copied targets and omissions but allows unrelated merges', () => {
    expect(importLoginPolicyChanges([route], [{ ...target, id: 'copy' }], true)).toHaveLength(1);
    expect(importLoginPolicyChanges([route], [{ ...target, id: 'other', host: 'elsewhere' }], true)).toEqual([]);
    expect(importLoginPolicyChanges([route], [], false)).toHaveLength(1);
  });
});
