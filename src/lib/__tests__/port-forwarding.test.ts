import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forwardListenersOverlap, getForwards, initForwardStore, isLoopbackAddress, isValidBindAddress,
  refreshForwards, startForward, stopForward, type ForwardRun,
} from '../port-forwarding';

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), unlisten: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: ipc.listen }));

const proxy: ForwardRun = {
  runId: '1', ownerSessionId: 'host-dup-1', savedConnectionId: 'host',
  actualPort: 1080, activeStreams: 0, state: 'listening',
  rule: { ruleId: 'proxy', kind: 'dynamic', name: 'Proxy', bindAddress: '127.0.0.1', bindPort: 1080, startOnConnect: false },
};

describe('forwarding IPC', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    ipc.listen.mockResolvedValue(ipc.unlisten);
    ipc.invoke.mockResolvedValue([]);
    await refreshForwards();
    ipc.invoke.mockClear();
  });

  it('shares a single event listener, refreshes on remount and releases the subscription', async () => {
    ipc.invoke.mockResolvedValueOnce([proxy]);
    const appCleanup = initForwardStore();
    await vi.waitFor(() => expect(getForwards()).toEqual([proxy]));
    const panelCleanup = initForwardStore();
    await vi.waitFor(() => expect(getForwards()).toEqual([]));
    expect(ipc.listen).toHaveBeenCalledOnce();
    expect(ipc.listen).toHaveBeenCalledWith('forwards-changed', expect.any(Function));
    panelCleanup();
    expect(ipc.unlisten).not.toHaveBeenCalled();
    appCleanup();
    await vi.waitFor(() => expect(ipc.unlisten).toHaveBeenCalledOnce());
  });

  it('coalesces events during a pending snapshot without publishing stale runs', async () => {
    let complete!: (value: ForwardRun[]) => void;
    ipc.invoke.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const cleanup = initForwardStore();
    await vi.waitFor(() => expect(complete).toBeDefined());
    const event = ipc.listen.mock.calls[0][1];
    event();
    event();
    ipc.invoke.mockResolvedValueOnce([{ ...proxy, activeStreams: 3 }]);
    complete([proxy]);
    await vi.waitFor(() => expect(getForwards()[0]?.activeStreams).toBe(3));
    expect(ipc.invoke).toHaveBeenCalledTimes(2);
    cleanup();
  });

  it('keeps the live session separate from the saved rule and stops by generation', async () => {
    ipc.invoke.mockResolvedValueOnce(proxy).mockResolvedValueOnce([proxy]);
    expect(await startForward('host-dup-1', proxy.rule, 'host')).toEqual({ ok: true });
    expect(ipc.invoke).toHaveBeenCalledWith('start_forward', {
      sessionId: 'host-dup-1', savedConnectionId: 'host', rule: proxy.rule,
    });
    expect(getForwards()).toEqual([proxy]);
    expect(await stopForward('1')).toEqual({ ok: true });
    expect(ipc.invoke).toHaveBeenCalledWith('stop_forward', { runId: '1' });
    expect(getForwards()).toEqual([]);
  });

  it('recovers failed and unconfirmed rows even if a notification was lost', async () => {
    ipc.invoke.mockRejectedValueOnce('denied').mockResolvedValueOnce([{ ...proxy, state: 'failed' }]);
    expect(await startForward('host-dup-1', proxy.rule)).toEqual({ ok: false, error: 'denied' });
    expect(getForwards()[0].state).toBe('failed');
    ipc.invoke.mockRejectedValueOnce('timeout').mockResolvedValueOnce([{ ...proxy, state: 'releaseUnconfirmed' }]);
    expect(await stopForward('1')).toEqual({ ok: false, error: 'timeout' });
    expect(getForwards()[0].state).toBe('releaseUnconfirmed');
  });
});

it('recognizes strict IPv4 and IPv6 loopback literals and warns on non-loopback binds', () => {
  for (const ip of ['127.0.0.1', '127.0.0.2', '::1', '0:0:0:0:0:0:0:1']) expect(isLoopbackAddress(ip)).toBe(true);
  for (const ip of ['0.0.0.0', '::', '192.0.2.5', '2001:db8::1']) {
    expect(isValidBindAddress(ip)).toBe(true);
    expect(isLoopbackAddress(ip)).toBe(false);
  }
  for (const ip of ['127.1', '127.0.0.01', '0x7f.0.0.1', '127.1.1.256', 'localhost', '[::1]', '1::1::']) {
    expect(isValidBindAddress(ip)).toBe(false);
  }
});

it('checks equivalent addresses, wildcards and remote listener reservations before copying', () => {
  const listener = (address: string, kind: ForwardRun['rule']['kind'] = 'dynamic') =>
    ({ ...proxy.rule, bindAddress: address, kind });
  for (const [a, b] of [
    ['127.0.0.1', '::ffff:7f00:1'], ['::1', '0:0:0:0:0:0:0:1'],
    ['127.0.0.1', '0.0.0.0'], ['::', '192.0.2.1'], ['::', '2001:db8::1'],
  ]) {
    expect(forwardListenersOverlap(listener(a), listener(b, 'local'))).toBe(true);
    expect(forwardListenersOverlap(listener(b), listener(a))).toBe(true);
  }
  expect(forwardListenersOverlap(listener('127.0.0.1'), listener('127.0.0.2'))).toBe(false);
  expect(forwardListenersOverlap(listener('0.0.0.0'), listener('::1'))).toBe(false);
  expect(forwardListenersOverlap(listener('127.0.0.1', 'remote'), listener('::1', 'remote'))).toBe(true);
  expect(forwardListenersOverlap(listener('::1', 'local'), listener('::1', 'remote'))).toBe(false);
});
