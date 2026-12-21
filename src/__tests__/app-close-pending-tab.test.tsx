/**
 * Regression test for: closing a pending tab while its SSH connect is still
 * in flight resurfaces the connection long after the user abandoned it.
 *
 * Reproduction (reported against a down host): open a connection from the
 * sidebar, close the tab while the connect is pending (the welcome page
 * shows), and ~30 s later — when the connect finally fails on its timeout —
 * an error toast pops and the connection config dialog opens on its own.
 *
 * Root cause (App.tsx handleConnectionConnect): the SSH branch awaited
 * `sshConnect` and then unconditionally toasted the failure and reopened the
 * connection dialog, without noticing the tab had been removed while the
 * promise was pending (the running closure only sees its render-time state).
 * Closing the tab also never cancelled the backend connect, so the attempt
 * lingered until its own timeout.
 *
 * Fix: closing a pending terminal tab invokes `ssh_cancel_connect`, and the
 * post-await branches check the exact attempt — a connect
 * that settles for a removed tab stays silent (failure) or tears the
 * orphaned backend session back down (success racing the cancel).
 *
 * This test renders the real App shell (mocked TerminalGroupProvider running
 * the real reducer, seeded empty so the sidebar flow really ADD_TABs) and
 * drives the sidebar connect → close-tab → late-failure sequence.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, act } from '@testing-library/react';
import type { TerminalCallbacks } from '../lib/terminal-callbacks-context';
import type { TerminalGroupState, TerminalTab } from '../lib/terminal-group-types';
import App from '../App';

// ─────────────────────────────────────────────────────────────────────────────
// Shared mocks
// ─────────────────────────────────────────────────────────────────────────────

const lifecycle = vi.hoisted(() => ({
  invoke: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
  stateHistory: [] as TerminalGroupState[],
  dialogOpenLog: [] as boolean[],
  eventHandlers: new Map<string, (event: { payload?: unknown }) => void>(),
  callbacks: {} as TerminalCallbacks,
}));

// Assigned in beforeEach; the mocked provider reads it at render time.
let mockState: TerminalGroupState;

function makeMockState(): TerminalGroupState {
  return {
    groups: { 'group-1': { id: 'group-1', tabs: [], activeTabId: null } },
    activeGroupId: 'group-1',
    gridLayout: { type: 'leaf', groupId: 'group-1' },
    nextGroupId: 2,
    tabToGroupMap: {},
  };
}

// TerminalGroupProvider mock: runs the REAL reducer seeded with an empty
// group, so the sidebar connect flow exercises the real ADD_TAB /
// REMOVE_TAB transitions.
vi.mock('../lib/terminal-group-context', async () => {
  const ReactModule = await import('react');
  const { terminalGroupReducer } = await import('../lib/terminal-group-reducer');

  const Ctx = ReactModule.createContext<unknown>(null);

  return {
    TerminalGroupProvider: ({ children }: { children: React.ReactNode }) => {
      const [state, dispatch] = ReactModule.useReducer(terminalGroupReducer, mockState);
      lifecycle.stateHistory.push(state);
      const activeGroup = state.groups[state.activeGroupId] ?? null;
      const activeTab =
        activeGroup?.tabs.find(t => t.id === activeGroup.activeTabId) ?? null;
      const activeConnection = activeTab
        ? {
            connectionId: activeTab.id,
            name: activeTab.name,
            protocol: activeTab.protocol ?? '',
            host: activeTab.host,
            username: activeTab.username,
            status: activeTab.connectionStatus,
          }
        : null;
      const value = ReactModule.useMemo(
        () => ({ state, dispatch, activeGroup, activeTab, activeConnection }),
        [state],
      );
      return ReactModule.createElement(Ctx.Provider, { value }, children);
    },
    useTerminalGroups: () => ReactModule.useContext(Ctx),
  };
});

// Capture the callbacks App hands down (onCloseTab etc.) so tests can invoke
// them directly — the same objects the real tab bar would call.
vi.mock('../lib/terminal-callbacks-context', async () => {
  const ReactModule = await import('react');
  return {
    TerminalCallbacksProvider: ({ value, children }: { value: TerminalCallbacks; children: React.ReactNode }) => {
      lifecycle.callbacks = value;
      return ReactModule.createElement(ReactModule.Fragment, null, children);
    },
    useTerminalCallbacks: () => lifecycle.callbacks,
  };
});

// Sidebar stub: a button that starts the sidebar connect flow for the seeded
// saved connection — the entry into handleConnectionConnect.
vi.mock('../components/connection-manager', async () => {
  const ReactModule = await import('react');
  return {
    ConnectionManager: (props: {
      onConnectionConnect?: (connection: {
        id: string;
        name: string;
        type: 'connection';
        protocol?: string;
        host?: string;
        port?: number;
        username?: string;
      }) => void;
    }) =>
      ReactModule.createElement(
        'button',
        {
          'data-testid': 'trigger-sidebar-connect',
          onClick: () =>
            props.onConnectionConnect?.({
              id: 'conn-x',
              name: 'Down Host',
              type: 'connection',
              protocol: 'SSH',
              host: '192.0.2.1',
              port: 22,
              username: 'root',
            }),
        },
        'connect',
      ),
  };
});

// Record the dialog's open prop so "reopened on its own" is assertable.
vi.mock('../components/connection-dialog', async () => {
  const ReactModule = await import('react');
  return {
    ConnectionDialog: (props: { open?: boolean }) => {
      lifecycle.dialogOpenLog.push(!!props.open);
      return ReactModule.createElement('div');
    },
  };
});

vi.mock('../components/pty-terminal', async () => {
  const ReactModule = await import('react');
  return {
    PtyTerminal: ({ connectionId }: { connectionId: string }) =>
      ReactModule.createElement('div', { 'data-testid': `pty-${connectionId}` }),
  };
});

// Keep the real ConnectionStorageManager (seeded via localStorage) but neuter
// ActiveConnectionsManager writes so only explicit fixtures trigger restore.
vi.mock('../lib/connection-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/connection-storage')>();
  return {
    ...actual,
    ActiveConnectionsManager: {
      getActiveConnections: () => actual.ActiveConnectionsManager.getActiveConnections(),
      saveActiveConnections: () => {},
      clearActiveConnections: () => {},
    },
  };
});

vi.mock('@tauri-apps/api/core', async () => ({
  Channel: (await import('./helpers/tauri-channel-stub')).ChannelStub,
  invoke: (...args: unknown[]) => lifecycle.invoke(...args),
  isTauri: () => false,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, handler: (e: { payload?: unknown }) => void) => {
    lifecycle.eventHandlers.set(event, handler);
    return vi.fn();
  }),
}));

vi.mock('sonner', () => ({
  toast: lifecycle.toast,
}));

// Heavy panels / viewers — not under test; stub them to keep the shell light.
vi.mock('../components/terminal/grid-renderer', async () => {
  const ReactModule = await import('react');
  return { GridRenderer: () => ReactModule.createElement('div') };
});
vi.mock('../components/system-monitor', () => ({ SystemMonitor: () => null }));
vi.mock('../components/log-monitor', () => ({ LogMonitor: () => null }));
vi.mock('../components/menu-bar', () => ({ MenuBar: () => null }));
vi.mock('../components/status-bar', () => ({ StatusBar: () => null }));
vi.mock('../components/integrated-file-browser', () => ({ IntegratedFileBrowser: () => null }));
vi.mock('../components/update-checker', () => ({ UpdateChecker: () => null }));
vi.mock('../components/welcome-screen', () => ({
  WelcomeScreen: ({ onNewLocalTerminal }: { onNewLocalTerminal: () => void }) =>
    <button onClick={onNewLocalTerminal}>Open local terminal</button>,
}));
vi.mock('../components/ui/sonner', () => ({ Toaster: () => null }));
vi.mock('../components/desktop-viewer', () => ({ DesktopViewer: () => null }));
vi.mock('../components/file-browser-view', () => ({ FileBrowserView: () => null }));
vi.mock('../components/file-editor-view', () => ({ FileEditorView: () => null }));

// jsdom lacks ResizeObserver; Radix panels require it.
class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

type ConnectRequest = { connection_id: string } & Record<string, unknown>;

/** Render App and drive the sidebar connect for the seeded saved connection.
 * Returns the in-flight ssh_connect's deferred, its captured request id, and
 * the recorded ssh_cancel_connect / ssh_disconnect calls. */
