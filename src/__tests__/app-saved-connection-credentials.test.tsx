/**
 * Opening a saved connection from the sidebar (double-click = "connect") must
 * never authenticate with a credential that was not decrypted first.
 *
 * A stored secret is `v1:<nonce>:<ciphertext>`. `openConnectionSecrets` turns it
 * into the real password; sending the storage form (or the empty field left
 * behind when decryption fails) makes the server reject the login with
 * "Authentication failed. Please check your credentials and try again." — advice
 * the user can never act on for a connection whose password is already saved.
 *
 * The sidebar's open action is `App.handleConnectionConnect`; the dialog that
 * appears afterwards is the repair affordance, not the authenticating party.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TerminalGroupState } from '../lib/terminal-group-types';
import App from '../App';
import { setRestoreTimingForTests } from '../lib/restore-timing';
import { APP_SETTINGS_STORAGE_KEY } from '../lib/keyboard-shortcuts';
import { RESTORE_SESSIONS_ON_STARTUP_KEY } from '../lib/startup-restore';

const lifecycle = vi.hoisted(() => ({
  invoke: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
  dialogProps: null as Record<string, unknown> | null,
}));

/** Stored form of "gateway-password". */
const SEALED_PASSWORD = 'v1:bm9uY2U=:Z2F0ZXdheS1wYXNzd29yZA==';
const PLAINTEXT_PASSWORD = 'gateway-password';
const CONNECTION_ID = 'gw-1';

const emptyLayout: TerminalGroupState = {
  groups: { 'group-1': { id: 'group-1', tabs: [], activeTabId: null } },
  activeGroupId: 'group-1',
  gridLayout: { type: 'leaf', groupId: 'group-1' },
  nextGroupId: 2,
  tabToGroupMap: {},
};

vi.mock('@/lib/terminal-group-context', async () => {
  const ReactModule = await import('react');
  const { terminalGroupReducer } = await import('@/lib/terminal-group-reducer');
  const Ctx = ReactModule.createContext<unknown>(null);
  return {
    TerminalGroupProvider: ({ children }: { children: React.ReactNode }) => {
      const [state, dispatch] = ReactModule.useReducer(terminalGroupReducer, emptyLayout);
      const activeGroup = state.groups[state.activeGroupId] ?? null;
      const activeTab =
        activeGroup?.tabs.find((t) => t.id === activeGroup.activeTabId) ?? null;
      const activeConnection = activeTab
        ? { connectionId: activeTab.id, name: activeTab.name, protocol: '', host: '', username: '', status: activeTab.connectionStatus }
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
  return { PtyTerminal: () => ReactModule.createElement('div', { 'data-testid': 'pty' }) };
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => lifecycle.invoke(...args),
  isTauri: () => false,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => vi.fn()),
}));

vi.mock('@/lib/restoration-manager', () => ({
  registerRestoration: vi.fn(async () => {}),
  signalReady: vi.fn(),
  clearAllRestorations: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: lifecycle.toast }));

