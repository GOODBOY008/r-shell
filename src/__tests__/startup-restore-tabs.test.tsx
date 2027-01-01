/**
 * Feature tests for the "Reconnect Sessions on Startup" setting (issue #126).
 *
 * When the setting is ON (or absent — the default for existing installs),
 * startup restores the previous session Chrome-style: the saved tab layout is
 * reopened, only the tab that was active in each group reconnects right away,
 * and the remaining tabs stay `pending` and reconnect the first time they are
 * activated (lazy restore).
 *
 * When the setting is OFF, the previous session's tabs are NOT reopened: the
 * app starts with a fresh, empty workspace (TerminalGroupProvider skips the
 * persisted layout and discards it) and no backend connection is made.
 *
 * Uses the real TerminalGroupProvider (seeded through the serializer) so the
 * layout gating in initializeState is exercised end-to-end. Same mocked App
 * shell as restore-timeout-cancellation.test.tsx.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from '../App';
import { ConnectionStorageManager } from '../lib/connection-storage';
import { closeTerminalStream } from '../lib/terminal-stream';
import { setRestoreTimingForTests } from '../lib/restore-timing';
import { APP_SETTINGS_STORAGE_KEY } from '../lib/keyboard-shortcuts';
import { RESTORE_SESSIONS_ON_STARTUP_KEY } from '../lib/startup-restore';
import { loadState, saveState, STORAGE_KEY } from '../lib/terminal-group-serializer';
import { captureWorkspace, readWorkspaces, saveWorkspaces, WORKSPACES_KEY } from '../lib/named-workspaces';
import { terminalGroupReducer } from '../lib/terminal-group-reducer';
import type { TerminalGroupState } from '../lib/terminal-group-types';

const lifecycle = vi.hoisted(() => ({
  invoke: vi.fn(),
  activeConnections: [] as Array<{ tabId: string; connectionId: string; order: number; tabType: string; protocol: string }>,
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
  toasterProps: {} as Record<string, unknown>,
  desktopProps: vi.fn(),
  clearActiveConnectionsCalls: 0,
}));

const TAB_IDS = ['conn-1', 'conn-2', 'conn-3'];

/** Saved layout as the previous session would have persisted it. */
function makeSavedLayout(): TerminalGroupState {
  const tabs = TAB_IDS.map((id, i) => ({
    id,
    name: `Server ${i + 1}`,
    tabType: 'terminal' as const,
    protocol: 'SSH',
    host: 'example.com',
    username: 'root',
    connectionStatus: 'connected' as const,
    reconnectCount: 0,
  }));
  return {
    groups: { 'group-1': { id: 'group-1', tabs, activeTabId: TAB_IDS[0] } },
    activeGroupId: 'group-1',
    gridLayout: { type: 'leaf', groupId: 'group-1' },
    nextGroupId: 2,
    tabToGroupMap: Object.fromEntries(TAB_IDS.map((id) => [id, 'group-1'])),
  };
}

vi.mock('@/components/pty-terminal', async () => {
  const ReactModule = await import('react');
  return {
    PtyTerminal: () => ReactModule.createElement('div', { 'data-testid': 'pty' }),
  };
});

vi.mock('@/lib/connection-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/connection-storage')>();
  return {
    ...actual,
    ActiveConnectionsManager: {
      getActiveConnections: () => lifecycle.activeConnections,
      saveActiveConnections: () => {},
      clearActiveConnections: () => {
        lifecycle.clearActiveConnectionsCalls++;
      },
    },
  };
});

vi.mock('@tauri-apps/api/core', async () => {
  const { ChannelStub } = await import('./helpers/tauri-channel-stub');
  return {
    invoke: (...args: unknown[]) => lifecycle.invoke(...args),
    isTauri: () => false,
    Channel: ChannelStub,
  };
});

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => vi.fn()),
}));

vi.mock('@/lib/restoration-manager', () => ({
  registerRestoration: vi.fn(async () => {}),
  signalReady: vi.fn(),
  clearAllRestorations: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: lifecycle.toast }));

vi.mock('@/components/connection-dialog', async () => {
  const ReactModule = await import('react');
  return {
    ConnectionDialog: ({ open }: { open: boolean }) => open ? ReactModule.createElement('div', { role: 'dialog' }) : null,
  };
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
  // Capture the Toaster's mount props so the toast anchor corner and close
  // button can be asserted (#246).
  return {
    Toaster: (props: Record<string, unknown>) => {
      Object.assign(lifecycle.toasterProps, props);
      return ReactModule.createElement('div');
    },
  };
});
vi.mock('@/components/desktop-viewer', async () => {
  const ReactModule = await import('react');
  return { DesktopViewer: (props: Record<string, unknown>) => {
    lifecycle.desktopProps(props);
    return ReactModule.createElement('div');
  } };
});
vi.mock('@/components/file-browser-view', async () => {
  const ReactModule = await import('react');
  return { FileBrowserView: () => ReactModule.createElement('div') };
});
vi.mock('@/components/file-editor-view', async () => {
  const ReactModule = await import('react');
  return { FileEditorView: () => ReactModule.createElement('div') };
});

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function sshConnectCalls() {
  return lifecycle.invoke.mock.calls.filter(([cmd]) => cmd === 'ssh_connect');
}

/** Persist the layout exactly as TerminalGroupProvider would have saved it. */
function seedLayout(): void {
  saveState(makeSavedLayout());
}