async function startSidebarConnect() {
  const settle = deferred<{ success: boolean; error?: string }>();
  const requests: ConnectRequest[] = [];
  const cancels: Record<string, unknown>[] = [];
  const disconnects: Record<string, unknown>[] = [];
  lifecycle.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === 'ssh_connect') {
      requests.push(args?.request as ConnectRequest);
      return settle.promise;
    }
    if (command === 'ssh_cancel_connect') {
      cancels.push((args ?? {}) as Record<string, unknown>);
      return { success: true };
    }
    if (command === 'ssh_disconnect') {
      disconnects.push((args ?? {}) as Record<string, unknown>);
      return { success: true };
    }
    if (command === 'get_system_locale') return 'en-US';
    return {};
  });

  render(<App />);
  fireEvent.click(screen.getByTestId('trigger-sidebar-connect'));

  await vi.waitFor(() => expect(requests.length).toBe(1));
  const sessionId = requests[0].connection_id;
  // nextDuplicateId() appends a monotonic counter so same-millisecond
  // duplicate tabs cannot collide on id.
  expect(sessionId).toMatch(/^conn-x-dup-\d+-\d+$/);

  return { sessionId, settle, cancels, disconnects };
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

describe('closing a pending tab while its connect is in flight', () => {
  beforeEach(() => {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverMock;

    mockState = makeMockState();

    localStorage.setItem(
      'r-shell-connections',
      JSON.stringify([
        {
          id: 'conn-x',
          name: 'Down Host',
          host: '192.0.2.1',
          port: 22,
          username: 'root',
          protocol: 'SSH',
          folder: 'All Connections',
          createdAt: '2026-01-01T00:00:00.000Z',
          authMethod: 'password',
          password: 'secret',
        },
      ]),
    );
    localStorage.removeItem('r-shell-active-connections');

    lifecycle.stateHistory.length = 0;
    lifecycle.dialogOpenLog.length = 0;
    lifecycle.eventHandlers.clear();
    lifecycle.invoke.mockReset();
    lifecycle.toast.error.mockReset();
    lifecycle.toast.success.mockReset();
    lifecycle.toast.info.mockReset();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  function enableForwarding() {
    const [saved] = JSON.parse(localStorage.getItem('r-shell-connections')!);
    const rule = { ruleId: 'proxy', name: 'Browser', kind: 'dynamic', bindAddress: '127.0.0.1', bindPort: 1080, startOnConnect: true };
    localStorage.setItem('r-shell-connections', JSON.stringify([{
      ...saved, password: '', forwardRules: [rule, { ...rule, ruleId: 'manual', bindPort: 1081, startOnConnect: false }],
    }]));
    return rule;
  }

  it('starts opted-in rules only after successful sidebar, duplicate and reconnect logins', async () => {
    const rule = enableForwarding();
    const { sessionId, settle } = await startSidebarConnect();
    const starts = () => lifecycle.invoke.mock.calls.filter(([cmd]) => cmd === 'start_forward').map(([, args]) => args);
    expect(starts()).toEqual([]);
    await act(async () => { settle.resolve({ success: true }); });
    const first = { sessionId, savedConnectionId: 'conn-x', rule };
    expect(starts()).toEqual([first]);
    await act(async () => { await lifecycle.callbacks.onDuplicateTab?.(sessionId); });
    const duplicate = lifecycle.stateHistory.at(-1)!.groups['group-1'].activeTabId;
    expect(duplicate).not.toBe(sessionId);
    expect(starts()).toEqual([first, { ...first, sessionId: duplicate }]);
    await act(async () => { await lifecycle.callbacks.onReconnectTab?.(sessionId); });
    expect(starts()).toEqual([first, { ...first, sessionId: duplicate }, first]);
  });

  it('keeps automatic reconnect on its original permissions and stops on a challenge', async () => {
    enableForwarding();
    const { sessionId, settle } = await startSidebarConnect();
    await act(async () => { settle.resolve({ success: true }); });
    let count = 0;
    lifecycle.invoke.mockImplementation(async command => command === 'ssh_connect'
      ? ++count === 1 ? { success: false, error: 'Network unavailable' }
        : { success: false, needs_input: true } : {});
    vi.useFakeTimers();
    try {
      let reconnect: void | Promise<void>;
      await act(async () => { reconnect = lifecycle.callbacks.onReconnectTab?.(sessionId, true); });
      expect(count).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); await reconnect; });
      expect(count).toBe(2);
      const calls = lifecycle.invoke.mock.calls.filter(([command]) => command === 'ssh_connect');
      expect(calls.slice(1).map(([, args]) => args.request.login_origin)).toEqual(['background', 'background']);
      expect(lifecycle.callbacks.sshLogin?.displays.get(sessionId)).toMatchObject({ phase: 'waiting', reconnect: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels an automatic retry if the saved route switches to manual during backoff', async () => {
    enableForwarding();
    const { sessionId, settle } = await startSidebarConnect();
    await act(async () => { settle.resolve({ success: true }); });
    let dials = 0;
    lifecycle.invoke.mockImplementation(async command => {
      if (command !== 'ssh_connect') return {};
      dials++;
      return { success: false, error: 'Connection refused' };
    });
    vi.useFakeTimers();
    try {
      let reconnect: void | Promise<void>;
      await act(async () => { reconnect = lifecycle.callbacks.onReconnectTab?.(sessionId, true); });
      expect(dials).toBe(1);
      const [saved] = JSON.parse(localStorage.getItem('r-shell-connections')!);
      localStorage.setItem('r-shell-connections', JSON.stringify([{ ...saved, loginPolicy: 'manual' }]));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); await reconnect; });
      expect(dials).toBe(1);
      expect(lifecycle.callbacks.sshLogin?.displays.get(sessionId)?.phase).toBe('waiting');
    } finally {
      vi.useRealTimers();
    }
  });

  it('disconnects a slow duplicate without opening listeners when its own pending tab was closed', async () => {
    enableForwarding();
    const { sessionId, settle } = await startSidebarConnect();
    await act(async () => { settle.resolve({ success: true }); });
    const login = deferred<{ success: boolean }>();
    let duplicateId = '';
    lifecycle.invoke.mockImplementation(async (command, args) => {
      if (command === 'ssh_connect') {
        duplicateId = args.request.connection_id;
        return login.promise;
      }
      return [];
    });
    const pending = lifecycle.callbacks.onDuplicateTab?.(sessionId);
    await vi.waitFor(() => expect(duplicateId).not.toBe(''));
    expect(lifecycle.stateHistory.at(-1)!.groups['group-1'].tabs).toContainEqual(
      expect.objectContaining({ id: duplicateId, originalConnectionId: 'conn-x', connectionStatus: 'pending' }));
    await act(async () => { await lifecycle.callbacks.onCloseTab?.(duplicateId); });
    await act(async () => { login.resolve({ success: true }); await pending; });
    expect(lifecycle.invoke).toHaveBeenCalledWith('ssh_disconnect', { connection_id: duplicateId });
    expect(lifecycle.invoke.mock.calls.some(([cmd, args]) => cmd === 'start_forward' && args.sessionId === duplicateId)).toBe(false);
  });

  it('starts forwarding on lazy SSH login only when activated, ignoring prior live SOCKS snapshots', async () => {
    enableForwarding();
    const tabs: TerminalTab[] = ['session-a', 'session-b'].map(id => ({
      id, originalConnectionId: 'conn-x', name: 'SSH', protocol: 'SSH', connectionStatus: 'pending', reconnectCount: 0,
    }));
    mockState.groups['group-1'] = { id: 'group-1', tabs, activeTabId: tabs[0].id };
    mockState.tabToGroupMap = Object.fromEntries(tabs.map(tab => [tab.id, 'group-1']));
    localStorage.setItem('r-shell-active-connections', JSON.stringify(tabs.map(({ id }, order) => ({
      tabId: id, connectionId: id, originalConnectionId: 'conn-x', order,
    }))));
    localStorage.setItem('r-shell-socks-proxy-state', JSON.stringify([
      { connection_id: tabs[0].id, bind_address: '127.0.0.1', bind_port: 8080 },
    ]));
    lifecycle.invoke.mockImplementation(async command => command === 'ssh_connect' ? { success: true } : []);
    const starts = () => lifecycle.invoke.mock.calls.filter(([cmd]) => cmd === 'start_forward').map(([, args]) => args.sessionId);
    await act(async () => { render(<App />); });
    expect(starts()).toEqual(['session-a']);
    expect(lifecycle.invoke.mock.calls.some(([cmd]) => cmd === 'start_socks_proxy')).toBe(false);
    await act(async () => { await lifecycle.callbacks.onCloseTab?.(tabs[0].id); });
    expect(starts()).toEqual(['session-a', 'session-b']);
  });

  it('opens and duplicates independent local tabs and closes them without SSH teardown', async () => {
    lifecycle.invoke.mockResolvedValue({});
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Open local terminal' }));
    const tabs = () => lifecycle.stateHistory.at(-1)!.groups['group-1'].tabs;
    const first = tabs()[0];
    expect(first.tabType).toBe('local-terminal');
    await act(async () => { await lifecycle.callbacks.onDuplicateTab?.(first.id); });
    const second = tabs()[1];
    expect(second.tabType).toBe('local-terminal');
    expect(second.id).not.toBe(first.id);

    await act(async () => { await lifecycle.callbacks.onCloseTab?.(first.id); });
    expect(tabs().map(tab => tab.id)).toEqual([second.id]);
    expect(lifecycle.invoke.mock.calls.some(([command]) => String(command).startsWith('ssh_'))).toBe(false);
    expect(lifecycle.dialogOpenLog).not.toContain(true);
  });

  it('cancels the backend connect and stays silent when the late failure settles', async () => {
    const handle = await startSidebarConnect();

    // The pending placeholder tab exists (ADD_TAB dispatched before sshConnect).
    const withTab = lifecycle.stateHistory[lifecycle.stateHistory.length - 1];
    expect(withTab.groups['group-1'].tabs[0]?.connectionStatus).toBe('pending');

    // Close the tab (what the tab bar's close button does).
    await act(async () => {
      await lifecycle.callbacks.onCloseTab?.(handle.sessionId);
    });
    expect(
      lifecycle.stateHistory[lifecycle.stateHistory.length - 1].groups['group-1'].tabs,
    ).toHaveLength(0);

    // The in-flight backend connect was cancelled — the lingering attempt
    // (30 s against a down host) must not be left running.
    expect(handle.cancels).toContainEqual({ connection_id: handle.sessionId, attempt_id: expect.any(String) });

    // The connect now settles as a failure (cancelled or timed out). With the
    // tab gone this must stay silent: no error toast, no reopened dialog.
    await act(async () => {
      handle.settle.resolve({ success: false, error: 'Connection timed out after 30 seconds' });
    });
    expect(lifecycle.toast.error).not.toHaveBeenCalled();
    expect(lifecycle.dialogOpenLog).not.toContain(true);
  });

  it('keeps a failed login on its pending tab without opening the settings dialog', async () => {
    const handle = await startSidebarConnect();

    await act(async () => {
      handle.settle.resolve({ success: false, error: 'Connection timed out after 3 seconds' });
    });

    expect(lifecycle.toast.error).not.toHaveBeenCalled();
    expect(lifecycle.dialogOpenLog).not.toContain(true);
    const lastState = lifecycle.stateHistory[lifecycle.stateHistory.length - 1];
    expect(lastState.groups['group-1'].tabs[0]?.connectionStatus).toBe('pending');
  });

  it('tears down the orphaned backend session when a success races the close', async () => {
    enableForwarding();
    const handle = await startSidebarConnect();

    await act(async () => {
      await lifecycle.callbacks.onCloseTab?.(handle.sessionId);
    });

    // The cancel lost the race: ssh_connect reports success for a session
    // whose tab no longer exists — it must be disconnected, not leaked.
    await act(async () => {
      handle.settle.resolve({ success: true });
    });

    expect(handle.disconnects).toContainEqual({ connection_id: handle.sessionId });
    expect(lifecycle.invoke.mock.calls.some(([cmd]) => cmd === 'start_forward')).toBe(false);
    // And no 'connecting' transition for the removed tab (no terminal mount).
    expect(lifecycle.toast.success).not.toHaveBeenCalled();
  });

  it('disconnects the backend SSH session once ssh_connect has succeeded', async () => {
    const handle = await startSidebarConnect();

    // Let the connect settle: the tab now owns a live backend SSH session.
    await act(async () => {
      handle.settle.resolve({ success: true });
    });

    await act(async () => {
      await lifecycle.callbacks.onCloseTab?.(handle.sessionId);
    });

    // Closing the tab used to remove only the PTY; the authenticated SSH
    // connection stayed in the backend until the app exited.
    expect(handle.disconnects).toContainEqual({ connection_id: handle.sessionId });
    // A published session has no live authentication attempt left to cancel.
    expect(handle.cancels).toHaveLength(0);
  });

  it('disconnects an SFTP session when its file-browser tab is closed', async () => {
    mockState = {
      groups: {
        'group-1': {
          id: 'group-1',
          tabs: [{
            id: 'sftp-1',
            name: 'Files',
            tabType: 'file-browser',
            protocol: 'SFTP',
            connectionStatus: 'connected',
            reconnectCount: 0,
          }],
          activeTabId: 'sftp-1',
        },
      },
      activeGroupId: 'group-1',
      gridLayout: { type: 'leaf', groupId: 'group-1' },
      nextGroupId: 2,
      tabToGroupMap: { 'sftp-1': 'group-1' },
    };
    const sftpDisconnects: Record<string, unknown>[] = [];
    lifecycle.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'sftp_standalone_disconnect') {
        sftpDisconnects.push((args ?? {}) as Record<string, unknown>);
      }
      if (command === 'get_system_locale') return 'en-US';
      return {};
    });

    render(<App />);
    await act(async () => {
      await lifecycle.callbacks.onCloseTab?.('sftp-1');
    });

    expect(sftpDisconnects).toContainEqual({ connection_id: 'sftp-1' });
  });

  it('disconnects every terminal session when a group is closed at once', async () => {
    const terminalTab = (id: string) => ({
      id,
      name: id,
      protocol: 'SSH',
      connectionStatus: 'connected' as const,
      reconnectCount: 0,
      tabType: 'terminal' as const,
    });
    mockState = {
      groups: {
        'group-1': {
          id: 'group-1',
          tabs: [terminalTab('ssh-a'), terminalTab('ssh-b')],
          activeTabId: 'ssh-a',
        },
      },
      activeGroupId: 'group-1',
      gridLayout: { type: 'leaf', groupId: 'group-1' },
      nextGroupId: 2,
      tabToGroupMap: { 'ssh-a': 'group-1', 'ssh-b': 'group-1' },
    };
    const disconnects: Record<string, unknown>[] = [];
    lifecycle.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'ssh_disconnect') {
        disconnects.push((args ?? {}) as Record<string, unknown>);
      }
      if (command === 'get_system_locale') return 'en-US';
      return {};
    });

    render(<App />);
    await act(async () => {
      await lifecycle.callbacks.onCloseAllTabs?.('group-1');
    });

    expect(disconnects).toEqual([
      { connection_id: 'ssh-a' },
      { connection_id: 'ssh-b' },
    ]);
  });

  it('disconnects desktop sessions on close instead of leaking them', async () => {
    mockState = {
      groups: {
        'group-1': {
          id: 'group-1',
          tabs: [{
            id: 'rdp-1',
            name: 'Desktop',
            tabType: 'desktop',
            protocol: 'RDP',
            connectionStatus: 'connected',
            reconnectCount: 0,
          }],
          activeTabId: 'rdp-1',
        },
      },
      activeGroupId: 'group-1',
      gridLayout: { type: 'leaf', groupId: 'group-1' },
      nextGroupId: 2,
      tabToGroupMap: { 'rdp-1': 'group-1' },
    };
    const desktopDisconnects: Record<string, unknown>[] = [];
    lifecycle.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'desktop_disconnect') {
        desktopDisconnects.push((args ?? {}) as Record<string, unknown>);
      }
      if (command === 'get_system_locale') return 'en-US';
      return {};
    });

    render(<App />);
    await act(async () => {
      await lifecycle.callbacks.onCloseTab?.('rdp-1');
    });

    expect(desktopDisconnects).toContainEqual({ connectionId: 'rdp-1' });
  });

  it.each(['none', 'terminal', 'editor'] as const)('releases a borrowed session only when no %s user remains', async (remainingKind) => {
    const remainingTab: TerminalTab[] = remainingKind === 'none' ? [] : [{
      id: remainingKind === 'terminal' ? 'ssh-owner' : 'editor-2', name: 'Remaining',
      tabType: remainingKind, connectionStatus: 'connected', reconnectCount: 0,
      ...(remainingKind === 'editor' ? { editorConnectionId: 'ssh-owner', editorFilePath: '/etc/other' } : {}),
    }];
    mockState = {
      groups: {
        'group-1': {
          id: 'group-1',
          tabs: [{
            id: 'editor-1',
            name: 'hosts',
            tabType: 'editor',
            connectionStatus: 'connected',
            reconnectCount: 0,
            editorConnectionId: 'ssh-owner',
            editorFilePath: '/etc/hosts',
          }, ...remainingTab],
          activeTabId: 'editor-1',
        },
      },
      activeGroupId: 'group-1',
      gridLayout: { type: 'leaf', groupId: 'group-1' },
      nextGroupId: 2,
      tabToGroupMap: { 'editor-1': 'group-1', ...Object.fromEntries(remainingTab.map(tab => [tab.id, 'group-1'])) },
    };
    const disconnects: Record<string, unknown>[] = [];
    lifecycle.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'ssh_disconnect') {
        disconnects.push((args ?? {}) as Record<string, unknown>);
      }
      if (command === 'get_system_locale') return 'en-US';
      return {};
    });

    render(<App />);
    await act(async () => {
      await lifecycle.callbacks.onCloseTab?.('editor-1');
    });

    expect(disconnects).toEqual(remainingKind === 'none' ? [{ connection_id: 'ssh-owner' }] : []);
  });

  it('migrates legacy windows into tabs and keeps SSH alive until the last editor closes', async () => {
    localStorage.setItem(
      'r-shell-open-editors',
      JSON.stringify([
        { connectionId: 'ssh-1', filePath: '/etc/hosts', fileName: 'hosts' },
      ]),
    );
    mockState = {
      groups: {
        'group-1': {
          id: 'group-1',
          tabs: [{
            id: 'ssh-1',
            name: 'Shell',
            tabType: 'terminal',
            protocol: 'SSH',
            connectionStatus: 'connected',
            reconnectCount: 0,
          }],
          activeTabId: 'ssh-1',
        },
      },
      activeGroupId: 'group-1',
      gridLayout: { type: 'leaf', groupId: 'group-1' },
      nextGroupId: 2,
      tabToGroupMap: { 'ssh-1': 'group-1' },
    };
    const disconnects: Record<string, unknown>[] = [];
    lifecycle.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'ssh_disconnect') {
        disconnects.push((args ?? {}) as Record<string, unknown>);
      }
      if (command === 'get_system_locale') return 'en-US';
      return {};
    });

    render(<App />);
    await act(async () => {
      await lifecycle.callbacks.onCloseTab?.('ssh-1');
    });

    expect(disconnects).toHaveLength(0);
    expect(lifecycle.invoke).toHaveBeenCalledWith('stop_forwards_for_session', { sessionId: 'ssh-1' });
    const tabs = Object.values(lifecycle.stateHistory.at(-1)!.groups).flatMap(group => group.tabs);
    expect(tabs).toHaveLength(1);
    expect(tabs[0].tabType).toBe('editor');
    expect(localStorage.getItem('r-shell-open-editors')).toBe('[]');
    await act(async () => { await lifecycle.callbacks.onCloseTab?.(tabs[0].id); });
    expect(disconnects).toEqual([{ connection_id: 'ssh-1' }]);
  });

  it.each(['SFTP', 'FTP'])('keeps a %s connection until its file browser and last editor close', async (protocol) => {
    mockState = {
      groups: {
        'group-1': {
          id: 'group-1',
          tabs: [{
            id: 'ftp-1',
            name: 'Files',
            tabType: 'file-browser',
            protocol,
            connectionStatus: 'connected',
            reconnectCount: 0,
          }, {
            id: 'file-editor', name: 'app.conf', tabType: 'editor', protocol,
            editorConnectionId: 'ftp-1', editorFilePath: '/app.conf',
            connectionStatus: 'connected', reconnectCount: 0,
          }],
          activeTabId: 'ftp-1',
        },
      },
      activeGroupId: 'group-1',
      gridLayout: { type: 'leaf', groupId: 'group-1' },
      nextGroupId: 2,
      tabToGroupMap: { 'ftp-1': 'group-1', 'file-editor': 'group-1' },
    };
    const ftpDisconnects: Record<string, unknown>[] = [];
    lifecycle.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === (protocol === 'FTP' ? 'ftp_disconnect' : 'sftp_standalone_disconnect')) {
        ftpDisconnects.push((args ?? {}) as Record<string, unknown>);
      }
      if (command === 'get_system_locale') return 'en-US';
      return {};
    });

    render(<App />);
    await act(async () => {
      await lifecycle.callbacks.onCloseTab?.('ftp-1');
    });

    expect(ftpDisconnects).toEqual([]);
    await act(async () => { await lifecycle.callbacks.onCloseTab?.('file-editor'); });
    expect(ftpDisconnects).toEqual([{ connection_id: 'ftp-1' }]);
  });

  it('disconnects the SSH session when the last editor window using it closes', async () => {
    localStorage.setItem(
      'r-shell-open-editors',
      JSON.stringify([
        { connectionId: 'ssh-1', filePath: '/etc/hosts', fileName: 'hosts' },
      ]),
    );
    const disconnects: Record<string, unknown>[] = [];
    lifecycle.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'ssh_disconnect') {
        disconnects.push((args ?? {}) as Record<string, unknown>);
      }
      if (command === 'get_system_locale') return 'en-US';
      return {};
    });

    render(<App />);
    await vi.waitFor(() => {
      expect(lifecycle.eventHandlers.has('editor-window-changed')).toBe(true);
    });

    // The tab is already gone; closing the viewer window releases the session
    // it borrowed instead of leaving it orphaned until the app exits.
    await act(async () => {
      lifecycle.eventHandlers.get('editor-window-changed')!({
        payload: {
          event: 'closed',
          connectionId: 'ssh-1',
          filePath: '/etc/hosts',
          fileName: 'hosts',
        },
      });
    });

    expect(disconnects).toContainEqual({ connection_id: 'ssh-1' });
  });
});
