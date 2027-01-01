import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TerminalGroupState } from '../lib/terminal-group-types';
import { defaultAppearanceSettings, saveAppearanceSettings, type TerminalAppearanceSettings } from '../lib/terminal-config';
import type { DesktopScalingMode } from '../lib/desktop-utils';
import { ConnectionStorageManager } from '../lib/connection-storage';
import { APP_SETTINGS_CHANGED_EVENT } from '../lib/keyboard-shortcuts';
import {
  TerminalTabPortalHost,
  TerminalTabPortalProvider,
} from '../components/terminal/terminal-tab-portals';

const lifecycle = vi.hoisted(() => ({
  mounted: vi.fn(),
  unmounted: vi.fn(),
  dispatch: vi.fn(),
  reconnect: vi.fn(),
  ptyProps: vi.fn(),
  desktopProps: vi.fn(),
  fileBrowserProps: vi.fn(),
}));

let mockState: TerminalGroupState;

vi.mock('../lib/terminal-group-context', () => ({
  useTerminalGroups: () => ({
    state: mockState,
    dispatch: lifecycle.dispatch,
  }),
}));

vi.mock('../lib/terminal-callbacks-context', () => ({
  useTerminalCallbacks: () => ({ onReconnectTab: lifecycle.reconnect }),
}));

vi.mock('../components/pty-terminal', async () => {
  const ReactModule = await import('react');

  return {
    PtyTerminal: ({ connectionId, appearance, protocol }: { connectionId: string; appearance: TerminalAppearanceSettings; protocol?: string }) => {
      ReactModule.useEffect(() => {
        lifecycle.mounted(connectionId);
        return () => lifecycle.unmounted(connectionId);
      }, [connectionId]);
      lifecycle.ptyProps(connectionId, appearance);

      return <div data-testid={`pty-${connectionId}`} data-protocol={protocol} />;
    },
  };
});

vi.mock('../components/file-browser-view', () => ({
  FileBrowserView: (props: unknown) => { lifecycle.fileBrowserProps(props); return <div />; },
}));

vi.mock('../components/desktop-viewer', () => ({
  DesktopViewer: (props: unknown) => { lifecycle.desktopProps(props); return <div />; },
}));

vi.mock('../components/file-editor-view', () => ({
  FileEditorView: () => <div />,
}));

const tabA = {
  id: 'tab-a',
  name: 'Server A',
  tabType: 'terminal' as const,
  connectionStatus: 'connected' as const,
  reconnectCount: 0,
};

const tabB = {
  id: 'tab-b',
  name: 'Server B',
  tabType: 'terminal' as const,
  connectionStatus: 'connected' as const,
  reconnectCount: 0,
};

function singleGroupState(): TerminalGroupState {
  return {
    groups: {
      '1': { id: '1', tabs: [tabA, tabB], activeTabId: tabA.id },
    },
    activeGroupId: '1',
    gridLayout: { type: 'leaf', groupId: '1' },
    nextGroupId: 2,
    tabToGroupMap: {
      [tabA.id]: '1',
      [tabB.id]: '1',
    },
  };
}

function splitGroupState(): TerminalGroupState {
  return {
    groups: {
      '1': { id: '1', tabs: [tabB], activeTabId: tabB.id },
      '2': { id: '2', tabs: [tabA], activeTabId: tabA.id },
    },
    activeGroupId: '2',
    gridLayout: {
      type: 'branch',
      direction: 'horizontal',
      children: [
        { type: 'leaf', groupId: '1' },
        { type: 'leaf', groupId: '2' },
      ],
      sizes: [50, 50],
    },
    nextGroupId: 3,
    tabToGroupMap: {
      [tabA.id]: '2',
      [tabB.id]: '1',
    },
  };
}

function PortalHosts({ split }: { split: boolean }) {
  return (
    <TerminalTabPortalProvider>
      <div data-testid="group-1">
        {!split && <TerminalTabPortalHost tabId={tabA.id} isActive />}
        <TerminalTabPortalHost tabId={tabB.id} isActive={split} />
      </div>
      {split && (
        <div data-testid="group-2">
          <TerminalTabPortalHost tabId={tabA.id} isActive />
        </div>
      )}
    </TerminalTabPortalProvider>
  );
}