describe('"Reconnect Sessions on Startup" setting', () => {
  beforeEach(() => {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverMock;
    localStorage.clear();

    const connections = TAB_IDS.map((id, i) => ({
      id,
      name: `Server ${i + 1}`,
      folder: 'All Connections',
      host: 'example.com',
      port: 22,
      username: 'root',
      protocol: 'SSH',
      authMethod: 'password',
      password: 'secret',
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    localStorage.setItem('r-shell-connections', JSON.stringify(connections));
    lifecycle.activeConnections = connections.map((c, i) => ({
      tabId: c.id,
      connectionId: c.id,
      order: i,
      tabType: 'terminal' as const,
      protocol: 'SSH' as const,
    }));

    lifecycle.invoke.mockReset();
    lifecycle.invoke.mockImplementation((command: string) => {
      if (command === 'ssh_connect') return Promise.resolve({ success: true });
      if (command === 'credential_seal') return Promise.resolve('v1:test:sealed');
      if (command === 'credential_open') return Promise.resolve('secret');
      if (command === 'get_system_locale') return Promise.resolve('en-US');
      return Promise.resolve({});
    });
    lifecycle.toast.error.mockReset();
    lifecycle.toast.success.mockReset();
    lifecycle.toast.info.mockReset();
    lifecycle.clearActiveConnectionsCalls = 0;
  });

  afterEach(async () => {
    cleanup();
    await closeTerminalStream(TAB_IDS[0]);
    setRestoreTimingForTests({ connectTimeoutMs: 15_000, overallTimeoutMs: 60_000 });
  });

  function openSidebar() {
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Workspaces' }), { button: 0 });
  }

  async function workspaceAction(name: string, label: string) {
    fireEvent.keyDown(screen.getByLabelText('Actions for ' + name, { selector: 'button' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: label }));
  }

  it('saves a restored workspace with the live layout and chosen icon', async () => {
    ConnectionStorageManager.initialize();
    seedLayout();
    render(<App />);
    await waitFor(() => expect(sshConnectCalls()).toHaveLength(1));
    openSidebar();
    expect(screen.getByText('Save your tabs and split layout to reopen them together.')).toBeTruthy();
    const sidebar = within(screen.getByRole('tabpanel', { name: 'Workspaces' }));
    fireEvent.click(sidebar.getByRole('button', { name: 'Save current workspace' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('Workspace name'), { target: { value: '  Build  ' } });
    fireEvent.click(dialog.getByLabelText('Workspace icon', { selector: 'button' }));
    const picker = within(screen.getByRole('radiogroup', { name: 'Workspace icon' }));
    const terminal = picker.getByLabelText('Terminal', { selector: 'input[type="radio"]' });
    fireEvent.click(terminal);
    fireEvent.keyDown(terminal, { key: 'Escape' });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    const layout = captureWorkspace(makeSavedLayout(), { connections: ConnectionStorageManager.getConnections(), boards: [] });
    expect(readWorkspaces()).toMatchObject([{ name: 'Build', icon: 'terminal', layout }]);
    expect(sidebar.getByText('Click a workspace to open it alongside your current tabs.')).toBeTruthy();
  });

  it('renames a saved workspace without recapturing its layout or icon from the empty session', async () => {
    const layout = captureWorkspace(makeSavedLayout(), { connections: ConnectionStorageManager.getConnections(), boards: [] })!;
    const original = { id: 'ws', name: 'Build', icon: 'terminal', layout };
    saveWorkspaces([original]);
    render(<App />);
    openSidebar();
    await workspaceAction('Build', 'Rename');
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('Workspace name'), { target: { value: 'Release' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    expect(readWorkspaces()).toEqual([{ ...original, name: 'Release' }]);
    expect(sshConnectCalls()).toHaveLength(0);
  });

  it('reopens a stored workspace with fresh runtime IDs and keeps running tabs when deleting the snapshot', async () => {
    ConnectionStorageManager.initialize();
    seedLayout();
    const layout = captureWorkspace(makeSavedLayout(), { connections: ConnectionStorageManager.getConnections(), boards: [] })!;
    saveWorkspaces([{ id: 'ws', name: 'Release', icon: 'terminal', layout }]);
    const { container } = render(<App />);
    await waitFor(() => expect(sshConnectCalls()).toHaveLength(1));
    openSidebar();
    const sidebar = within(screen.getByRole('tabpanel', { name: 'Workspaces' }));
    const dialog = () => within(screen.getByRole('dialog'));
    fireEvent.click(sidebar.getByRole('button', { name: 'Open Release' }));
    await waitFor(() => expect(sshConnectCalls()).toHaveLength(2));
    const id = sshConnectCalls()[1][1].request.connection_id;
    expect(id).toMatch(/^conn-1-dup-/);
    expect(loadState()?.tabToGroupMap['conn-1']).toBe('group-1');
    expect(loadState()?.tabToGroupMap[id]).toBe('2');
    await workspaceAction('Release', 'Update from current tabs');
    fireEvent.click(dialog().getByRole('button', { name: 'Save' }));
    expect(readWorkspaces()[0]).toMatchObject({ icon: 'terminal', layout: { type: 'branch' } });
    await workspaceAction('Release', 'Delete');
    fireEvent.click(dialog().getByRole('button', { name: 'Delete' }));
    expect(readWorkspaces()).toEqual([]);
    expect(screen.getAllByTestId('pty')).toHaveLength(2);
    expect(lifecycle.invoke.mock.calls.some(([command]) => command === 'ssh_disconnect')).toBe(false);

    // Reopening creates a new session for each saved connection. The tree
    // should follow the focused copy without switching away from Workspaces.
    expect(loadState()?.activeGroupId).toBe('2');
    expect(screen.getByRole('tab', { name: 'Workspaces', selected: true })).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Connections' }), { button: 0 });
    const tree = within(container.querySelector<HTMLElement>('[data-conn-tree-container]')!);
    expect(tree.getByRole('button', { name: 'Server 1', current: true, pressed: false })).toBeTruthy();
  });

  it('changes just one workspace icon with no open tabs, and restores the default after a restart', async () => {
    const layout = captureWorkspace(makeSavedLayout(), { connections: ConnectionStorageManager.getConnections(), boards: [] })!;
    const legacy = { id: 'one', name: 'Build', layout };
    const other = { id: 'two', name: 'Ops', icon: 'star', layout };
    saveWorkspaces([legacy, other]);
    const view = render(<App />);
    openSidebar();
    const row = () => screen.getByRole('button', { name: 'Open Build' });
    expect(row().querySelector('.lucide-layers')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save current workspace' })).toHaveProperty('disabled', true);
    await workspaceAction('Build', 'Change icon');
    expect(screen.getByRole('radio', { name: 'Default' })).toHaveProperty('checked', true);
    fireEvent.click(screen.getByRole('radio', { name: 'Database' }));
    expect(screen.getByRole('dialog').querySelector('[data-slot="dialog-description"] .lucide-database')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(readWorkspaces()).toEqual([legacy, other]);
    await workspaceAction('Build', 'Change icon');
    fireEvent.click(screen.getByRole('radio', { name: 'Database' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(readWorkspaces()).toEqual([{ ...legacy, icon: 'database' }, other]);
    expect(row().querySelector('.lucide-database')).toBeTruthy();
    view.unmount();
    render(<App />);
    openSidebar();
    expect(row().querySelector('.lucide-database')).toBeTruthy();
    await workspaceAction('Build', 'Change icon');
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Database' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Default' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(row().querySelector('.lucide-layers')).toBeTruthy();
    expect(readWorkspaces()[1]).toEqual(other);
    expect(sshConnectCalls()).toHaveLength(0);
  });

  it('shows the workspace default for an unknown icon without losing the ID on rename', async () => {
    const layout = captureWorkspace(makeSavedLayout(), { connections: ConnectionStorageManager.getConnections(), boards: [] })!;
    const item = { id: 'one', name: 'Build', layout, icon: 'constructor' };
    saveWorkspaces([item]);
    render(<App />);
    openSidebar();
    expect(screen.getByRole('button', { name: 'Open Build' }).querySelector('.lucide-layers')).toBeTruthy();
    await workspaceAction('Build', 'Rename');
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Release' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(readWorkspaces()).toEqual([{ ...item, name: 'Release' }]);
  });

  it('opens each workspace split with startup restore off and connects hidden tabs only on activation', async () => {
    const split = terminalGroupReducer(makeSavedLayout(), {
      type: 'MOVE_TAB_TO_NEW_GROUP', tabId: 'conn-3', groupId: 'group-1', direction: 'right',
    });
    const layout = captureWorkspace(split, { connections: ConnectionStorageManager.getConnections(), boards: [] })!;
    saveWorkspaces([{ id: 'ws', name: 'Release', layout }]);
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ [RESTORE_SESSIONS_ON_STARTUP_KEY]: false }));
    render(<App />);
    openSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Open Release' }));
    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(2));
    const ids = () => sshConnectCalls().map(([, args]) => args.request.connection_id);
    expect(ids()).toEqual([expect.stringMatching(/^conn-1-dup-/), expect.stringMatching(/^conn-3-dup-/)]);
    fireEvent.click(screen.getByText('Server 2'));
    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(3));
    expect(ids()[2]).toMatch(/^conn-2-dup-/);
    expect(screen.getAllByTestId('pty')).toHaveLength(3);
  });

  it.each([{ protocol: 'Telnet' }, { host: 'different.example' }, { port: 2222 }])(
    'requires manual login when the saved endpoint changes before activation (%j)', async endpoint => {
      const layout = captureWorkspace(makeSavedLayout(), { connections: ConnectionStorageManager.getConnections(), boards: [] })!;
      saveWorkspaces([{ id: 'ws', name: 'Release', layout }]);
      render(<App />);
      openSidebar();
      fireEvent.click(screen.getByRole('button', { name: 'Open Release' }));
      await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(1));
      ConnectionStorageManager.updateConnection('conn-2', { name: 'Replacement', ...endpoint });
      fireEvent.click(screen.getByText('Server 2'));
      expect(await screen.findByRole('button', { name: 'Connect' })).toBeTruthy();
      expect(screen.getByText('Replacement')).toBeTruthy();
      expect(lifecycle.toast.info).toHaveBeenCalledWith(expect.stringContaining('Replacement'), {
        description: `${endpoint.protocol ?? 'SSH'} · ${endpoint.host ?? 'example.com'}:${endpoint.port ?? 22}`,
      });
      expect(sshConnectCalls()).toHaveLength(1);
      expect(lifecycle.invoke.mock.calls.some(([cmd]) => cmd === 'terminal_stream_open')).toBe(false);
    },
  );

  async function openPendingWorkspace() {
    const layout = captureWorkspace(makeSavedLayout(), { connections: ConnectionStorageManager.getConnections(), boards: [] })!;
    saveWorkspaces([{ id: 'ws', name: 'Review', layout }]);
    const view = render(<App />);
    openSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Open Review' }));
    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(1));
    return view;
  }

  it('keeps a manual workspace hop idle even if its policy changes before first activation', async () => {
    ConnectionStorageManager.updateConnection('conn-1', { password: 'v1:test:sealed' });
    const gateway = { host: 'jump.example', port: 22, username: 'ops', authMethod: 'password' as const };
    ConnectionStorageManager.updateConnection('conn-2', {
      password: 'v1:test:sealed', loginPolicy: 'auto', jumpHosts: [{ ...gateway, loginPolicy: 'manual' }],
    });
    await openPendingWorkspace();
    ConnectionStorageManager.updateConnection('conn-2', { jumpHosts: [{ ...gateway, loginPolicy: 'auto' }] });
    fireEvent.click(screen.getByText('Server 2'));
    expect(await screen.findByText(/Sign in to jump.example manually/)).toBeTruthy();
    expect(sshConnectCalls()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(2));
    expect(sshConnectCalls()[1][1].request).toMatchObject({
      connection_id: expect.stringMatching(/^conn-2-dup-/), login_origin: 'user',
    });
  });

  it('checks the previous workspace endpoint before showing a manual login on restart', async () => {
    const view = await openPendingWorkspace();
    const id = Object.keys(loadState()!.tabToGroupMap).find(id => id.startsWith('conn-2-dup-'))!;
    view.unmount();
    ConnectionStorageManager.updateConnection('conn-2', { host: 'new.example', loginPolicy: 'manual' });
    lifecycle.activeConnections = [{ tabId: id, connectionId: id, order: 0, tabType: 'terminal', protocol: 'SSH' }];
    render(<App />);
    await vi.waitFor(() => expect(lifecycle.toast.info).toHaveBeenCalledWith(expect.stringContaining('Server 2'), {
      description: 'SSH · new.example:22',
    }));
    expect(sshConnectCalls()).toHaveLength(1);
    fireEvent.click(screen.getByText('Server 2'));
    expect(await screen.findByRole('button', { name: 'Connect' })).toBeTruthy();
    expect(sshConnectCalls()).toHaveLength(1);
  });

  it('drops a manual SSH prompt when a workspace profile changes to SFTP', async () => {
    ConnectionStorageManager.updateConnection('conn-1', { password: 'v1:test:sealed' });
    ConnectionStorageManager.updateConnection('conn-2', { loginPolicy: 'manual' });
    await openPendingWorkspace();
    fireEvent.click(screen.getByText('Server 2'));
    const connect = await screen.findByRole('button', { name: 'Connect' });
    ConnectionStorageManager.updateConnection('conn-2', { protocol: 'SFTP' });
    fireEvent.click(connect);
    expect(screen.queryByText('Waiting to connect')).toBeNull();
    expect(await screen.findByRole('button', { name: 'Connect' })).toBeTruthy();
    expect(lifecycle.toast.info).toHaveBeenCalledWith(expect.stringContaining('Server 2'), {
      description: 'SFTP · example.com:22',
    });
    expect(lifecycle.invoke.mock.calls.some(([cmd]) => cmd === 'sftp_connect')).toBe(false);
    expect(sshConnectCalls()).toHaveLength(1);
  });

  it('keeps a hidden SFTP workspace tab idle after a manual hop is changed to automatic', async () => {
    ConnectionStorageManager.updateConnection('conn-1', { password: 'v1:test:sealed' });
    const hop = { host: 'jump.example', port: 22, username: 'ops', authMethod: 'password' as const };
    ConnectionStorageManager.updateConnection('conn-2', {
      protocol: 'SFTP', password: 'v1:test:sealed', jumpHosts: [{ ...hop, loginPolicy: 'manual' }],
    });
    const state = makeSavedLayout();
    const tabs = state.groups['group-1'].tabs;
    tabs[1] = { ...tabs[1], protocol: 'SFTP', tabType: 'file-browser' };
    const layout = captureWorkspace(state, { connections: ConnectionStorageManager.getConnections(), boards: [] })!;
    saveWorkspaces([{ id: 'ws', name: 'Review', layout }]);
    render(<App />);
    openSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Open Review' }));
    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(1));
    ConnectionStorageManager.updateConnection('conn-2', { jumpHosts: [{ ...hop, loginPolicy: 'auto' }] });
    fireEvent.click(screen.getByText('Server 2'));
    expect(await screen.findByRole('button', { name: 'Connect' })).toBeTruthy();
    expect(lifecycle.invoke.mock.calls.some(([cmd]) => cmd === 'sftp_connect')).toBe(false);
  });

  function reconnectFromMenu(label: string) {
    fireEvent.contextMenu(screen.getByText(label));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reconnect' }));
  }

  it('checks the actual shared account and rechecks the port before a manual workspace retry', async () => {
    const setAccount = (username: string) => localStorage.setItem('r-shell-shared-credentials', JSON.stringify([{
      id: 'team', name: 'Team', username, password: 'v1:test:sealed', updatedAt: '2026-01-01',
    }]));
    setAccount('reader');
    ConnectionStorageManager.updateConnection('conn-1', { password: 'v1:test:sealed' });
    ConnectionStorageManager.updateConnection('conn-2', { credentialId: 'team', password: undefined });
    await openPendingWorkspace();
    setAccount('admin');
    reconnectFromMenu('Server 2');
    expect(lifecycle.toast.info).toHaveBeenCalledWith(expect.stringContaining('Server 2'), { description: 'SSH · admin@example.com:22' });
    fireEvent.click(screen.getByText('Server 2'));
    const connect = await screen.findByRole('button', { name: 'Connect' });
    expect(sshConnectCalls()).toHaveLength(1);
    await act(async () => {
      ConnectionStorageManager.updateConnection('conn-2', { port: 2200 });
      fireEvent.click(connect);
    });
    expect(sshConnectCalls()).toHaveLength(1);
    expect(lifecycle.toast.info).toHaveBeenCalledWith(expect.stringContaining('Server 2'), { description: 'SSH · example.com:2200' });
    fireEvent.click(connect);
    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(2));
    expect(sshConnectCalls()[1][1].request).toMatchObject({
      connection_id: expect.stringMatching(/^conn-2-dup-/), username: 'admin', port: 2200,
    });
  });

  it('owns exactly one handshake when activation races a workspace tab-menu reconnect', async () => {
    await openPendingWorkspace();
    let finish!: () => void;
    const invoke = lifecycle.invoke.getMockImplementation()!;
    lifecycle.invoke.mockImplementation((cmd, args) => cmd !== 'ssh_connect' ? invoke(cmd, args) :
      new Promise(resolve => { finish = () => resolve({ success: true }); }));
    fireEvent.click(screen.getByText('Server 2'));
    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(2));
    reconnectFromMenu('Server 2');
    await act(async () => { finish(); });
    expect(screen.getAllByTestId('pty')).toHaveLength(2);
    expect(sshConnectCalls()).toHaveLength(2);
    expect(lifecycle.invoke.mock.calls.some(([cmd]) => cmd === 'ssh_disconnect')).toBe(false);
  });

  it('releases a menu reconnect that finishes after activation and close of the same tab', async () => {
    await openPendingWorkspace();
    let finish!: () => void;
    const invoke = lifecycle.invoke.getMockImplementation()!;
    lifecycle.invoke.mockImplementation((cmd, args) =>
      cmd === 'ssh_connect' && args.request.connection_id.startsWith('conn-2-dup-')
        ? new Promise(resolve => { finish = () => resolve({ success: true }); })
        : invoke(cmd, args));
    reconnectFromMenu('Server 2');
    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(2));
    const id = sshConnectCalls()[1][1].request.connection_id;
    const label = screen.getByText('Server 2');
    fireEvent.click(label);
    await act(async () => {
      fireEvent.click(within(label.closest<HTMLElement>('[data-tab-id]')!).getByRole('button', { name: 'Close' }));
    });
    await vi.waitFor(() => expect(screen.queryByText('Server 2')).toBeNull());
    const disconnects = () => lifecycle.invoke.mock.calls.filter(([cmd, args]) => cmd === 'ssh_disconnect' && args.connection_id === id);
    const before = disconnects().length;
    await act(async () => { finish(); });
    expect(sshConnectCalls().filter(([, args]) => args.request.connection_id === id)).toHaveLength(1);
    expect(disconnects()).toHaveLength(before + 1);
  });

  it('keeps an unapproved transport change pending after a restart', async () => {
    const view = await openPendingWorkspace();
    ConnectionStorageManager.updateConnection('conn-2', { protocol: 'Serial', serialDevice: '/dev/ttyUSB1', baudRate: 19200 });
    fireEvent.click(screen.getByText('Server 2'));
    expect(await screen.findByRole('button', { name: 'Connect' })).toBeTruthy();
    const id = Object.keys(loadState()!.tabToGroupMap).find(id => id.startsWith('conn-2-dup-'))!;
    view.unmount();
    lifecycle.activeConnections = [{ tabId: id, connectionId: id, order: 0, tabType: 'terminal', protocol: 'Serial' }];
    render(<App />);
    const connect = await screen.findByRole('button', { name: 'Connect' });
    expect(lifecycle.invoke.mock.calls.some(([cmd]) => cmd === 'terminal_stream_open')).toBe(false);
    fireEvent.click(connect);
    await vi.waitFor(() => expect(lifecycle.invoke).toHaveBeenCalledWith('terminal_stream_open', expect.objectContaining({
      request: { protocol: 'Serial', serialDevice: '/dev/ttyUSB1', baudRate: 19200 },
    })));
    await closeTerminalStream(id);
  });

  it('does not open a serial device whose tab closed while an earlier startup handshake was running', async () => {
    const layout = terminalGroupReducer(makeSavedLayout(), {
      type: 'MOVE_TAB_TO_NEW_GROUP', tabId: 'conn-3', groupId: 'group-1', direction: 'right',
    });
    layout.groups[layout.tabToGroupMap['conn-3']].tabs[0].protocol = 'Serial';
    saveState(layout);
    ConnectionStorageManager.updateConnection('conn-1', { password: 'v1:test:sealed' });
    ConnectionStorageManager.updateConnection('conn-3', { protocol: 'Serial', serialDevice: '/dev/ttyUSB2', baudRate: 115200 });
    let finish!: () => void;
    const invoke = lifecycle.invoke.getMockImplementation()!;
    lifecycle.invoke.mockImplementation((cmd, args) => cmd !== 'ssh_connect' ? invoke(cmd, args) :
      new Promise(resolve => { finish = () => resolve({ success: true }); }));
    render(<App />);
    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(1));
    // The split-pane identity strip also shows the selected host name.
    const header = screen.getByRole('button', { name: 'Server 3', pressed: true }).closest<HTMLElement>('[data-tab-id]')!;
    fireEvent.click(within(header).getByRole('button', { name: 'Close' }));
    await vi.waitFor(() => expect(screen.queryByText('Server 3')).toBeNull());
    await act(async () => { finish(); });
    expect(lifecycle.invoke.mock.calls.some(([cmd]) => cmd === 'terminal_stream_open')).toBe(false);
  });

  it.each(['Rename', 'Change icon'])('cancels a stale workspace edit (%s) after an update from another window', async action => {
    const layout = captureWorkspace(makeSavedLayout(), { connections: ConnectionStorageManager.getConnections(), boards: [] })!;
    saveWorkspaces([{ id: 'ws', name: 'Draft', layout }]);
    render(<App />);
    openSidebar();
    await workspaceAction('Draft', action);
    if (action === 'Rename') fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Local name' } });
    else fireEvent.click(screen.getByRole('radio', { name: 'Star' }));
    saveWorkspaces([{ id: 'ws', name: 'Other window', layout }]);
    fireEvent(window, new StorageEvent('storage', { key: WORKSPACES_KEY }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open Other window' })).toBeTruthy();
    expect(readWorkspaces()[0].name).toBe('Other window');
    expect(lifecycle.toast.error).toHaveBeenCalled();
  });

  it('waits for explicit Connect with missing credentials and leaves a damaged store intact', async () => {
    const layout = captureWorkspace(makeSavedLayout(), { connections: ConnectionStorageManager.getConnections(), boards: [] })!;
    saveWorkspaces([{ id: 'ws', name: 'Review', layout }]);
    ConnectionStorageManager.updateConnection('conn-1', { askForPassword: true });
    const view = render(<App />);
    openSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Open Review' }));
    expect(await screen.findByRole('button', { name: 'Connect' })).toBeTruthy();
    expect(sshConnectCalls()).toHaveLength(0);
    expect(screen.queryByTestId('pty')).toBeNull();
    view.unmount();

    localStorage.setItem(WORKSPACES_KEY, 'broken');
    render(<App />);
    openSidebar();
    expect(screen.getByRole('alert').textContent).toContain('Could not read the workspaces on this device.');
    expect(screen.getByRole('button', { name: 'Save current workspace' })).toHaveProperty('disabled', true);
    expect(localStorage.getItem(WORKSPACES_KEY)).toBe('broken');
  });

  it('reconnects only the active tab at startup and lazy-connects the rest when activated (default)', async () => {
    seedLayout();
    render(<App />);

    // The saved layout has one group whose active tab is conn-1, so only
    // conn-1 reconnects at startup — no reconnect storm for conn-2/conn-3.
    await vi.waitFor(
      () => {
        expect(sshConnectCalls()).toHaveLength(1);
      },
      { timeout: 5000, interval: 50 },
    );
    const startedIds = sshConnectCalls().map(
      ([, args]) => (args as { request: { connection_id: string } }).request.connection_id,
    );
    expect(startedIds).toEqual(['conn-1']);

    // Background tabs stay in the workspace, unconnected.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sshConnectCalls()).toHaveLength(1);

    // Activating a background tab reconnects it exactly once.
    fireEvent.click(screen.getByText('Server 2'));
    await vi.waitFor(
      () => {
        expect(sshConnectCalls()).toHaveLength(2);
      },
      { timeout: 5000, interval: 50 },
    );
    const secondId = (sshConnectCalls()[1][1] as { request: { connection_id: string } }).request.connection_id;
    expect(secondId).toBe('conn-2');
    expect(lifecycle.toast.info).not.toHaveBeenCalled();
  });

  it('restores ordinary SSH but keeps manual jump hosts and menu gateways idle on activation', async () => {
    seedLayout();
    ConnectionStorageManager.updateConnection(TAB_IDS[0], { password: 'v1:test:sealed' });
    ConnectionStorageManager.updateConnection(TAB_IDS[1], { loginPolicy: 'auto', jumpHosts: [
      { host: 'gateway', port: 22, username: 'ops', authMethod: 'password', loginPolicy: 'manual' },
    ] });
    ConnectionStorageManager.updateConnection(TAB_IDS[2], { terminalOnly: true, password: 'v1:test:sealed' });
    render(<App />);
    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(1));
    expect(sshConnectCalls()[0][1].request).toMatchObject({ connection_id: TAB_IDS[0], login_origin: 'background' });
    fireEvent.click(screen.getByText('Server 2'));
    expect(await screen.findByText(/Sign in to gateway manually/)).toBeTruthy();
    fireEvent.click(screen.getByText('Server 3'));
    expect(sshConnectCalls()).toHaveLength(1);
    expect(lifecycle.toast.error).not.toHaveBeenCalled();
    expect(lifecycle.toast.info).toHaveBeenCalledWith('Workspace Restored',
      expect.objectContaining({ description: expect.stringContaining('Manual login 2') }));
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(2));
    expect(sshConnectCalls()[1][1].request).toMatchObject({ connection_id: TAB_IDS[2], login_origin: 'user' });
  });

  it('offers a retry when restoring a busy Serial device, then opens it without SSH (#402)', async () => {
    const layout = makeSavedLayout();
    layout.groups['group-1'].tabs[0].protocol = 'Serial';
    saveState(layout);
    lifecycle.activeConnections[0].protocol = 'Serial';
    const request = { protocol: 'Serial', serialDevice: '/dev/ttyUSB0', baudRate: 57600 };
    ConnectionStorageManager.updateConnection(TAB_IDS[0], {
      ...request, host: request.serialDevice, port: 0, username: '', password: undefined,
    });
    const invoke = lifecycle.invoke.getMockImplementation()!;
    const open = vi.fn().mockRejectedValueOnce('Device is busy').mockResolvedValue(undefined);
    lifecycle.invoke.mockImplementation((command, args) =>
      command === 'terminal_stream_open' ? open(args) : invoke(command, args));

    render(<App />);
    const connect = await screen.findByRole('button', { name: 'Connect' });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith({ runId: expect.stringMatching(/^stream-[\da-f-]{36}$/i), request });
    expect(screen.queryByTestId('pty')).toBeNull();

    fireEvent.click(connect);
    expect(await screen.findByTestId('pty')).toBeTruthy();
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[1][0].request).toEqual(request);
    expect(open.mock.calls[1][0].runId).not.toBe(open.mock.calls[0][0].runId);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(lifecycle.invoke.mock.calls.filter(([cmd]) => cmd.startsWith('ssh_'))).toHaveLength(0);
  });

  it('follows the restored session, including duplicates, a hidden connections panel and an empty split', () => {
    ConnectionStorageManager.initialize();
    const layout = makeSavedLayout();
    const group = layout.groups['group-1'];
    const duplicate = { ...group.tabs[0], id: 'another-session', originalConnectionId: 'conn-1' };
    group.tabs.push(duplicate);
    group.activeTabId = duplicate.id;
    layout.tabToGroupMap[duplicate.id] = group.id;
    saveState(layout);
    // Leave the tabs pending to check that highlighting needs no live backend.
    lifecycle.activeConnections = [];

    const { container } = render(<App />);
    const tree = within(container.querySelector<HTMLElement>('[data-conn-tree-container]')!);
    const current = () => tree.queryByRole('button', { current: true })?.getAttribute('aria-label');
    expect(current()).toBe('Server 1');
    fireEvent.click(tree.getByRole('button', { name: 'Server 3' }));
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Dashboards' }), { button: 0 });
    fireEvent.click(within(screen.getByTestId('terminal-group-view-group-1')).getByText('Server 2'));
    expect(screen.getByRole('tab', { name: 'Dashboards', selected: true })).toBeTruthy();

    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Connections' }), { button: 0 });
    expect(current()).toBe('Server 2');
    expect(tree.getByRole('button', { name: 'Server 3', pressed: true })).toBeTruthy();
    fireEvent.keyDown(document.body, { key: '\\', code: 'Backslash', ctrlKey: true });
    expect(screen.getAllByTestId(/^terminal-group-view-/)).toHaveLength(2);
    expect(current()).toBe('Server 2');

    // The header's drag handler cancels pointerdown, so a click in the
    // other split must activate its group even without mousedown or focus.
    fireEvent.click(within(screen.getByTestId('terminal-group-view-group-1')).getByText('Server 3'));
    expect(current()).toBe('Server 3');
    expect(tree.getByRole('button', { name: 'Server 3', current: true, pressed: true })).toBeTruthy();
    expect(sshConnectCalls()).toHaveLength(0);
  });

  it('reopens no tabs and starts no connection when the setting is off', async () => {
    ConnectionStorageManager.initialize();
    seedLayout();
    localStorage.setItem(
      APP_SETTINGS_STORAGE_KEY,
      JSON.stringify({ [RESTORE_SESSIONS_ON_STARTUP_KEY]: false }),
    );

    render(<App />);

    // Give any (wrongly) scheduled connect a chance to show up before asserting.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sshConnectCalls()).toHaveLength(0);
    expect(screen.queryByTestId('pty')).toBeNull();
    expect(screen.queryByRole('button', { current: true })).toBeNull();
    expect(screen.queryByText('Waiting for connection...')).toBeNull();
    expect(lifecycle.toast.info).not.toHaveBeenCalled();
    expect(lifecycle.toast.success).not.toHaveBeenCalled();
    expect(lifecycle.toast.error).not.toHaveBeenCalled();

    // No previous-session tab survives: the layout was discarded (or the
    // fresh empty workspace was saved over it), so re-enabling the setting
    // later cannot resurrect stale tabs. The stale reconnect list was
    // cleared along with it.
    const stored = localStorage.getItem(STORAGE_KEY);
    const storedTabs = stored
      ? Object.values((JSON.parse(stored) as { data: TerminalGroupState }).data.groups).flatMap(
          (group) => (group as { tabs: unknown[] }).tabs,
        )
      : [];
    expect(storedTabs).toHaveLength(0);
    expect(lifecycle.clearActiveConnectionsCalls).toBeGreaterThan(0);
  });

  it('mounts toasts bottom-right, dismissible, with a short restore toast (#246)', async () => {
    seedLayout();
    render(<App />);

    // Top-right toasts covered the right sidebar's quick-command toolbar
    // during restore; the anchor moved to the VS Code / Windows toast corner
    // and every toast now carries a close button.
    expect(lifecycle.toasterProps.position).toBe('bottom-right');
    expect(lifecycle.toasterProps.closeButton).toBe(true);

    // The restore summary toast is informational: a beat shorter than
    // sonner's 4 s default so the corner clears quickly.
    await vi.waitFor(
      () => {
        expect(lifecycle.toast.success).toHaveBeenCalledWith(
          'Connections Restored',
          expect.objectContaining({ duration: 3000 }),
        );
      },
      { timeout: 5000, interval: 50 },
    );
  });

  it.each(['prompt', 'unreadable', 'saved'])('restores Mac Screen Sharing with a %s password', async mode => {
    const layout = makeSavedLayout();
    Object.assign(layout.groups['group-1'].tabs[0], { tabType: 'desktop', protocol: 'VNC' });
    saveState(layout);
    Object.assign(lifecycle.activeConnections[0], { tabType: 'desktop', protocol: 'VNC' });
    ConnectionStorageManager.updateConnection(TAB_IDS[0], {
      protocol: 'VNC', port: 5900, username: 'alex', vncAuth: 'macos',
      askForPassword: mode === 'prompt', password: mode === 'prompt' ? undefined : 'v1:test:sealed',
    });
    if (mode === 'unreadable') {
      lifecycle.invoke.mockImplementation(async (cmd: string) => {
        if (cmd === 'credential_open') throw new Error('locked');
        return {};
      });
    }

    render(<App />);
    if (mode === 'saved') {
      await vi.waitFor(() => expect(lifecycle.invoke).toHaveBeenCalledWith('desktop_connect', expect.objectContaining({
        connectionId: TAB_IDS[0],
        request: expect.objectContaining({ protocol: 'vnc', vnc_auth: 'macos', username: 'alex', password: 'secret' }),
      })));
    } else {
      const connect = await screen.findByRole('button', { name: 'Connect' });
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.click(connect);
      expect(await screen.findByRole('dialog')).toBeTruthy();
      expect(lifecycle.invoke.mock.calls.some(([cmd]) => cmd === 'desktop_connect')).toBe(false);
    }
    expect(sshConnectCalls()).toHaveLength(0);
  });

  it('restores an active RDP desktop tab with the connectionId as a top-level invoke arg', async () => {
    ConnectionStorageManager.initialize();
    // Regression: the desktop restore path used to nest connection_id inside
    // `request`, but the Rust command takes it as a separate top-level arg —
    // Tauri rejected the invoke, restore always failed, and the tab woke up
    // on the "Desktop Disconnected" panel waiting for a manual Reconnect.
    const rdpTab = {
      id: 'rdp-1',
      name: 'UTM Win11',
      tabType: 'desktop' as const,
      protocol: 'RDP',
      host: '192.168.64.2',
      username: 'user',
      connectionStatus: 'connected' as const,
      reconnectCount: 0,
      originalConnectionId: 'rdp-1',
      rdpScalingMode: 'fit' as const,
    };
    saveState({
      groups: { 'group-1': { id: 'group-1', tabs: [rdpTab], activeTabId: 'rdp-1' } },
      activeGroupId: 'group-1',
      gridLayout: { type: 'leaf', groupId: 'group-1' },
      nextGroupId: 2,
      tabToGroupMap: { 'rdp-1': 'group-1' },
    });
    const rdpConnection = {
      id: 'rdp-1',
      name: 'UTM Win11',
      folder: 'All Connections',
      host: '192.168.64.2',
      port: 3389,
      username: 'user',
      protocol: 'RDP',
      rdpScalingMode: 'remember',
      rdpLastScalingMode: 'native',
      rdpAudio: true,
      rdpClipboard: true,
      authMethod: 'password',
      password: 'secret',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    localStorage.setItem('r-shell-connections', JSON.stringify([rdpConnection]));
    lifecycle.activeConnections = [
      { tabId: 'rdp-1', connectionId: 'rdp-1', order: 0, tabType: 'desktop', protocol: 'RDP' },
    ];

    render(<App />);

    await vi.waitFor(
      () => {
        expect(
          lifecycle.invoke.mock.calls.filter(([cmd]) => cmd === 'desktop_connect'),
        ).toHaveLength(1);
      },
      { timeout: 5000, interval: 50 },
    );

    const [, args] = lifecycle.invoke.mock.calls.find(([cmd]) => cmd === 'desktop_connect')!;
    // The Rust command is desktop_connect(connection_id, request): the id
    // must arrive as the top-level camelCase arg, and `request` must not
    // smuggle a connection_id field the struct does not have.
    expect(args).toEqual(
      expect.objectContaining({ connectionId: 'rdp-1' }),
    );
    const request = (args as { request: Record<string, unknown> }).request;
    expect(request.connection_id).toBeUndefined();
    expect(request).toEqual(
      expect.objectContaining({ host: '192.168.64.2', protocol: 'rdp', port: 3389, audio_enabled: true, clipboard_enabled: true }),
    );
    await vi.waitFor(() => expect(lifecycle.desktopProps).toHaveBeenLastCalledWith(expect.objectContaining({
      connectionId: 'rdp-1', isConnected: true, rdpScalingMode: 'native',
    })));
    expect(screen.getByRole('button', { name: 'UTM Win11', current: true, pressed: false })).toBeTruthy();
  });
});
