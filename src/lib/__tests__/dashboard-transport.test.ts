import { QUICK_CONNECT_EVENT } from '../app-events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dashboardTransport } from '../dashboard-transport';
import { openConnectionSecrets } from '../credential-crypto';
import { sshConnect } from '../ssh-connect';
import { cancelSshConnect } from '../ssh-auth-flow';
import type { ConnectionData } from '../connection-storage';

vi.mock('../credential-crypto', () => ({ openConnectionSecrets: vi.fn(), isSealed: () => true, SECRET_FIELDS: [] }));
vi.mock('../ssh-connect', () => ({ sshConnect: vi.fn() }));
vi.mock('../ssh-auth-flow', () => ({ cancelSshConnect: vi.fn(), sshRouteTimeoutMs: () => 30_000 }));
vi.mock('../i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));
const profile: ConnectionData = { id: 'saved', name: 'Docker', host: 'localhost', port: 22, username: 'test', protocol: 'SSH', authMethod: 'password', password: 'v1:sealed:secret', createdAt: '' };

beforeEach(() => {
  vi.clearAllMocks(); vi.useFakeTimers();
  vi.mocked(openConnectionSecrets).mockImplementation(async connection => { connection.password = 'opened'; });
  vi.mocked(sshConnect).mockResolvedValue({ success: true });
});
afterEach(() => vi.useRealTimers());

describe('dashboard SSH transport', () => {
  it('decrypts a private copy and uses a runtime identity with noninteractive automatic auth', async () => {
    await dashboardTransport.connect(profile, 'runtime', false);
    expect(sshConnect).toHaveBeenCalledWith(expect.objectContaining({ connection_id: 'runtime', password: 'opened', reuse_existing: true }), { interactive: false });
    expect(profile.password).toBe('v1:sealed:secret');
  });
  it('distinguishes shared account changes, pauses on missing vault data and honors prompt-only connections', async () => {
    const linked = { ...profile, password: undefined, credentialId: 'first' };
    expect(dashboardTransport.fingerprint(linked)).not.toBe(dashboardTransport.fingerprint({ ...linked, credentialId: 'second' }));
    vi.mocked(openConnectionSecrets).mockRejectedValueOnce(new Error('locked'));
    expect(await dashboardTransport.connect(linked, 'broken', false)).toMatchObject({ needsInput: true });
    expect(await dashboardTransport.connect({ ...profile, askForPassword: true }, 'ask', false)).toMatchObject({ needsInput: true });
    expect(sshConnect).not.toHaveBeenCalled();
  });
  it.each<Partial<ConnectionData>>([
    { loginPolicy: 'manual' },
    { authMethod: 'keyboard-interactive' },
    { jumpHosts: [{ host: 'jump', port: 22, username: 'test', authMethod: 'keyboard-interactive' }] },
    { tunnelEnabled: true, tunnelHost: 'jump', tunnelUsername: 'test', tunnelAuthMethod: 'keyboard-interactive' },
  ])('waits for manual retry on a keyboard-interactive route', async route => {
    const saved = { ...profile, ...route };
    const requested = vi.fn();
    window.addEventListener(QUICK_CONNECT_EVENT, requested);
    vi.mocked(sshConnect).mockResolvedValue({ success: false, needs_input: true });
    expect(await dashboardTransport.connect(saved, 'auto', false)).toMatchObject({ success: false, needsInput: true });
    expect(requested).not.toHaveBeenCalled();
    expect(await dashboardTransport.connect(saved, 'manual', true)).toMatchObject({ needsInput: true });
    expect(requested).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ detail: { connectionId: 'saved' } }));
    vi.mocked(sshConnect).mockResolvedValueOnce({ success: true });
    expect(await dashboardTransport.connect(saved, 'after-login', false, true)).toEqual({ success: true });
    expect(requested).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sshConnect).mock.calls).toHaveLength(3);
    for (const [request, options] of vi.mocked(sshConnect).mock.calls) {
      expect(request).toMatchObject({ reuse_existing: true, reuse_only: true });
      expect(options).toEqual({ interactive: false });
    }
    window.removeEventListener(QUICK_CONNECT_EVENT, requested);
  });
  it('does not retry network loss after the server may have sent a code', async () => {
    vi.mocked(sshConnect).mockResolvedValueOnce({ success: false, authentication_started: true, error: 'Connection reset' });
    expect(await dashboardTransport.connect(profile, 'lost', false)).toMatchObject({ needsInput: true });
    expect(sshConnect).toHaveBeenCalledTimes(1);
  });
  it('pauses after a native MFA challenge regardless of the server error text', async () => {
    vi.mocked(sshConnect).mockResolvedValueOnce({ success: false, needs_input: true, error: '继续验证' });
    expect(await dashboardTransport.connect(profile, 'auto', false)).toMatchObject({ success: false, needsInput: true });
    expect(sshConnect).toHaveBeenCalledWith(expect.anything(), { interactive: false });
  });
  it('does not read credentials or request a login for a terminal-only profile', async () => {
    expect(await dashboardTransport.connect({ ...profile, terminalOnly: true }, 'manual', true)).toMatchObject({ success: false });
    expect(openConnectionSecrets).not.toHaveBeenCalled();
    expect(sshConnect).not.toHaveBeenCalled();
  });
  it('does not start SSH when cancelled while decrypting credentials', async () => {
    let finish!: () => void;
    vi.mocked(openConnectionSecrets).mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const attempt = dashboardTransport.connect(profile, 'decrypting', false);
    dashboardTransport.cancelConnect('decrypting'); finish();
    expect(await attempt).toMatchObject({ success: false });
    expect(sshConnect).not.toHaveBeenCalled();
    expect(cancelSshConnect).toHaveBeenCalledWith('decrypting');
  });
  it('cancels a stalled route and clears its deadline after success', async () => {
    vi.mocked(sshConnect).mockImplementationOnce(() => new Promise(() => {}));
    const stalled = dashboardTransport.connect(profile, 'stalled', false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await stalled).toMatchObject({ success: false, error: 'dashboard.connectTimeout' });
    expect(cancelSshConnect).toHaveBeenCalledWith('stalled');
    vi.mocked(cancelSshConnect).mockClear();
    await dashboardTransport.connect(profile, 'quick', false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cancelSshConnect).not.toHaveBeenCalled();
  });
  it('keeps a cancelled explicit auth decision pending user action instead of retrying automatically', async () => {
    vi.mocked(sshConnect).mockResolvedValue({ success: false, cancelled: true, error: 'cancelled' });
    expect(await dashboardTransport.connect(profile, 'manual', true)).toMatchObject({ success: false, needsInput: true });
    expect(sshConnect).toHaveBeenCalledWith(expect.objectContaining({ reuse_only: true }), { interactive: false });
  });
  it('cancels the manual lease lookup before a late result can open a terminal', async () => {
    let finish!: (result: { success: boolean; cancelled: boolean }) => void;
    vi.mocked(sshConnect).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const attempt = dashboardTransport.connect(profile, 'unlock', true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(cancelSshConnect).not.toHaveBeenCalled();
    dashboardTransport.cancelConnect('unlock');
    finish({ success: false, cancelled: true });
    expect(await attempt).toMatchObject({ needsInput: true });
    expect(cancelSshConnect).toHaveBeenCalledWith('unlock');
  });
});
