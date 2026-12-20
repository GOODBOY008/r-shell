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
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import App from '../App';
import { ConnectionStorageManager } from '../lib/connection-storage';
import { closeTerminalStream } from '../lib/terminal-stream';
import { setRestoreTimingForTests } from '../lib/restore-timing';
import { APP_SETTINGS_STORAGE_KEY } from '../lib/keyboard-shortcuts';
import { RESTORE_SESSIONS_ON_STARTUP_KEY } from '../lib/startup-restore';
import { saveState, STORAGE_KEY } from '../lib/terminal-group-serializer';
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
vi.mock('@/components/connection-manager', async () => {
  const ReactModule = await import('react');
  // The real sidebar would render "Server N" labels too and make the tab-bar
  // queries below ambiguous.
  return {
    ConnectionManager: () => ReactModule.createElement('div'),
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

  it('asks for the password instead of dialing with an undecryptable secret', async () => {
    // A master key mismatch (restored app data, re-signed build) makes
    // credential_open reject. The sealed value must never be sent as the
    // password: the server would reject it and blame the user's credentials.
    ConnectionStorageManager.updateConnection(TAB_IDS[0], {
      password: 'v1:bm9uY2U=:Y2lwaGVydGV4dA==',
    });
    seedLayout();
    lifecycle.invoke.mockImplementation((command: string) => {
      if (command === 'credential_open') return Promise.reject(new Error('invalid tag'));
      return Promise.resolve({});
    });

    render(<App />);

    // The tab waits on its Connect placeholder instead of logging in ...
    expect(await screen.findByRole('button', { name: 'Connect' })).toBeTruthy();
    expect(sshConnectCalls()).toHaveLength(0);
    // ... and the launch reports it once, as a restore summary. A per-connection
    // "enter the password again" toast for every stored connection would stack
    // up on every start before the user has looked at any of them.
    await vi.waitFor(
      () => expect(lifecycle.toast.error).toHaveBeenCalledWith(
        'Connection Restore Failed',
        { description: 'No connection could be restored automatically; 2 tab(s) will retry when you open them' },
      ),
      { timeout: 5000, interval: 50 },
    );
    expect(lifecycle.toast.error).toHaveBeenCalledTimes(1);
    expect(lifecycle.toast.error.mock.calls[0][0]).not.toBe(
      'A saved secret could not be decrypted. Enter the password again to connect.',
    );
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

  it('reopens no tabs and starts no connection when the setting is off', async () => {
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
  });
});
