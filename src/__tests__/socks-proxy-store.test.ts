import { act } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initSocksProxyStore,
  savedProxiesFor,
  SOCKS_PROXY_STATE_KEY,
  socksProxyId,
  type SocksProxyInfo,
} from '../lib/socks-proxy-store';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: mocks.listen,
}));

type ChangeHandler = (event: { payload: SocksProxyInfo[] }) => void;
// Keep every registered listener. A test resets modules to simulate a fresh
// boot, which adds a second store's listener; replacing the single handler
// would leave the original store's subscribers unreachable.
const changeHandlers = new Set<ChangeHandler>();

function pushList(list: SocksProxyInfo[]) {
  act(() => {
    changeHandlers.forEach(handler => handler({ payload: list }));
  });
}

function proxy(overrides: Partial<SocksProxyInfo> = {}): SocksProxyInfo {
  return {
    proxy_id: 'socks-tab-1:1080',
    connection_id: 'tab-1',
    bind_address: '127.0.0.1',
    bind_port: 1080,
    ...overrides,
  };
}

describe('socks-proxy-store persistence', () => {
  beforeEach(async () => {
    localStorage.removeItem(SOCKS_PROXY_STATE_KEY);
    mocks.invoke.mockReset();
    mocks.listen.mockReset().mockImplementation(async (_event, handler) => {
      const registered = handler as ChangeHandler;
      changeHandlers.add(registered);
      return () => {
        changeHandlers.delete(registered);
      };
    });
    mocks.invoke.mockResolvedValue([]);
    await initSocksProxyStore();
  });

  it('persists exactly on change events, including the empty list', () => {
    pushList([proxy()]);
    expect(JSON.parse(localStorage.getItem(SOCKS_PROXY_STATE_KEY)!)).toHaveLength(1);

    pushList([]);
    expect(JSON.parse(localStorage.getItem(SOCKS_PROXY_STATE_KEY)!)).toHaveLength(0);
  });

  it('does not persist the initial backend fetch (restore data survives boot)', async () => {
    localStorage.setItem(
      SOCKS_PROXY_STATE_KEY,
      JSON.stringify([{ connection_id: 'tab-1', bind_address: '127.0.0.1', bind_port: 1080 }]),
    );
    // Fresh store init with a backend reporting no proxies must NOT wipe the
    // saved list before session restore has read it. initSocksProxyStore is
    // already memoized, so reset modules to simulate a fresh boot.
    vi.resetModules();
    const fresh = await import('../lib/socks-proxy-store');
    await fresh.initSocksProxyStore();
    expect(JSON.parse(localStorage.getItem(SOCKS_PROXY_STATE_KEY)!)).toHaveLength(1);
    expect(fresh.savedProxiesFor('tab-1')).toEqual([
      { connection_id: 'tab-1', bind_address: '127.0.0.1', bind_port: 1080 },
    ]);
  });

  it('uses a stable proxy id per connection and port', () => {
    expect(socksProxyId('tab-1', 1080)).toBe('socks-tab-1:1080');
    expect(socksProxyId('tab-1', 1080)).toBe(socksProxyId('tab-1', 1080));
  });

  it('savedProxiesFor ignores malformed saved data', () => {
    localStorage.setItem(SOCKS_PROXY_STATE_KEY, 'not-json');
    expect(savedProxiesFor('tab-1')).toEqual([]);
  });
});
