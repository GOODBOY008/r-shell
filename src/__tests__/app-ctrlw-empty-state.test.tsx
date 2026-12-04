/**
 * Ctrl+W with no terminal tabs closes the main window instead of doing
 * nothing (Terminal.app / VS Code behaviour: Cmd+W on an empty session list
 * closes the window). On macOS the app itself keeps running — the
 * RunEvent::ExitRequested handler in src-tauri/src/lib.rs prevents the
 * last-window exit; Dock reopen recreates the window.
 *
 * All Ctrl+W entry points (DOM shortcut, global shortcut, macOS menu
 * close_connection) converge on handleCloseActiveTab, so driving the
 * menu-action path exercises the shared branch.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { TerminalGroupState } from '../lib/terminal-group-types';
import App from '../App';
import { startLocalShell } from '../lib/local-shell-runtime';

const lifecycle = vi.hoisted(() => ({
  invoke: vi.fn(),
  closeMainWindow: vi.fn(async () => {}),
  eventHandlers: new Map<string, (payload?: unknown) => void>(),
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
  stateHistory: [] as TerminalGroupState[],
  onShellExit: undefined as ((id: string) => void) | undefined,
}));

let mockState: TerminalGroupState;

function makeEmptyState(): TerminalGroupState {
  return {
    groups: { 'group-1': { id: 'group-1', tabs: [], activeTabId: null } },
    activeGroupId: 'group-1',
    gridLayout: { type: 'leaf', groupId: 'group-1' },
    nextGroupId: 2,
    tabToGroupMap: {},
  };
}

/** A split whose active group is the empty one SPLIT_GROUP just created. */
function makeSplitState(): TerminalGroupState {
  return {
    groups: {
      'group-1': {
        id: 'group-1',
        tabs: [{
          id: 'tab-1',
          name: 'Shell',
          protocol: 'SSH',
          connectionStatus: 'connected',
          reconnectCount: 0,
          tabType: 'terminal',
        }],
        activeTabId: 'tab-1',
      },
      'group-2': { id: 'group-2', tabs: [], activeTabId: null },
    },
    activeGroupId: 'group-2',
    gridLayout: {
      type: 'branch',
      direction: 'horizontal',
      children: [
        { type: 'leaf', groupId: 'group-1' },
        { type: 'leaf', groupId: 'group-2' },
      ],
      sizes: [50, 50],
    },
    nextGroupId: 3,
    tabToGroupMap: { 'tab-1': 'group-1' },
  };
}

vi.mock('@/lib/terminal-group-context', async () => {
  const ReactModule = await import('react');
  const { terminalGroupReducer } = await import('@/lib/terminal-group-reducer');
  const Ctx = ReactModule.createContext<unknown>(null);
  return {
    TerminalGroupProvider: ({ children }: { children: React.ReactNode }) => {
      const [state, dispatch] = ReactModule.useReducer(terminalGroupReducer, mockState);
      lifecycle.stateHistory.push(state);
      const activeGroup = state.groups[state.activeGroupId] ?? null;
      const activeTab =
        activeGroup?.tabs.find((t) => t.id === activeGroup.activeTabId) ?? null;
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

vi.mock('@/components/pty-terminal', async () => {
  const ReactModule = await import('react');
  return { PtyTerminal: () => ReactModule.createElement('div') };
});

vi.mock('@/lib/connection-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/connection-storage')>();
  return {
    ...actual,
    ActiveConnectionsManager: {
      getActiveConnections: () => [],
      saveActiveConnections: () => {},
      clearActiveConnections: () => {},
    },
  };
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => lifecycle.invoke(...args),
  isTauri: () => false,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, handler: (e: { payload?: unknown }) => void) => {
    lifecycle.eventHandlers.set(event, (payload?: unknown) => handler({ payload }));
    return vi.fn();
  }),
  emit: vi.fn(async () => {}),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ label: 'main', close: lifecycle.closeMainWindow }),
}));

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getAllWebviewWindows: vi.fn(async () => []),
}));

vi.mock('sonner', () => ({
  toast: lifecycle.toast,
}));

