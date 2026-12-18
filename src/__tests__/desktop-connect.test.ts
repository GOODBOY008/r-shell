import { beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../locales/en.json';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), info: vi.fn(), error: vi.fn(), dismiss: vi.fn() }));
vi.mock('@tauri-apps/api/core', async () => {
  const { ChannelStub } = await import('./helpers/tauri-channel-stub');
  return { invoke: mocks.invoke, Channel: ChannelStub };
});
vi.mock('../lib/notifications', () => ({ notify: { info: mocks.info, error: mocks.error } }));
vi.mock('sonner', () => ({ toast: { dismiss: mocks.dismiss } }));
vi.mock('../lib/i18n', () => ({ default: { t: (key: string) => key } }));

import { buildDesktopConnectRequest, desktopConnect } from '../lib/desktop-connect';
import { ChannelStub } from './helpers/tauri-channel-stub';

const args = {
  connectionId: 'vm-tab',
  request: { host: '192.168.64.2', port: 3389, protocol: 'rdp', username: 'user', password: 'secret', domain: null,
    resolution: 'fit', desktop_scale_factor: 100, color_depth: 24 },
};

function pendingConnect() {
  let resolve!: (value: { width: number; height: number }) => void;
  let reject!: (error: unknown) => void;
  mocks.invoke.mockReturnValueOnce(new Promise((res, rej) => { resolve = res; reject = rej; }));
  const result = desktopConnect(args);
  const channel = mocks.invoke.mock.calls[0][1].onProgress as ChannelStub<string>;
  return { result, channel, resolve, reject };
}

describe('desktop connection permission UX', () => {
  beforeEach(() => vi.clearAllMocks());

  it('continues the same connection after Allow and clears its waiting notice', async () => {
    const { result, channel, resolve } = pendingConnect();
    channel.onmessage?.('waiting_for_network');
    channel.onmessage?.('waiting_for_network');
    expect(mocks.info).toHaveBeenCalledTimes(1);
    expect(mocks.info.mock.calls[0][1]).toMatchObject({ duration: Infinity, description: 'desktopConnect.permissionHint' });
    channel.onmessage?.('tcp_connected');
    resolve({ width: 1280, height: 720 });
    await expect(result).resolves.toEqual({ width: 1280, height: 720 });
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke.mock.calls[0][1]).toMatchObject(args);
    expect(mocks.dismiss).toHaveBeenCalledTimes(1);
    channel.onmessage?.('waiting_for_network');
    expect(mocks.info).toHaveBeenCalledTimes(1);
  });

  it('offers recovery guidance and retains the route error after bounded retries', async () => {
    const { result, channel, reject } = pendingConnect();
    channel.onmessage?.('waiting_for_network');
    reject('RDP TCP connect failed: [macos-local-network] No route to host (os error 65)');
    await expect(result).rejects.toThrow('desktopConnect.networkUnavailable\nRDP TCP connect failed: No route to host (os error 65)');
    expect(mocks.dismiss).toHaveBeenCalledWith('desktop-connect-vm-tab');
    expect(en.desktopConnect.networkUnavailable).toContain('Local Network');
    expect(en.desktopConnect.networkUnavailable).toContain('VPN');
  });

  it.each(['wrong password', 'certificate changed', 'connection refused'])('preserves %s without retrying or showing privacy guidance', async (error) => {
    mocks.invoke.mockRejectedValueOnce(error);
    await expect(desktopConnect(args)).rejects.toThrow(error);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.info).not.toHaveBeenCalled();
  });

  it('cancels only this connection and clears the notice when the backend stops', async () => {
    const { result, channel, reject } = pendingConnect();
    channel.onmessage?.('waiting_for_network');
    mocks.invoke.mockResolvedValueOnce(undefined);
    mocks.info.mock.calls[0][1].action.onClick();
    expect(mocks.invoke).toHaveBeenLastCalledWith('desktop_disconnect', { connectionId: 'vm-tab' });
    reject('[desktop-connect-cancelled]');
    await expect(result).rejects.toThrow('desktopConnect.cancelled');
    expect(mocks.dismiss).toHaveBeenCalledTimes(1);
  });

  it('sends configured VNC proxy routing and credentials to the backend', async () => {
    const request = buildDesktopConnectRequest({
      protocol: 'VNC', host: 'vnc.internal', port: 0, username: '',
      proxyType: 'socks5', proxyHost: 'proxy.local', proxyPort: 1080,
      proxyUsername: 'proxy-user', proxyPassword: 'proxy-pass',
    });
    mocks.invoke.mockResolvedValueOnce({ width: 800, height: 600 });
    await desktopConnect({ connectionId: 'vnc-tab', request });

    expect(mocks.invoke).toHaveBeenCalledWith('desktop_connect', expect.objectContaining({
      connectionId: 'vnc-tab',
      request: expect.objectContaining({
        protocol: 'vnc', host: 'vnc.internal', port: 5900,
        proxy_type: 'socks5', proxy_host: 'proxy.local', proxy_port: 1080,
        proxy_username: 'proxy-user', proxy_password: 'proxy-pass',
      }),
    }));
  });

  it('only sends a Mac account in explicit macOS mode and keeps the original password bytes', () => {
    const source = {
      protocol: 'VNC', host: 'mac.local', port: 0, username: 'alex', password: ' 密码 length > 8 ',
      domain: 'old-domain', vncColorDepth: '16', proxyType: 'http' as const, proxyHost: 'proxy', proxyPort: 8000,
    };
    const legacy = buildDesktopConnectRequest(source);
    expect(legacy).toMatchObject({ username: '', domain: null });
    expect(legacy).not.toHaveProperty('vnc_auth');
    expect(buildDesktopConnectRequest({ ...source, vncAuth: 'macos' })).toMatchObject({
      protocol: 'vnc', vnc_auth: 'macos', username: 'alex', password: source.password, domain: null,
      port: 5900, color_depth: 16, proxy_type: 'http', proxy_host: 'proxy',
    });
    expect(() => buildDesktopConnectRequest({ ...source, vncAuth: 'unknown' as 'macos' }))
      .toThrow('desktopConnect.macosUnsupported');
  });

  it('checks account fields by UTF-8 byte length without truncating credentials', () => {
    const source = { protocol: 'VNC', vncAuth: 'macos' as const, host: 'mac', port: 5900,
      username: 'a'.repeat(63), password: '密'.repeat(21) };
    expect(buildDesktopConnectRequest(source)).toMatchObject({ username: source.username, password: source.password });
    for (const invalid of [{ username: ' ' }, { username: 'a'.repeat(64) }, { password: '' },
      { password: source.password + 'a' }, { password: 'nul\0byte' }]) {
      expect(() => buildDesktopConnectRequest({ ...source, ...invalid })).toThrow('connectionDialog.vnc.macosCredentials');
    }
  });

  it.each([
    ['required', 'desktopConnect.macosRequired'],
    ['unsupported', 'desktopConnect.macosUnsupported'],
    ['rejected', 'desktopConnect.macosRejected'],
    ['credentials', 'connectionDialog.vnc.macosCredentials'],
  ])('localizes the %s error without retrying or echoing remote details', async (code, key) => {
    mocks.invoke.mockRejectedValueOnce('[vnc-macos-' + code + '] sensitive details');
    const request = { ...args.request, protocol: 'vnc' };
    await expect(desktopConnect({ ...args, request })).rejects.toMatchObject({ message: key });
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps legacy VNC connections direct and excludes proxy credentials from RDP', () => {
    const source = { host: 'localhost', port: 0, username: '' };
    expect(buildDesktopConnectRequest({ ...source, protocol: 'VNC' })).toMatchObject({
      proxy_type: 'none', proxy_host: null, proxy_password: null,
    });
    expect(buildDesktopConnectRequest({
      ...source, protocol: 'RDP', proxyType: 'http', proxyHost: 'proxy.local', proxyPassword: 'proxy-pass',
    })).not.toHaveProperty('proxy_password');
  });

  it('only requests RDP clipboard redirection after explicit opt-in', () => {
    const source = { host: 'localhost', port: 0, username: '', protocol: 'RDP' };
    expect(buildDesktopConnectRequest(source).clipboard_enabled).toBe(false);
    expect(buildDesktopConnectRequest({ ...source, rdpClipboard: false }).clipboard_enabled).toBe(false);
    expect(buildDesktopConnectRequest({ ...source, rdpClipboard: true }).clipboard_enabled).toBe(true);
    expect(buildDesktopConnectRequest({ ...source, protocol: 'VNC', rdpClipboard: true })).not.toHaveProperty('clipboard_enabled');
  });

  it('only requests audio playback for opted-in RDP connections, independently of clipboard sharing', () => {
    const source = { host: 'localhost', port: 0, username: '', protocol: 'RDP' };
    expect(buildDesktopConnectRequest(source).audio_enabled).toBe(false);
    expect(buildDesktopConnectRequest({ ...source, rdpAudio: false, rdpClipboard: true }).audio_enabled).toBe(false);
    expect(buildDesktopConnectRequest({ ...source, rdpAudio: true })).toMatchObject({ audio_enabled: true, clipboard_enabled: false });
    expect(buildDesktopConnectRequest({ ...source, protocol: 'VNC', rdpAudio: true })).not.toHaveProperty('audio_enabled');
  });
});