describe('TerminalTabPortalProvider', () => {
  beforeEach(() => {
    lifecycle.mounted.mockClear();
    lifecycle.unmounted.mockClear();
    lifecycle.dispatch.mockClear();
    lifecycle.reconnect.mockClear();
    lifecycle.ptyProps.mockClear();
    lifecycle.desktopProps.mockClear();
    lifecycle.fileBrowserProps.mockClear();
    localStorage.clear();
    mockState = singleGroupState();
  });

  afterEach(() => { cleanup(); localStorage.clear(); });

  it('attaches only the selected file session’s controls when switching between two transfers', () => {
    mockState.groups['1'].tabs = [tabA, tabB].map((tab, index) => ({
      ...tab, tabType: 'file-browser', protocol: 'FTP', fileEndpoint: { port: 2100 + index, ftps: !!index },
    }));
    const hosts = (tabId: string) => <TerminalTabPortalProvider>
      <header data-testid="actions"><TerminalTabPortalHost tabId={tabId} isActive slot="file-actions" /></header>
      <TerminalTabPortalHost tabId={tabA.id} isActive={tabId === tabA.id} />
      <TerminalTabPortalHost tabId={tabB.id} isActive={tabId === tabB.id} />
    </TerminalTabPortalProvider>;
    const view = render(hosts(tabA.id));
    const [first, second] = lifecycle.fileBrowserProps.mock.calls.map(args => args[0]);
    const bar = screen.getByTestId('actions');
    expect(bar.contains(first.actionsHost)).toBe(true);
    expect(second.actionsHost.isConnected).toBe(false);
    expect(second).toMatchObject({ protocol: 'FTPS', port: 2101 });
    mockState.groups['1'].activeTabId = tabB.id;
    view.rerender(hosts(tabB.id));
    expect(first.actionsHost.isConnected).toBe(false);
    expect(bar.contains(second.actionsHost)).toBe(true);
    expect(bar.querySelectorAll('[data-file-actions]')).toHaveLength(1);
  });

  it('activates file commands only in the focused split group', () => {
    mockState = splitGroupState();
    mockState.groups['1'].tabs = [{ ...tabB, tabType: 'file-browser' }];
    mockState.groups['2'].tabs = [{ ...tabA, tabType: 'file-browser' }];
    const view = render(<PortalHosts split />);
    expect(lifecycle.fileBrowserProps).toHaveBeenCalledWith(expect.objectContaining({ connectionId: tabA.id, isActive: true }));
    expect(lifecycle.fileBrowserProps).toHaveBeenCalledWith(expect.objectContaining({ connectionId: tabB.id, isActive: false }));

    lifecycle.fileBrowserProps.mockClear();
    mockState = { ...mockState, activeGroupId: '1' };
    view.rerender(<PortalHosts split />);
    expect(lifecycle.fileBrowserProps).toHaveBeenCalledWith(expect.objectContaining({ connectionId: tabA.id, isActive: false }));
    expect(lifecycle.fileBrowserProps).toHaveBeenCalledWith(expect.objectContaining({ connectionId: tabB.id, isActive: true }));
  });

  it('marks unattended desktop retries so they cannot open a Mac password prompt', () => {
    mockState.groups['1'].tabs[0] = { ...tabA, tabType: 'desktop', protocol: 'VNC' };
    render(<PortalHosts split={false} />);
    const { onReconnect } = lifecycle.desktopProps.mock.calls[0][0];
    onReconnect(true);
    expect(lifecycle.reconnect).toHaveBeenLastCalledWith(tabA.id, true);
    onReconnect();
    expect(lifecycle.reconnect).toHaveBeenLastCalledWith(tabA.id, undefined);
  });

  it.each(['SFTP', 'FTP'])('preserves the saved connection when opening a file from a duplicate %s session', (protocol) => {
    mockState.groups['1'].tabs = [{ ...tabA, tabType: 'file-browser', protocol, originalConnectionId: 'saved-files' }];
    render(<PortalHosts split={false} />);
    const { onOpenInEditor } = lifecycle.fileBrowserProps.mock.lastCall![0];
    act(() => onOpenInEditor('/notes.txt', 'notes.txt'));
    expect(lifecycle.dispatch).toHaveBeenCalledWith({
      type: 'OPEN_EDITOR_TAB',
      tab: expect.objectContaining({ editorConnectionId: tabA.id, originalConnectionId: 'saved-files' }),
    });
  });

  it.each([undefined, 'saved-rdp'])('passes the saved RDP resolution using the original connection id: %s', (originalConnectionId) => {
    localStorage.setItem('r-shell-connections', JSON.stringify([
      { id: originalConnectionId || tabA.id, rdpResolution: '1920x1080' },
    ]));
    mockState.groups['1'].tabs[0] = { ...tabA, tabType: 'desktop', protocol: 'RDP', originalConnectionId };
    render(<PortalHosts split={false} />);
    expect(lifecycle.desktopProps).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: tabA.id, rdpResolution: '1920x1080',
    }));
  });

  it.each(['retina', '2560x1440', 'fit'])('keeps the live %s mode when the saved profile changes', (rdpResolution) => {
    localStorage.setItem('r-shell-connections', JSON.stringify([
      { id: 'saved-rdp', rdpResolution: '1920x1080' },
    ]));
    mockState.groups['1'].tabs[0] = {
      ...tabA, tabType: 'desktop', protocol: 'RDP', originalConnectionId: 'saved-rdp', rdpResolution,
    };
    render(<PortalHosts split={false} />);
    expect(lifecycle.desktopProps).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: tabA.id, rdpResolution,
    }));
  });

  it('remembers scaling for the saved RDP profile shared by its session tabs', () => {
    const profile = { name: 'Windows', host: 'rdp.example.test', port: 3389, username: 'user', protocol: 'RDP' };
    ConnectionStorageManager.saveConnectionWithId('saved-rdp', profile);
    ConnectionStorageManager.saveConnectionWithId('other-rdp', { ...profile, rdpScalingMode: 'fit' });
    mockState.groups['1'].tabs = [
      { ...tabA, tabType: 'desktop', protocol: 'RDP', originalConnectionId: 'saved-rdp' },
      { ...tabB, tabType: 'desktop', protocol: 'RDP', originalConnectionId: 'other-rdp' },
    ];
    const viewer = (id: string) => lifecycle.desktopProps.mock.calls
      .findLast(([props]) => props.connectionId === id)?.[0] as {
        rdpScalingMode: DesktopScalingMode;
        onScalingChange: (mode: DesktopScalingMode) => void;
      };
    const view = render(<PortalHosts split={false} />);
    expect(viewer(tabA.id).rdpScalingMode).toBe('fit');
    viewer(tabA.id).onScalingChange('native');
    viewer(tabB.id).onScalingChange('native');
    expect(ConnectionStorageManager.getConnection('saved-rdp')?.rdpLastScalingMode).toBe('native');
    expect(ConnectionStorageManager.getConnection('other-rdp')?.rdpLastScalingMode).toBeUndefined();

    view.unmount();
    render(<PortalHosts split={false} />);
    expect(viewer(tabA.id).rdpScalingMode).toBe('native');
    expect(viewer(tabB.id).rdpScalingMode).toBe('fit');
    expect(ConnectionStorageManager.getConnection(tabA.id)).toBeUndefined();
  });

  it('waits for a native stream before mounting its terminal with the selected protocol', () => {
    mockState.groups['1'].tabs[0] = { ...tabA, protocol: 'Telnet', connectionStatus: 'pending' };
    const view = render(<PortalHosts split={false} />);
    expect(screen.getByText('Opening connection…')).toBeTruthy();
    expect(lifecycle.mounted).not.toHaveBeenCalledWith(tabA.id);
    mockState.groups['1'].tabs[0] = { ...tabA, protocol: 'Telnet', connectionStatus: 'connecting' };
    mockState = { ...mockState, groups: { ...mockState.groups } };
    view.rerender(<PortalHosts split={false} />);
    expect(screen.getByTestId('pty-tab-a').dataset.protocol).toBe('Telnet');
  });

  it('starts a pending local tab only when visible and keeps it mounted after switching away', () => {
    mockState.groups['1'].tabs = [
      tabA,
      { ...tabB, tabType: 'local-terminal', connectionStatus: 'pending' },
    ];
    const view = render(<PortalHosts split={false} />);
    expect(lifecycle.mounted).not.toHaveBeenCalledWith(tabB.id);
    mockState = { ...mockState, groups: { '1': { ...mockState.groups['1'], activeTabId: tabB.id } } };
    view.rerender(<PortalHosts split={false} />);
    expect(lifecycle.mounted).toHaveBeenCalledWith(tabB.id);

    mockState = { ...mockState, groups: { '1': { ...mockState.groups['1'], activeTabId: tabA.id } } };
    view.rerender(<PortalHosts split={false} />);
    expect(lifecycle.unmounted).not.toHaveBeenCalledWith(tabB.id);
  });

  it('keeps live terminal components mounted when a tab moves to a new group', () => {
    const view = render(<PortalHosts split={false} />);

    expect(screen.getByTestId('pty-tab-a')).toBeTruthy();
    expect(screen.getByTestId('pty-tab-b')).toBeTruthy();
    expect(lifecycle.mounted).toHaveBeenCalledTimes(2);
    expect(lifecycle.unmounted).not.toHaveBeenCalled();

    mockState = splitGroupState();
    view.rerender(<PortalHosts split />);

    expect(screen.getByTestId('pty-tab-a')).toBeTruthy();
    expect(screen.getByTestId('pty-tab-b')).toBeTruthy();
    expect(lifecycle.mounted).toHaveBeenCalledTimes(2);
    expect(lifecycle.unmounted).not.toHaveBeenCalled();

    view.unmount();

    expect(lifecycle.unmounted).toHaveBeenCalledTimes(2);
    expect(lifecycle.unmounted).toHaveBeenCalledWith(tabA.id);
    expect(lifecycle.unmounted).toHaveBeenCalledWith(tabB.id);
  });

  it('reconnects only the active disconnected terminal on an unmodified R key', () => {
    const view = render(<PortalHosts split={false} />);

    expect(fireEvent.keyDown(screen.getByTestId('pty-tab-a'), { key: 'r' })).toBe(true);
    expect(lifecycle.reconnect).not.toHaveBeenCalled();

    mockState = {
      ...singleGroupState(),
      groups: {
        '1': {
          id: '1',
          tabs: [
            { ...tabA, connectionStatus: 'disconnected' },
            { ...tabB, connectionStatus: 'disconnected' },
          ],
          activeTabId: tabA.id,
        },
      },
    };
    view.rerender(<PortalHosts split={false} />);

    fireEvent.keyDown(screen.getByTestId('pty-tab-b'), { key: 'r' });
    fireEvent.keyDown(screen.getByTestId('pty-tab-a'), { key: 'r', ctrlKey: true });
    expect(lifecycle.reconnect).not.toHaveBeenCalled();

    expect(
      fireEvent.keyDown(screen.getByTestId('pty-tab-a'), { key: 'R', shiftKey: true }),
    ).toBe(false);
    expect(lifecycle.reconnect).toHaveBeenCalledOnce();
    expect(lifecycle.reconnect).toHaveBeenCalledWith(tabA.id);
  });

  it('updates the shared terminal appearance after saving settings without remounting', async () => {
    render(<PortalHosts split={false} />);
    expect(lifecycle.ptyProps).toHaveBeenCalledWith(tabA.id, defaultAppearanceSettings);
    const mountsBefore = lifecycle.mounted.mock.calls.length;
    lifecycle.ptyProps.mockClear();

    const next = { ...defaultAppearanceSettings, fontSize: 19, backgroundImage: 'data:image/png;base64,AAAA' };
    saveAppearanceSettings(next);
    await act(async () => {
      window.dispatchEvent(new Event(APP_SETTINGS_CHANGED_EVENT));
    });

    expect(lifecycle.ptyProps).toHaveBeenCalledWith(tabA.id, next);
    expect(lifecycle.ptyProps).toHaveBeenCalledWith(tabB.id, next);
    const appearanceA = lifecycle.ptyProps.mock.calls.find(([id]) => id === tabA.id)?.[1];
    const appearanceB = lifecycle.ptyProps.mock.calls.find(([id]) => id === tabB.id)?.[1];
    expect(appearanceA).toBe(appearanceB);
    expect(lifecycle.mounted.mock.calls.length).toBe(mountsBefore);
  });
});