vi.mock('@/components/connection-dialog', async () => {
  const ReactModule = await import('react');
  return { ConnectionDialog: () => ReactModule.createElement('div') };
});
vi.mock('@/components/system-monitor', async () => {
  const ReactModule = await import('react');
  return { SystemMonitor: () => ReactModule.createElement('div') };
});
vi.mock('@/components/log-monitor', async () => {
  const ReactModule = await import('react');
  return { LogMonitor: () => ReactModule.createElement('div') };
});
vi.mock('@/components/menu-bar', async () => {
  const ReactModule = await import('react');
  return { MenuBar: () => ReactModule.createElement('div') };
});
vi.mock('@/components/status-bar', async () => {
  const ReactModule = await import('react');
  return { StatusBar: () => ReactModule.createElement('div') };
});
vi.mock('@/components/integrated-file-browser', async () => {
  const ReactModule = await import('react');
  return { IntegratedFileBrowser: () => ReactModule.createElement('div') };
});
vi.mock('@/components/update-checker', async () => {
  const ReactModule = await import('react');
  return { UpdateChecker: () => ReactModule.createElement('div') };
});
vi.mock('@/components/welcome-screen', async () => {
  const ReactModule = await import('react');
  return { WelcomeScreen: () => ReactModule.createElement('div') };
});
vi.mock('@/components/ui/sonner', async () => {
  const ReactModule = await import('react');
  return { Toaster: () => ReactModule.createElement('div') };
});
vi.mock('@/components/desktop-viewer', async () => {
  const ReactModule = await import('react');
  return { DesktopViewer: () => ReactModule.createElement('div') };
});
vi.mock('@/components/file-browser-view', async () => {
  const ReactModule = await import('react');
  return { FileBrowserView: () => ReactModule.createElement('div') };
});
vi.mock('@/components/file-editor-view', async () => {
  const ReactModule = await import('react');
  return { FileEditorView: () => ReactModule.createElement('div') };
});
vi.mock('@/components/terminal/grid-renderer', async () => {
  const ReactModule = await import('react');
  const { useTerminalCallbacks } = await import('@/lib/terminal-callbacks-context');
  return { GridRenderer: () => {
    lifecycle.onShellExit = useTerminalCallbacks().onShellExit;
    return ReactModule.createElement('div');
  } };
});

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