// Capture the dialog props so a test can save credentials exactly as the real
// dialog does (blank password field while a sealed value stays in storage).
vi.mock('@/components/connection-dialog', async () => {
  const ReactModule = await import('react');
  return {
    ConnectionDialog: (props: Record<string, unknown>) => {
      lifecycle.dialogProps = props;
      return ReactModule.createElement('div');
    },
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

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function sshConnectCalls() {
  return lifecycle.invoke.mock.calls.filter(([cmd]) => cmd === 'ssh_connect');
}

/** The sidebar row is the only place a saved connection can be opened from. */
function connectionRow() {
  return document.querySelector(`[data-conn-node-id="${CONNECTION_ID}"]`)!;
}

function saveConnection(overrides: Record<string, unknown> = {}) {
  const record = {
    id: CONNECTION_ID,
    name: 'Menu Gateway',
    host: 'menu.example.com',
    port: 22,
    username: 'ops',
    protocol: 'SSH',
    authMethod: 'password',
    terminalOnly: true,
    password: SEALED_PASSWORD,
    folder: 'All Connections',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
  localStorage.setItem('r-shell-connections', JSON.stringify([record]));
  return record;
}

describe('opening a saved connection never authenticates with an unopened secret', () => {
  beforeEach(() => {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverMock;
    localStorage.clear();
    localStorage.setItem(
      APP_SETTINGS_STORAGE_KEY,
      JSON.stringify({ [RESTORE_SESSIONS_ON_STARTUP_KEY]: false }),
    );
    // The sidebar lists connections inside folders; seed the default one.
    localStorage.setItem('r-shell-connection-folders', JSON.stringify([{
      id: 'folder-all',
      name: 'All Connections',
      path: 'All Connections',
      createdAt: '2026-01-01T00:00:00.000Z',
    }]));
    lifecycle.invoke.mockReset();
    lifecycle.invoke.mockImplementation((command: string) => {
      if (command === 'ssh_connect') return Promise.resolve({ success: true });
      if (command === 'credential_seal') return Promise.resolve('v1:test:sealed');
      if (command === 'credential_open') return Promise.resolve(PLAINTEXT_PASSWORD);
      if (command === 'get_system_locale') return Promise.resolve('en-US');
      return Promise.resolve({});
    });
    lifecycle.toast.error.mockReset();
    lifecycle.dialogProps = null;
  });

  afterEach(() => {
    cleanup();
    setRestoreTimingForTests({ connectTimeoutMs: 15_000, overallTimeoutMs: 60_000 });
  });

  it('sends the decrypted password, never the stored ciphertext', async () => {
    saveConnection();
    render(<App />);

    fireEvent.doubleClick(connectionRow());

    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(1), { timeout: 5000, interval: 50 });
    const [, args] = sshConnectCalls()[0] as [string, { request: Record<string, unknown> }];
    expect(args.request).toMatchObject({
      auth_method: 'password',
      terminal_only: true,
      password: PLAINTEXT_PASSWORD,
    });
    expect(JSON.stringify(args.request)).not.toContain('v1:');
  }, 15_000);

  it('stops with a re-entry prompt when the stored secret cannot be decrypted', async () => {
    lifecycle.invoke.mockImplementation((command: string) => {
      if (command === 'credential_open') return Promise.reject(new Error('invalid tag'));
      if (command === 'get_system_locale') return Promise.resolve('en-US');
      return Promise.resolve({});
    });
    saveConnection();
    render(<App />);

    fireEvent.doubleClick(connectionRow());

    // No dial at all: the ciphertext (or the blank field it would become) must
    // never reach the backend as a credential.
    await vi.waitFor(() => expect(lifecycle.toast.error).toHaveBeenCalled(), { timeout: 5000, interval: 50 });
    expect(sshConnectCalls()).toHaveLength(0);
    // One prompt, not a stack: the unreadable secret is reported once.
    expect(lifecycle.toast.error).toHaveBeenCalledTimes(1);
    const [title, options] = lifecycle.toast.error.mock.calls[0] as [string, { description?: string }];
    expect(title).toBe('A saved secret could not be decrypted. Enter the password again to connect.');
    expect(options?.description).toBe('Menu Gateway');
    expect(JSON.stringify(lifecycle.toast.error.mock.calls)).not.toContain('Authentication failed');
    // The edit dialog opens so the password can be entered again.
    expect(lifecycle.dialogProps?.open).toBe(true);
    expect((lifecycle.dialogProps?.editingConnection as { id: string }).id).toBe(CONNECTION_ID);
  }, 15_000);

  it('connects a managed-key login whose old sealed password no longer opens', async () => {
    // Switching to a managed key leaves the previous password in storage and
    // the public-key form renders no password field, so the user has no way to
    // clear it. That residue is not part of the login: it must not block it.
    lifecycle.invoke.mockImplementation((command: string) => {
      if (command === 'credential_open') return Promise.reject(new Error('invalid tag'));
      if (command === 'ssh_connect') return Promise.resolve({ success: true });
      if (command === 'get_system_locale') return Promise.resolve('en-US');
      return Promise.resolve({});
    });
    saveConnection({
      authMethod: 'publickey',
      managedKeyId: 'SHA256:example',
      privateKeyPath: '',
      terminalOnly: false,
      password: SEALED_PASSWORD,
    });
    render(<App />);

    fireEvent.doubleClick(connectionRow());

    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(1), { timeout: 5000, interval: 50 });
    const [, args] = sshConnectCalls()[0] as [string, { request: Record<string, unknown> }];
    expect(args.request).toMatchObject({
      auth_method: 'publickey',
      managed_key_id: 'SHA256:example',
      password: null,
    });
    expect(JSON.stringify(args.request)).not.toContain('v1:');
    expect(lifecycle.toast.error).not.toHaveBeenCalled();
  }, 15_000);

  it('uses the decrypted secret when the editor saves with a blank password field', async () => {
    // The saved connection has no password yet, so opening it asks for input.
    saveConnection({ password: undefined });
    render(<App />);

    fireEvent.doubleClick(connectionRow());
    await vi.waitFor(() => expect(lifecycle.dialogProps?.open).toBe(true), { timeout: 5000, interval: 50 });
    expect(sshConnectCalls()).toHaveLength(0);

    // A sealed password appears (saved elsewhere), while the editor's password
    // field is still empty — the "keep the stored value" state.
    saveConnection();
    const onSave = lifecycle.dialogProps?.onSave as (config: unknown) => Promise<void>;
    await onSave({
      id: CONNECTION_ID,
      name: 'Menu Gateway',
      host: 'menu.example.com',
      port: 22,
      username: 'ops',
      protocol: 'SSH',
      authMethod: 'password',
      terminalOnly: true,
      password: '',
    });

    await vi.waitFor(() => expect(sshConnectCalls()).toHaveLength(1), { timeout: 5000, interval: 50 });
    const [, args] = sshConnectCalls()[0] as [string, { request: Record<string, unknown> }];
    expect(args.request.password).toBe(PLAINTEXT_PASSWORD);
    expect(JSON.stringify(args.request)).not.toContain('v1:');
  }, 15_000);
});