describe('App tab shortcuts and session quit confirmation', () => {
  beforeEach(() => {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverMock;

    mockState = makeEmptyState();

    localStorage.setItem('r-shell-connections', '[]');
    localStorage.removeItem('r-shell-active-connections');
    localStorage.removeItem('r-shell-open-editors');

    lifecycle.eventHandlers.clear();
    lifecycle.stateHistory.length = 0;
    lifecycle.onShellExit = undefined;
    lifecycle.closeMainWindow.mockClear();
    lifecycle.invoke.mockReset();
    lifecycle.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_system_locale') return 'en-US';
      return {};
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('moves the keyboard-focused header, and moves the selected session when typing in its terminal', () => {
    const group = mockState.groups['group-1'];
    group.tabs = ['A', 'B', 'C'].map(id => ({ id, name: id, connectionStatus: 'connected', reconnectCount: 0 }));
    group.activeTabId = 'A';
    mockState.tabToGroupMap = { A: group.id, B: group.id, C: group.id };
    render(<>
      <App />
      <div data-tab-bar-group={group.id}><div data-tab-id="C"><button>Header C</button></div></div>
      <div className="xterm"><textarea aria-label="Keyboard input" /></div>
    </>);
    const header = screen.getByRole('button', { name: 'Header C' });
    const input = screen.getByLabelText('Keyboard input');
    const move = (element: HTMLElement, key: string) => {
      element.focus();
      fireEvent.keyDown(element, { key, code: key, ctrlKey: true, shiftKey: true });
      return lifecycle.stateHistory.at(-1)!.groups[group.id];
    };

    expect(move(header, 'PageUp').tabs.map(tab => tab.id)).toEqual(['A', 'C', 'B']);
    expect(move(header, 'PageDown').tabs.map(tab => tab.id)).toEqual(['A', 'B', 'C']);
    const after = move(input, 'PageDown');
    expect(after.tabs.map(tab => tab.id)).toEqual(['B', 'A', 'C']);
    expect(after.activeTabId).toBe('A');
  });

  it.each([true, false])('removes an exited SSH tab and releases the connection only for its last user (editor=%s)', async (withEditor) => {
    const group = mockState.groups['group-1'];
    const id = 'saved-dup-359';
    const tab = { id, name: 'SSH', protocol: 'SSH', connectionStatus: 'connected', reconnectCount: 0 } as const;
    group.tabs = [tab, { ...tab, id: 'sibling' }];
    if (withEditor) group.tabs.push({
      ...tab, id: 'editor', tabType: 'editor', editorConnectionId: id, editorFilePath: '/example.txt',
    });
    group.activeTabId = 'sibling';
    mockState.tabToGroupMap = Object.fromEntries(group.tabs.map(item => [item.id, group.id]));
    render(<App />);
    act(() => lifecycle.onShellExit!(id));
    const remaining = lifecycle.stateHistory.at(-1)!.groups[group.id];
    expect(remaining.tabs.map(item => item.id)).toEqual(withEditor ? ['sibling', 'editor'] : ['sibling']);
    expect(remaining.activeTabId).toBe('sibling');
    const disconnects = lifecycle.invoke.mock.calls.filter(([command]) => command === 'ssh_disconnect');
    expect(disconnects).toEqual(withEditor ? [] : [['ssh_disconnect', { connection_id: id }]]);
    expect(lifecycle.closeMainWindow).not.toHaveBeenCalled();
  });

  it('releases the native run when the last local shell exits and keeps the window open', async () => {
    const id = 'local-tab-359';
    const group = mockState.groups['group-1'];
    group.tabs = [{ id, name: 'sh', tabType: 'local-terminal', connectionStatus: 'connected', reconnectCount: 0 }];
    group.activeTabId = id;
    mockState.tabToGroupMap = { [id]: group.id };
    lifecycle.invoke.mockResolvedValueOnce({ runId: 'native-359', shellName: 'sh' });
    await startLocalShell(id, 80, 24);
    render(<App />);
    await act(async () => { lifecycle.onShellExit!(id); });
    expect(lifecycle.stateHistory.at(-1)!.tabToGroupMap).toEqual({});
    expect(lifecycle.invoke).toHaveBeenCalledWith('local_shell_close', { runId: 'native-359' });
    expect(lifecycle.closeMainWindow).not.toHaveBeenCalled();
  });

  it('closes the main window on the close_connection menu action (no tabs)', async () => {
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    render(<App />);

    expect(lifecycle.eventHandlers.has('menu-action')).toBe(true);
    lifecycle.eventHandlers.get('menu-action')!('close_connection');

    await vi.waitFor(() => {
      expect(lifecycle.closeMainWindow).toHaveBeenCalledOnce();
    });
    hasFocus.mockRestore();
  });

  it.each(['throws', 'rejects'])('handles a native window close that %s', async (failure) => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    lifecycle.closeMainWindow.mockImplementationOnce(() => {
      const error = new Error('Window unavailable');
      if (failure === 'throws') throw error;
      return Promise.reject(error);
    });
    render(<App />);
    lifecycle.eventHandlers.get('menu-action')!('close_connection');
    await vi.waitFor(() => expect(lifecycle.closeMainWindow).toHaveBeenCalledOnce());
  });

  it('discards the empty split instead of closing the window', async () => {
    mockState = makeSplitState();
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    render(<App />);

    // Ctrl+W lands on the empty group SPLIT_GROUP activated; the other split
    // still holds a live session, so the window must stay open.
    lifecycle.eventHandlers.get('menu-action')!('close_connection');

    await vi.waitFor(() => {
      const latest = lifecycle.stateHistory[lifecycle.stateHistory.length - 1];
      expect(latest.groups['group-2']).toBeUndefined();
    });
    expect(lifecycle.closeMainWindow).not.toHaveBeenCalled();
    const latest = lifecycle.stateHistory[lifecycle.stateHistory.length - 1];
    expect(latest.groups['group-1'].tabs).toHaveLength(1);
    expect(latest.activeGroupId).toBe('group-1');
    hasFocus.mockRestore();
  });

  it('does nothing when the main window is not focused', async () => {
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    render(<App />);

    lifecycle.eventHandlers.get('menu-action')!('close_connection');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(lifecycle.closeMainWindow).not.toHaveBeenCalled();
    hasFocus.mockRestore();
  });

  it.each([1, 2])('shows a protocol-neutral quit warning for %i active sessions and supports Cancel then Quit', async (count) => {
    // RDP-only must work without a terminal tab. A mixed count uses the same
    // event and plural-aware dialog, regardless of the active tab's protocol.
    mockState.groups['group-1'].tabs = [{
      id: 'rdp-1', name: 'Windows', protocol: 'RDP', tabType: 'desktop',
      connectionStatus: 'connected', reconnectCount: 0,
    }];
    mockState.groups['group-1'].activeTabId = 'rdp-1';
    mockState.tabToGroupMap = { 'rdp-1': 'group-1' };
    render(<App />);

    act(() => lifecycle.eventHandlers.get('confirm-quit-sessions')!(count));
    const title = count === 1 ? '1 active session' : '2 active sessions';
    const dialog = screen.getByRole('alertdialog', { name: title });
    expect(within(dialog).getByText('Quitting will end local shells and disconnect remote sessions.')).toBeTruthy();
    expect(lifecycle.invoke).not.toHaveBeenCalledWith('confirm_app_quit');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(lifecycle.invoke).toHaveBeenCalledWith('cancel_app_quit');
    expect(lifecycle.invoke).not.toHaveBeenCalledWith('confirm_app_quit');
    expect(screen.queryByRole('alertdialog')).toBeNull();

    lifecycle.invoke.mockClear();
    act(() => lifecycle.eventHandlers.get('confirm-quit-sessions')!(count));
    fireEvent.click(within(screen.getByRole('alertdialog', { name: title })).getByRole('button', { name: 'Quit' }));
    expect(lifecycle.invoke).toHaveBeenCalledWith('confirm_app_quit');
    expect(lifecycle.invoke).not.toHaveBeenCalledWith('cancel_app_quit');
  });
});
