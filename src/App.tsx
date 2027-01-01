import { buildDesktopConnectRequest, desktopConnect, desktopTabDisplay, DesktopConnectCancelledError } from '@/lib/desktop-connect';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Folders, Layers, LayoutDashboard, Server, Settings } from 'lucide-react';
import type { PanelImperativeHandle } from 'react-resizable-panels';
import { useTranslation } from 'react-i18next';
import { folderPathFromArg } from './lib/connection-folder';
import { rememberWebAddress, useWebLauncher } from './lib/use-web-launcher';
import { useRecentConnections } from './lib/use-recent-connections';
import { useLazyTabs } from './lib/use-lazy-tabs';
import { isSshTerminalTab, reconcileSessionHealth, sessionStatusForDisplay } from './lib/session-health';
import { invoke } from '@tauri-apps/api/core';
import { listen, type EventCallback, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { TerminalBroadcastDialog } from '@/components/terminal/terminal-broadcast-dialog';
import type { SshDraft } from './lib/quick-connect';
import { MenuBar } from './components/menu-bar';
import { ConnectionManager } from './components/connection-manager';
import { DashboardSidebar } from './components/dashboard-sidebar';
import { NamedWorkspacesSidebar } from './components/named-workspaces-sidebar';
import { workspaceEndpoint, workspaceProfile } from './lib/named-workspaces';
import { DashboardProvider } from './lib/dashboard-context';
import { DASHBOARD_EDIT_CONNECTION_EVENT, DASHBOARD_NEW_CONNECTION_EVENT } from './lib/dashboard-config';
import { SessionMonitors } from './components/session-monitors';
import type { MonitorColumns } from './lib/monitor-config';
import { LogMonitor } from './components/log-monitor';
import { PortForwardingPanel } from './components/port-forwarding-panel';
import { initForwardStore } from './lib/port-forwarding';
import { forgetForwardSession } from './lib/forwarding-storage';
import { StatusBar } from './components/status-bar';
import { ConnectionDialog, ConnectionConfig } from './components/connection-dialog';
import { HostKeyChangedDialog } from './components/host-key-changed-dialog';
import { SettingsModal } from './components/settings-modal';
import { EditorDirectory } from './components/editor-directory';
import { IntegratedFileBrowser } from './components/integrated-file-browser';
import { QuickCommandsPanel } from './components/quick-commands-panel';
import { WelcomeScreen } from './components/welcome-screen';
import { AppBackground } from './components/app-background';
import { useAppearanceSettings } from './lib/use-appearance-settings';
import { UpdateChecker, type UpdateAnnouncement } from './components/update-checker';
import { toConnectionConfig } from './lib/connection-config';
import { buildFtpConnectRequest } from './lib/ftp-connect-request';
import { type ConnectionData, ActiveConnectionsManager, ConnectionStorageManager, connectionHasCredentials, connectionRestoresUnattended, getStorageCorruption, markSealFailed, clearSealFailed } from './lib/connection-storage';
import { beginConnect, endConnect, nextDuplicateId } from './lib/connect-guard';
import { ConnectionProfileManager } from './lib/connection-profiles';
import { openConnectionSecrets, sealLegacySecrets, sealSecret, isLegacyPlaintext, CONNECT_SECRET_FIELDS, SECRET_FIELDS } from './lib/credential-crypto';
import type { DetachedSession } from './components/connection-manager';
import { isDesktopProtocol, isStreamProtocol, isSupportedProtocol } from './lib/protocol-config';
import { isMacScreenSharing, validMacLogin } from './lib/vnc-auth';
import { closeTerminalStream, getStreamSource, openTerminalStream, type StreamSource } from './lib/terminal-stream';
import { buildSftpConnectRequest, getConnectionTimeoutSetting } from './lib/ssh-connect-request';
import type { OpenSecretsOptions } from '@/lib/login-secrets';
import { useSshLogin, type LoginOutcome } from '@/lib/use-ssh-login';
import { allowsBackgroundLogin } from '@/lib/login-policy';
import { sftpConnect, cancelSshConnect, sshRouteTimeoutMs, SshConnectionError } from '@/lib/ssh-auth-flow';
import { SshKeyUnlockDialog } from './components/ssh-key-unlock-dialog';
import { registerRestoration, clearAllRestorations } from './lib/restoration-manager';
import { requestDetach } from './lib/terminal-detach-registry';
import { useLayout } from './lib/layout-context';
import { LayoutProvider } from './lib/layout-provider';
import {
  APP_SETTINGS_CHANGED_EVENT,
  createCommandShortcuts,
  dispatchShortcutCommand,
  focusedFindCommand,
  createLayoutShortcuts,
  createSplitViewShortcuts,
  isShortcutRecording,
  useKeyboardShortcuts,
} from './lib/keyboard-shortcuts';
import { loadShortcutBindings } from './lib/shortcut-registry';
import type { ShortcutBindings, ShortcutCommandId } from './lib/shortcut-registry';
import { announce } from './lib/live-announcer';
import { TerminalGroupProvider, useTerminalGroups } from './lib/terminal-group-context';
import { TerminalCallbacksProvider } from './lib/terminal-callbacks-context';
import { GridRenderer } from './components/terminal/grid-renderer';
import { ErrorBoundary } from './components/error-boundary';
import { isInteractiveTerminalTab, type TerminalTab } from './lib/terminal-group-types';
import { getTabDisplayName, getTerminalTabLabel } from './lib/terminal-group-utils';
import { closeLocalShell } from './lib/local-shell-runtime';
import { Toaster } from './components/ui/sonner';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './components/ui/alert-dialog';
import { buttonVariants } from './components/ui/button-variants';
import { notify } from '@/lib/notifications';
import { dispatchTerminalCommand, type TerminalCommand } from './lib/terminal-commands';
import { OPEN_SETTINGS_EVENT, QUICK_CONNECT_EVENT } from './lib/app-events';
import {
  addOpenEditor,
  EDITOR_WINDOW_CHANGED_EVENT,
  loadOpenEditors,
  removeOpenEditor,
  type EditorWindowEventPayload,
} from './lib/editor-windows-store';
import { createEditorTab } from './lib/editor-tabs';
import { useEditorTabs } from './lib/editor-tabs-context';
import { EditorTabsProvider } from './lib/editor-tabs-provider';
import {
  effectiveConnectTimeoutMs,
  effectiveOverallTimeoutMs,
  RESTORE_PACING_TIMEOUT_MS,
} from './lib/restore-timing';
import { isRestoreSessionsOnStartupEnabled } from './lib/startup-restore';

import { FILE_PANEL } from '@/lib/layout-config';
import { pruneFileSessions } from '@/lib/file-browser-session';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from './components/ui/resizable';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './components/ui/tabs';

interface ConnectionNode {
  id: string;
  name: string;
  type: 'folder' | 'connection';
  path?: string;
  protocol?: string;
  host?: string;
  port?: number;
  username?: string;
  isConnected?: boolean;
  children?: ConnectionNode[];
  isExpanded?: boolean;
}

/** Race a promise against a timeout; rejects with a clear message on expiry. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timeout: ${label} did not complete within ${ms / 1000}s`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

// A broken or missing reference must take the same repair path as an
// unconfigured password. Never send a stale inline value or leave plaintext
// in the edit form when a later hop fails to open.
async function prepareSavedConnection(connection: ConnectionData, interactive = true) {
  if (connection.askForPassword && connection.authMethod !== 'keyboard-interactive') return false;
  if (!interactive && (!allowsBackgroundLogin(connection) || !connectionRestoresUnattended(connection))) return false;
  const opened = { ...connection };
  try {
    await openConnectionSecrets(opened);
  } catch (error) {
    if (interactive && error instanceof Error && error.message) notify.error(error.message);
    return false;
  }
  if (!connectionHasCredentials(opened)) return false;
  if (isMacScreenSharing(opened) && !validMacLogin(opened)) return false;
  Object.assign(connection, opened);
  return true;
}

function fileEndpoint({ port, protocol, ftpsEnabled }: Pick<ConnectionData, 'port' | 'protocol' | 'ftpsEnabled'>) {
  return { port: port || (protocol === 'SFTP' ? 22 : 21), ftps: protocol === 'FTP' && !!ftpsEnabled };
}

function tabConnection({ name, host, username, protocol, terminalOnly }: ConnectionConfig) {
  const tabType: TerminalTab['tabType'] = isDesktopProtocol(protocol) ? 'desktop'
    : protocol === 'SFTP' || protocol === 'FTP' ? 'file-browser' : 'terminal';
  return { name, host, username, protocol, tabType, terminalOnly: !!terminalOnly };
}

// The viewer uses the tab's protocol to select its rendering and input paths.
function desktopTransportChanged(tab: TerminalTab, protocol: string): boolean {
  return tab.tabType === 'desktop' ? tab.protocol !== protocol : isDesktopProtocol(protocol);
}

// A subscription can finish registering after the effect has been cleaned up.
// Stop delivering events immediately and release a late listener when it arrives.
function listenUntilCleanup<T>(name: string, handler: EventCallback<T>) {
  let disposed = false;
  let unlisten: UnlistenFn | undefined;
  listen<T>(name, event => {
    if (!disposed) handler(event);
  }).then(stop => {
    if (disposed) stop();
    else unlisten = stop;
  }).catch(() => console.warn(`Could not subscribe to ${name}`));
  return () => {
    disposed = true;
    unlisten?.();
  };
}

function AppContent() {
  const { t } = useTranslation();
  const appearance = useAppearanceSettings();
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const updateWidth = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', updateWidth);
    return () => window.removeEventListener('resize', updateWidth);
  }, []);
  // The panel wrapper uses percentages. Resolve readable sidebar widths before
  // the first layout, and cap them so small windows still have a main area.
  const leftSidebarMinSize = Math.min(35, 214 / Math.max(windowWidth - 56, 1) * 100);
  const rightSidebarMinSize = Math.min(35, 238 / Math.max(windowWidth - 56, 1) * 100);
  const leftSidebarRef = useRef<PanelImperativeHandle | null>(null);
  const rightSidebarRef = useRef<PanelImperativeHandle | null>(null);
  const [selectedConnection, setSelectedConnection] = useState<ConnectionNode | null>(null);

  // Terminal group state from context
  const { state, dispatch, activeGroup, activeTab, activeConnection } = useTerminalGroups();
  const [normalSection, setNormalSection] = useState(activeTab?.tabType === 'dashboard' ? 'dashboards' : 'connections');
  const editorTabs = useEditorTabs()!;
  const { confirmCloseTabs, focusTab } = editorTabs;
  const workingDirectorySequenceRef = useRef(0);
  // Fresh mirror of `state` for the mount-only restore effect (empty deps):
  // the closure's `state` is a mount-time snapshot, but the restore loop may
  // take minutes, during which the user can switch/split groups. Reading via
  // this ref keeps the ADD_TAB target group current.
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);
  const [terminalWorkingDirectories, setTerminalWorkingDirectories] = useState<
    Record<string, { path: string; sequence: number }>
  >({});

  const handleWorkingDirectoryChange = useCallback((connectionId: string, path: string) => {
    setTerminalWorkingDirectories((previous) => ({
      ...previous,
      [connectionId]: {
        path,
        sequence: ++workingDirectorySequenceRef.current,
      },
    }));
  }, []);

  // Modal states
  const [broadcastOpen, setBroadcastOpen] = useState(false);
  const [sshDraft, setSshDraft] = useState<SshDraft>();
  const [connectionDialogOpen, setConnectionDialogOpen] = useState(false);
  const [connectionInitialFolder, setConnectionInitialFolder] = useState<string | undefined>();
  const [showLocalShellSettings, setShowLocalShellSettings] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  // Sessions-still-connected quit prompt: the backend quit guard emits
  // `confirm-quit-sessions` with the active session count when quitting
  // would tear down live SSH or remote desktop work (quit_guard.rs).
  const [sessionQuitCount, setSessionQuitCount] = useState<number | null>(null);
  const { openWeb, confirmation: webConfirmation } = useWebLauncher();
  const [editingWebConnection, setEditingWebConnection] = useState<ConnectionData | null>(null);
  const [editingConnection, setEditingConnection] = useState<ConnectionConfig | null>(null);
  // Track whether the edit dialog was opened due to a failed connection attempt (double-click)
  // vs. direct edit (right-click). When non-null and matches saved config id, auto-connect after save.
  const [pendingConnectionId, setPendingConnectionId] = useState<string | null>(null);
  // Incremented after any save/connect dialog close to trigger sidebar refresh
  const [connectionSaveTrigger, setConnectionSaveTrigger] = useState(0);
  const [updateCheckSignal, setUpdateCheckSignal] = useState(0);
  // MenuBar update pill state, fed by UpdateChecker's announcement callback.
  const [updateAnnouncement, setUpdateAnnouncement] = useState<UpdateAnnouncement | null>(null);
  // Incremented when the MenuBar pill is clicked to open the update dialog.
  const [updateDialogSignal, setUpdateDialogSignal] = useState(0);
  // Effective shortcut bindings (shortcut-registry defaults + the sparse
  // user overrides from Settings → Keyboard). Refreshed whenever settings are
  // saved anywhere (same event the engine's memoized accelerator key reacts
  // to, so rebinding takes effect without an app restart).
  const [shortcutBindings, setShortcutBindings] = useState<ShortcutBindings>(
    () => loadShortcutBindings(),
  );

  // Xshell-style detached (background) sessions. Tabs that were detached via
  // the detach command keep their SSH connection + PTY alive in the backend; this list
  // lets the user re-attach or terminate them.
  const [detachedSessions, setDetachedSessions] = useState<DetachedSession[]>([]);

  // Right sidebar tab & log monitor integration
  const rightSidebar = useLazyTabs("monitor");
  const selectRightTab = rightSidebar.select;
  // The sidebar is removed for file, desktop, and dashboard tabs. Keep the
  // monitor portal's container stable and reattach it when the sidebar returns.
  const [monitorHost] = useState(() => {
    const node = document.createElement('div');
    node.className = 'h-full';
    return node;
  });
  const attachMonitorHost = useCallback((slot: HTMLDivElement | null) => {
    if (!slot) return;
    slot.appendChild(monitorHost);
    return () => monitorHost.remove();
  }, [monitorHost]);
  const [externalLogPath, setExternalLogPath] = useState<string | undefined>();
  const [externalLogPathKey, setExternalLogPathKey] = useState(0);

  // Restoration state: restored tabs that have not been connected yet. Only
  // the tab that was active in each group reconnects at startup; the rest
  // stay `pending` in the restored layout and reconnect when first activated
  // (Chrome-style lazy session restore).
  const lazyRestoreTabIdsRef = useRef(new Set<string>());
  // Claiming a tab consumes its lazy trigger, not its target. Failed attempts
  // must still notice if the profile changes before the next manual Connect.
  const workspaceTargetsRef = useRef(new Map<string, string>());
  const { login, displays, cancel: cancelLogin, answer, unsaved, active: activeLogins } = useSshLogin();
  // Pending tabs whose last connect failed or whose restore timed out. They
  // show a Connect action instead of the "waiting" placeholder, because
  // nothing is actually in flight for them anymore.
  const [failedPendingTabIds, setFailedPendingTabIds] = useState<ReadonlySet<string>>(() => new Set());
  // The exact tab whose Connect/Reconnect opened the credentials dialog, so
  // handleSaveConnection reconnects that tab. Matching by connection id alone
  // misses primary tabs (no originalConnectionId) and is ambiguous for
  // duplicates.
  const [pendingReconnectTabId, setPendingReconnectTabId] = useState<string | null>(null);
  // Keep asynchronous stream and SFTP callbacks from reopening closed tabs.
  const liveTabIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const tabs = Object.values(state.groups).flatMap(group => group.tabs);
    liveTabIdsRef.current = new Set(tabs.map(tab => tab.id));
    for (const tab of tabs) {
      if (!tab.workspacePending) workspaceTargetsRef.current.delete(tab.id);
    }
  }, [state.groups]);

  // Layout management
  const {
    layout: savedLayout,
    toggleLeftSidebar: toggleSavedNavigation,
    toggleRightSidebar,
    toggleBottomPanel,
    toggleZenMode,
    setLeftSidebarSize,
    setRightSidebarSize,
    setBottomPanelSize,
    applyPreset,
  } = useLayout();

  // Collect all tabs across all groups for compatibility with existing features
  const allTabs = useMemo(() => {
    return Object.values(state.groups).flatMap(g => g.tabs);
  }, [state.groups]);

  // Forwarding runs belong to terminal sessions. An editor can also point
  // at a duplicate session, whose saved connection ID differs from its tab ID.
  const ownerTab = allTabs.find(tab => tab.id === activeConnection?.connectionId);
  const activeSshTab = ownerTab && isSshTerminalTab(ownerTab) ? ownerTab : undefined;

  // Standalone transfers use the full width by default. Opening the tree
  // here must not overwrite the user's terminal layout or move a split.
  const isFileBrowserTab = activeTab?.tabType === 'file-browser';
  const standaloneFiles = isFileBrowserTab && state.gridLayout.type === 'leaf' && activeTab.connectionStatus !== 'pending';
  const editorMode = activeTab?.tabType === 'editor' && !!activeTab.editorFilePath
    && !!activeTab.editorConnectionId && !activeSshTab?.terminalOnly && state.gridLayout.type === 'leaf';
  const [editorSection, setEditorSection] = useState('editor-files');
  const [editorNavigation, setEditorNavigation] = useState(true);
  const leftSidebarTab = editorMode ? editorSection : normalSection;
  const [fileNavigation, setFileNavigation] = useState(false);
  const layout = standaloneFiles || editorMode
    ? { ...savedLayout, leftSidebarVisible: (editorMode ? editorNavigation : fileNavigation) && !savedLayout.zenMode }
    : savedLayout;
  const toggleLeftSidebar = useCallback(() => {
    if (editorMode) setEditorNavigation(visible => !visible);
    else if (standaloneFiles) setFileNavigation(visible => !visible);
    else toggleSavedNavigation();
  }, [standaloneFiles, editorMode, toggleSavedNavigation]);

  const leftSidebarSize = layout.leftSidebarVisible
    ? Math.min(35, Math.max(layout.leftSidebarSize, leftSidebarMinSize))
    : 0;
  // Stored sidebar sizes are percentages of the full workspace. The tools
  // panel now shares a resize group with the terminal area to its left.
  const workspaceFraction = (100 - leftSidebarSize) / 100;
  const mainMinSize = 30 / workspaceFraction;
  const rightSizeInGroup = Math.min(100 - mainMinSize, Math.max(layout.rightSidebarSize, rightSidebarMinSize) / workspaceFraction);

  const handleMonitorColumnsChange = useCallback((columns: MonitorColumns) => {
    const panel = rightSidebarRef.current;
    // The column controls express an explicit layout choice even though
    // this resize is imperative. Save the clamped width after the panel fits.
    const width = columns * 260 + (columns - 1) * 16 + 17;
    if (columns < 2 || !panel || panel.getSize().inPixels >= width) return;
    panel.resize(`${width}px`);
    requestAnimationFrame(() => {
      if (rightSidebarRef.current === panel) setRightSidebarSize(panel.getSize().asPercentage * workspaceFraction);
    });
  }, [setRightSidebarSize, workspaceFraction]);

  // On the first exit from Zen the inner group can briefly span the
  // entire window. Restore the saved share after navigation takes its
  // space. Never feed a size back while dragging a separator.
  const wasZen = useRef(layout.zenMode);
  useEffect(() => {
    const leavingZen = wasZen.current && !layout.zenMode;
    wasZen.current = layout.zenMode;
    if (!leavingZen || !layout.leftSidebarVisible || !layout.rightSidebarVisible) return;

    const saved = layout.rightSidebarSize;
    requestAnimationFrame(() => {
      const left = leftSidebarRef.current?.getSize().asPercentage;
      if (left !== undefined && left < 100) rightSidebarRef.current?.resize(`${saved * 100 / (100 - left)}%`);
    });
  }, [layout.zenMode, layout.leftSidebarVisible, layout.rightSidebarVisible, layout.rightSidebarSize]);

  // Persist only completed pointer/keyboard drags for the sidebars. Mounting
  // at a narrow width must not replace preferences with temporary minimums.
  // Writing panel sizes on every move instead
  // (v3's `onResize`) fed a changed `defaultSize` back into the group mid-drag,
  // which made v4 re-derive the layout from constraints and froze the
  // separator after the first pixel of travel.
  const handleNavigationLayout = useCallback((next: Record<string, number>) => {
    if (next['left-sidebar'] !== undefined) setLeftSidebarSize(next['left-sidebar']);
  }, [setLeftSidebarSize]);

  const handleToolsLayout = useCallback((next: Record<string, number>) => {
    if (next['right-sidebar'] !== undefined) setRightSidebarSize(next['right-sidebar'] * workspaceFraction);
  }, [setRightSidebarSize, workspaceFraction]);

  const revealFileRef = useRef<((path: string) => void) | null>(null);
  const [filesTarget, setFilesTarget] = useState<{ id: string; path: string }>();
  useEffect(() => {
    if (!filesTarget) return;
    // PTY activation fits the xterm in its first frame. Explicit return to the
    // list takes focus afterwards, only while this exact session is active.
    const frame = requestAnimationFrame(() => {
      if (activeTab?.id === filesTarget.id) revealFileRef.current?.(filesTarget.path);
      setFilesTarget(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [activeTab?.id, filesTarget]);

  const filePanelRef = useRef<PanelImperativeHandle | null>(null);
  const previousFileSize = useRef<number>(FILE_PANEL.initial);
  function handleApplyPreset(name: string) {
    const preset = applyPreset(name);
    if (preset.zenMode) return;
    if (standaloneFiles) setFileNavigation(preset.leftSidebarVisible);
    if (editorMode) setEditorNavigation(preset.leftSidebarVisible);
    // defaultSize only seeds newly mounted panels. Apply the same preset to
    // dividers that survived the change, without remounting their sessions.
    requestAnimationFrame(() => {
      const width = document.getElementById('workspace-layout')?.clientWidth ?? 0;
      if (width) {
        leftSidebarRef.current?.resize(`${width * preset.leftSidebarSize / 100}px`);
        rightSidebarRef.current?.resize(`${width * preset.rightSidebarSize / 100}px`);
      }
      previousFileSize.current = FILE_PANEL.initial;
      filePanelRef.current?.resize(`${preset.bottomPanelSize}%`);
    });
  }
  const toggleFilePanelHeight = () => {
    const panel = filePanelRef.current;
    if (!panel) return;
    const size = panel.getSize().asPercentage;
    if (size >= FILE_PANEL.max - 0.1) {
      panel.resize(`${previousFileSize.current}%`);
    } else {
      previousFileSize.current = size;
      panel.resize(`${FILE_PANEL.max}%`);
    }
  };
  const handleVerticalLayout = useCallback((next: Record<string, number>) => {
    if (next['file-browser'] !== undefined) setBottomPanelSize(next['file-browser']);
  }, [setBottomPanelSize]);

  useEffect(() => {
    const liveIds = new Set(allTabs.map(tab => tab.id));
    for (const session of detachedSessions) liveIds.add(session.connectionId);
    pruneFileSessions(liveIds);
  }, [allTabs, detachedSessions]);

  const connectionNames = useMemo(() => {
    const owners = allTabs.filter(isSshTerminalTab);
    return Object.fromEntries([
      ...detachedSessions.map(session => [session.connectionId, session.name] as const),
      ...owners.map(tab => [tab.id, getTabDisplayName(tab, owners)] as const),
    ]);
  }, [allTabs, detachedSessions]);

  // Memoized set of active connection IDs — stable reference prevents
  // ConnectionManager from rebuilding its tree on every parent render.
  const activeConnectionIds = useMemo(
    () => new Set(allTabs.filter(tab => tab.connectionStatus === 'connected'
      && tab.tabType !== 'editor' && tab.tabType !== 'local-terminal' && tab.tabType !== 'dashboard')
      .map(tab => tab.originalConnectionId ?? tab.id)),
    [allTabs],
  );

  const activeTerminalId = activeTab
    && isInteractiveTerminalTab(activeTab)
    && activeTab.connectionStatus !== 'pending'
    ? activeTab.id
    : null;

  const runActiveTerminalCommand = useCallback((command: TerminalCommand) => {
    if (activeTerminalId) {
      dispatchTerminalCommand(activeTerminalId, command);
    }
  }, [activeTerminalId]);

  useEffect(() => {
    const refreshShortcutBindings = () => {
      setShortcutBindings(loadShortcutBindings());
    };

    window.addEventListener(APP_SETTINGS_CHANGED_EVENT, refreshShortcutBindings);
    window.addEventListener('storage', refreshShortcutBindings);
    return () => {
      window.removeEventListener(APP_SETTINGS_CHANGED_EVENT, refreshShortcutBindings);
      window.removeEventListener('storage', refreshShortcutBindings);
    };
  }, []);

  // Latest tabs snapshot for the health poll below — kept in a ref so the
  // interval isn't torn down and recreated on every group-state change.
  const allTabsRef = useRef(allTabs);
  useEffect(() => {
    allTabsRef.current = allTabs;
  }, [allTabs]);

  // Periodically reconcile terminal tab status against backend session
  // health (issue #87 backstop: SFTP/monitor can keep the SSH session alive
  // while the PTY pipeline is gone, leaving a lying "Connected" badge).
  useEffect(() => {
    const HEALTH_POLL_INTERVAL_MS = 30_000;
    const interval = window.setInterval(() => {
      void reconcileSessionHealth(
        allTabsRef.current,
        (connectionId) =>
          invoke('get_session_health', { connectionId }),
        (tabId) => dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'disconnected' }),
      );
    }, HEALTH_POLL_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [dispatch]);

  const cancelPendingTerminalConnect = useCallback((tab: TerminalTab) => {
    lazyRestoreTabIdsRef.current.delete(tab.id);
    if (isSshTerminalTab(tab)) cancelLogin(tab.id, true);
    else if (tab.protocol === 'SFTP') cancelSshConnect(tab.id);
  }, [cancelLogin]);

  // Tear down whatever the backend holds for a tab that is being removed.
  // Tabs created from the connection dialog use `config.id`; sidebar and
  // duplicate tabs use `${connectionId}-dup-…` — either way every tab owns
  // its own session, so disconnecting here never takes down another tab's
  // connection.
  const disconnectTabBackend = useCallback((tab: TerminalTab, remainingTabs: TerminalTab[], released: Set<string>) => {
    if (tab.tabType === 'dashboard') return;
    if (isStreamProtocol(tab.protocol)) {
      void closeTerminalStream(tab.id).catch(error => notify.error(t('terminalStream.ioError', { message: String(error) })));
      return;
    }
    if (tab.tabType === 'local-terminal') {
      void closeLocalShell(tab.id).catch(error => notify.error(t('localShell.closeFailed'), { description: String(error) }));
      return;
    }
    if (tab.tabType === 'desktop') {
      // Desktop sessions are established by desktop_connect and live in their
      // own backend map, not with the PTY/SSH connections.
      void invoke('desktop_disconnect', { connectionId: tab.id }).catch(() => {
        // No session (connect failed or still in flight).
      });
      return;
    }

    // Editors share their source connection. Only its last user may
    // disconnect it, including a detached terminal or a file browser.
    const connectionId = tab.editorConnectionId ?? tab.id;
    if (tab.tabType !== 'editor') cancelPendingTerminalConnect(tab);
    if (released.has(connectionId)
      || remainingTabs.some(item => item.id === connectionId)
      || detachedSessions.some(session => session.connectionId === connectionId)) return;
    if (isSshTerminalTab(tab)) forgetForwardSession(connectionId);
    if (remainingTabs.some(item => item.editorConnectionId === connectionId)
      || loadOpenEditors().some(editor => editor.connectionId === connectionId)) {
      // An editor may retain the SSH session after its terminal closes, but
      // must not inherit that terminal's listeners.
      if (isSshTerminalTab(tab)) {
        void invoke('stop_forwards_for_session', { sessionId: connectionId }).catch(error =>
          notify.error(t('portForwarding.stopFailed'), { description: String(error) }));
      }
      return;
    }
    released.add(connectionId);
    const command = tab.protocol === 'SFTP' ? 'sftp_standalone_disconnect'
      : tab.protocol === 'FTP' ? 'ftp_disconnect' : 'ssh_disconnect';
    void invoke(command, { connection_id: connectionId }).catch(() => {});
  }, [cancelPendingTerminalConnect, detachedSessions, t]);

  const removeTabs = useCallback((tabIds: string[]) => {
    const closing = new Set(tabIds);
    const currentTabs = Object.values(stateRef.current.groups).flatMap(group => group.tabs);
    const remaining = currentTabs.filter(tab => !closing.has(tab.id));
    const released = new Set<string>();
    for (const tab of currentTabs) {
      if (!closing.has(tab.id)) continue;
      lazyRestoreTabIdsRef.current.delete(tab.id);
      workspaceTargetsRef.current.delete(tab.id);
      const groupId = stateRef.current.tabToGroupMap[tab.id];
      dispatch({ type: 'REMOVE_TAB', groupId, tabId: tab.id });
      disconnectTabBackend(tab, remaining, released);
    }
    const activeId = stateRef.current.groups[stateRef.current.activeGroupId]?.activeTabId;
    const closingEditor = currentTabs.find(tab => tab.id === activeId && closing.has(tab.id) && tab.tabType === 'editor');
    const ownerId = closingEditor?.editorConnectionId;
    const owner = ownerId && remaining.find(tab => tab.id === ownerId);
    if (ownerId && owner && !remaining.some(tab => tab.editorConnectionId === ownerId)) {
      const groupId = stateRef.current.tabToGroupMap[ownerId];
      dispatch({ type: 'ACTIVATE_GROUP', groupId });
      dispatch({ type: 'ACTIVATE_TAB', groupId, tabId: ownerId });
      // Reveal only when the panel is already open. Closing a tab must
      // preserve a hidden panel or Zen mode.
      if (closingEditor.editorFilePath && isSshTerminalTab(owner)) {
        setFilesTarget({ id: ownerId, path: closingEditor.editorFilePath });
      }
    }
    if (remaining.length === 0) ActiveConnectionsManager.clearActiveConnections();
  }, [dispatch, disconnectTabBackend]);

  // An exited shell owns a terminal tab. Its teardown can finish even while
  // another tab is waiting for the user to confirm an unsaved editor.
  const handleShellExit = useCallback((tabId: string) => removeTabs([tabId]), [removeTabs]);

  const closingTabIds = useRef(new Set<string>());
  const handleCloseTabs = useCallback(async (tabIds: string[]) => {
    if (tabIds.some(id => closingTabIds.current.has(id))) return;
    tabIds.forEach(id => closingTabIds.current.add(id));
    try {
      if (await confirmCloseTabs(tabIds)) removeTabs(tabIds);
    } finally {
      tabIds.forEach(id => closingTabIds.current.delete(id));
    }
  }, [confirmCloseTabs, removeTabs]);

  const handleCloseTab = useCallback((tabId: string) => handleCloseTabs([tabId]), [handleCloseTabs]);

  const handleCloseAllTabs = useCallback((groupId: string) => {
    const group = stateRef.current.groups[groupId];
    if (group) return handleCloseTabs(group.tabs.map(tab => tab.id));
  }, [handleCloseTabs]);

  const handleCloseActiveTab = useCallback(() => {
    if (!activeGroup) return;

    if (!activeGroup.activeTabId) {
      if (allTabs.length > 0) {
        // A split creates and activates an empty group. Ctrl+W on that split
        // should discard the split, not take the whole window down while
        // other splits still hold sessions.
        dispatch({ type: 'REMOVE_GROUP', groupId: activeGroup.id });
        return;
      }
      // No terminal tabs left: close the main window itself (Terminal.app /
      // VS Code close their window when Cmd+W hits an empty session list).
      // On macOS the CloseRequested handler in lib.rs turns this into a
      // hide: the app keeps running and the Dock reopens the same webview;
      // on Windows/Linux the process exits with the last window per
      // platform convention. Every close entry point (keyboard shortcut,
      // web menu and macOS menu close_connection) converges here.
      // Window lookup can throw outside Tauri, and the native close can reject.
      void Promise.resolve().then(() => getCurrentWindow().close()).catch(() => {});
      return;
    }

    void handleCloseTab(activeGroup.activeTabId);
  }, [activeGroup, allTabs.length, dispatch, handleCloseTab]);

  // Keyboard shortcuts: layout + split view
  const splitViewShortcuts = useCallback(() => {
    const groupIds = Object.keys(state.groups);
    const moveTab = (delta: -1 | 1) => {
      if (!activeGroup) return;
      // A keyboard-focused tab header can differ from the tab displayed in the pane.
      const header = document.activeElement?.closest<HTMLElement>('[data-tab-bar-group] [data-tab-id]');
      const tabId = header?.dataset.tabId ?? activeGroup.activeTabId;
      const fromIndex = activeGroup.tabs.findIndex(tab => tab.id === tabId);
      const toIndex = fromIndex + delta;
      if (fromIndex === -1 || toIndex < 0 || toIndex >= activeGroup.tabs.length) return;
      dispatch({ type: 'REORDER_TAB', groupId: activeGroup.id, fromIndex, toIndex });
      announce(t('terminal.a11y.tabMovedToPosition', {
        position: toIndex + 1,
        total: activeGroup.tabs.length,
      }));
    };
    return createSplitViewShortcuts(
      {
        splitRight: () => {
          if (state.activeGroupId) {
            dispatch({ type: 'SPLIT_GROUP', groupId: state.activeGroupId, direction: 'right' });
          }
        },
        splitDown: () => {
          if (state.activeGroupId) {
            dispatch({ type: 'SPLIT_GROUP', groupId: state.activeGroupId, direction: 'down' });
          }
        },
        focusGroup: (index: number) => {
          if (index < groupIds.length) {
            dispatch({ type: 'ACTIVATE_GROUP', groupId: groupIds[index] });
          }
        },
        closeTab: () => {
          handleCloseActiveTab();
        },
        nextTab: () => {
          if (activeGroup && activeGroup.activeTabId && activeGroup.tabs.length > 1) {
            const currentIndex = activeGroup.tabs.findIndex(t => t.id === activeGroup.activeTabId);
            const nextIndex = (currentIndex + 1) % activeGroup.tabs.length;
            dispatch({ type: 'ACTIVATE_TAB', groupId: activeGroup.id, tabId: activeGroup.tabs[nextIndex].id });
          }
        },
        prevTab: () => {
          if (activeGroup && activeGroup.activeTabId && activeGroup.tabs.length > 1) {
            const currentIndex = activeGroup.tabs.findIndex(t => t.id === activeGroup.activeTabId);
            const prevIndex = (currentIndex - 1 + activeGroup.tabs.length) % activeGroup.tabs.length;
            dispatch({ type: 'ACTIVATE_TAB', groupId: activeGroup.id, tabId: activeGroup.tabs[prevIndex].id });
          }
        },
        moveTabLeft: () => moveTab(-1),
        moveTabRight: () => moveTab(1),
      },
      shortcutBindings,
    );
  }, [state.activeGroupId, state.groups, activeGroup, dispatch, handleCloseActiveTab, shortcutBindings, t]);

  const layoutShortcuts = useMemo(() => createLayoutShortcuts({
    toggleLeftSidebar,
    toggleRightSidebar,
    toggleBottomPanel,
    toggleZenMode,
  }, shortcutBindings), [toggleLeftSidebar, toggleRightSidebar, toggleBottomPanel, toggleZenMode, shortcutBindings]);

  // Save active connections when tabs change (for restore on next launch)
  useEffect(() => {
    // Local shells and dashboards restore directly from the workspace layout.
    const persistableTabs = allTabs.filter(tab => tab.tabType !== 'editor' && tab.tabType !== 'dashboard' && tab.tabType !== 'local-terminal');
    if (persistableTabs.length > 0) {
      const activeConnections = persistableTabs.map((tab, index) => ({
        tabId: tab.id,
        connectionId: tab.id,
        order: index,
        originalConnectionId: tab.originalConnectionId,
        tabType: tab.tabType as Exclude<TerminalTab['tabType'], 'dashboard' | 'local-terminal'>,
        protocol: tab.protocol,
      }));
      ActiveConnectionsManager.saveActiveConnections(activeConnections);
    } else {
      ActiveConnectionsManager.clearActiveConnections();
    }
  }, [allTabs]);

  // Keep runtime updates available even while the sidebar is unmounted.
  // Previous live SOCKS listeners do not imply "start on connect".
  useEffect(() => initForwardStore(), []);

  // One-time migration: encrypt any legacy plaintext secrets still sitting in
  // localStorage (from app versions before encrypted-at-rest storage). The
  // restore effect awaits this so restored connections can decrypt them.
  const legacyMigrationRef = useRef<Promise<void> | null>(null);

  // Kick off the legacy-secret migration on mount.
  useEffect(() => {
    legacyMigrationRef.current = (async () => {
      const connections = ConnectionStorageManager.getConnections();
      const withPlaintext = connections.filter((c) =>
        SECRET_FIELDS.some((f) => isLegacyPlaintext(c[f])) || c.jumpHosts?.some(h => isLegacyPlaintext(h.password) || isLegacyPlaintext(h.passphrase)),
      );
      for (const conn of withPlaintext) {
        try {
          const migrated = await sealLegacySecrets(conn as unknown as Record<string, unknown> & { id: string });
          if (migrated) {
            clearSealFailed(conn.id);
            ConnectionStorageManager.updateConnection(conn.id, conn);
            console.log(`[Credential] Encrypted stored secrets for ${conn.id}`);
          }
        } catch (error) {
          // Keep the legacy plaintext on failure — never destroy the only copy.
          // Guard it against persistence writes too: any unrelated write
          // (updateLastConnected, a folder move) would otherwise strip the
          // plaintext from storage and destroy that only copy.
          markSealFailed(conn.id);
          console.error(`[Credential] Migration failed for ${conn.id}; keeping plaintext:`, error);
        }
      }
      if (withPlaintext.length > 0) {
        console.log(`[Credential] Legacy secret encryption checked ${withPlaintext.length} connection(s)`);
      }

      // Profiles can carry legacy plaintext passwords too (historical stores
      // and export bundles from before exports were sanitized). Seal them the
      // same way. On failure keep the plaintext — profile storage has no
      // strip-on-write path, so the only copy is never at risk here.
      const profiles = ConnectionProfileManager.getProfiles();
      for (const profile of profiles) {
        if (!isLegacyPlaintext(profile.password)) continue;
        try {
          const sealed = await sealSecret(profile.password);
          ConnectionProfileManager.updateProfile(profile.id, { password: sealed });
          console.log(`[Credential] Encrypted stored password of profile ${profile.id}`);
        } catch (error) {
          console.error(`[Credential] Profile migration failed for ${profile.id}; keeping plaintext:`, error);
        }
      }
    })();
  }, []);

  // Older SSH tabs may omit protocol. Never route unknown imports to SSH.
  const checkProtocol = useCallback((protocol: string | undefined, tabProtocol?: string) => {
    for (const value of [protocol, tabProtocol]) {
      if (value !== undefined && !isSupportedProtocol(value)) {
        notify.error(t('connectionDialog.unsupportedProtocol', { protocol: value }));
        return false;
      }
    }
    return true;
  }, [t]);

  // Stream sessions have no credential phase. A pending tab gives the user a
  // way to cancel even while DNS or a serial device open is still in flight.
  const connectStream = useCallback(async (
    source: StreamSource, tabId: string, options: { existing?: boolean; originalConnectionId?: string } = {},
  ): Promise<boolean> => {
    const { name, protocol } = source;
    const host = protocol === 'Serial' ? source.serialDevice ?? source.host : source.host;
    const connection = { name, protocol, host, username: '', tabType: 'terminal' as const, terminalOnly: false };
    if (options.existing) {
      dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'pending' });
      dispatch({ type: 'UPDATE_TAB_CONNECTION', tabId, connection });
    } else {
      dispatch({ type: 'ADD_TAB', groupId: stateRef.current.activeGroupId, tab: {
        ...connection, id: tabId, originalConnectionId: options.originalConnectionId,
        connectionStatus: 'pending', reconnectCount: 0,
      } });
    }
    setFailedPendingTabIds(prev => {
      if (!prev.has(tabId)) return prev;
      const next = new Set(prev);
      next.delete(tabId);
      return next;
    });
    try {
      if (!await openTerminalStream(tabId, source)) return false;
    } catch (error) {
      setFailedPendingTabIds(prev => new Set(prev).add(tabId));
      notify.error(t('app.connectionFailed'), {
        description: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    dispatch({ type: 'RECONNECT_TAB', tabId });
    try {
      ConnectionStorageManager.updateLastConnected(options.originalConnectionId ?? tabId);
    } catch (error) {
      console.warn('Unable to update the last connection time', error);
    }
    return true;
  }, [dispatch, t]);

  // Both the automatic and the tab-menu path must check the same identity.
  // On restart only the tab's display fields and the review flag survive.
  const needsWorkspaceReview = useCallback((tab: TerminalTab, profile: ConnectionData) => {
    if (!tab.workspacePending) return false;
    const expected = workspaceTargetsRef.current.get(tab.id);
    const endpoint = workspaceEndpoint(profile);
    workspaceTargetsRef.current.set(tab.id, endpoint);
    const changed = expected !== undefined ? expected !== endpoint :
      tab.workspacePending === 'review' || tab.protocol !== profile.protocol ||
      tab.host !== profile.host || tab.username !== profile.username;
    if (!changed) return false;

    // A retained SSH prompt or partial route belongs only to the old endpoint.
    if (isSshTerminalTab(tab)) cancelLogin(tab.id, true);
    // A failed stream open retains its endpoint for unsaved tabs. After a
    // profile edit it must not take precedence over the newly approved route.
    if (isStreamProtocol(tab.protocol)) {
      void closeTerminalStream(tab.id).catch(error => notify.error(t('terminalStream.ioError', { message: String(error) })));
    }
    const { name, protocol, host, port, serialDevice, username, baudRate } = profile;
    const login = username && username !== tab.username && !isStreamProtocol(protocol) ? `${username}@` : '';
    const target = protocol === 'Serial' ? `${serialDevice ?? host}${baudRate ? ` · ${baudRate}` : ''}` : `${login}${host}:${port}`;
    notify.info(t('namedWorkspaces.targetChanged', { name }), { description: `${protocol} · ${target}` });
    dispatch({ type: 'UPDATE_TAB_CONNECTION', tabId: tab.id, connection: {
      ...tabConnection(toConnectionConfig(profile)), workspacePending: 'review',
    } });
    setFailedPendingTabIds(prev => new Set(prev).add(tab.id));
    return true;
  }, [dispatch, t, cancelLogin]);

  // Pin the decision at restore time. Activating a hidden tab, even after
  // a policy import, never grants permission for a previously manual route.
  const holdManualRoute = useCallback((id: string, source: ConnectionData) => {
    if (allowsBackgroundLogin(source)) return false;
    if (source.protocol === 'SFTP') {
      setFailedPendingTabIds(prev => new Set(prev).add(id));
    } else {
      void login(id, source, { origin: 'restore' });
    }
    return true;
  }, [login]);

  // Reconnect one tab restored from the previous session. The tab already
  // exists in the restored layout, so this never ADD_TABs. On failure the tab
  // stays `pending` and is marked failed so its placeholder offers a Connect
  // action — mounting a PTY for a tab whose backend connect never succeeded
  // only surfaces a misleading "Connection not found" error.
  const restoreTab = useCallback(async (tab: TerminalTab): Promise<LoginOutcome> => {
    const markFailed = () => {
      if (liveTabIdsRef.current.has(tab.id)) setFailedPendingTabIds(prev => new Set(prev).add(tab.id));
    };

    const connectionIdToLoad = tab.originalConnectionId || tab.id;
    const connectionData = ConnectionStorageManager.getConnection(connectionIdToLoad);
    if (!connectionData || connectionData.protocol === 'WEB') {
      console.warn(`[Restore] Connection ${connectionIdToLoad} not found in storage`);
      markFailed();
      return false;
    }
    if (!checkProtocol(connectionData.protocol, tab.protocol)) {
      markFailed();
      return false;
    }
    if (tab.workspacePending) {
      if (needsWorkspaceReview(tab, workspaceProfile(connectionData))) return false;
      if (tab.name !== connectionData.name) {
        dispatch({ type: 'UPDATE_TAB_NAME', tabId: tab.id, name: connectionData.name });
      }
    }
    if (isStreamProtocol(connectionData.protocol)) {
      if (tab.tabType === 'editor') return false;
      return connectStream(connectionData, tab.id, { existing: true, originalConnectionId: tab.originalConnectionId });
    }
    if (isStreamProtocol(tab.protocol) || desktopTransportChanged(tab, connectionData.protocol)) {
      // A saved profile changed transport since this tab was last used.
      // Show the new identity and wait for an explicit Connect before login.
      dispatch({ type: 'UPDATE_TAB_CONNECTION', tabId: tab.id, connection: tabConnection(toConnectionConfig(connectionData)) });
      markFailed();
      return false;
    }

    if (isSshTerminalTab(tab) && (!connectionData.protocol || connectionData.protocol === 'SSH')) {
      const timeout = getConnectionTimeoutSetting();
      return login(tab.id, connectionData, {
        origin: 'restore', timeoutMs: sshRouteTimeoutMs(connectionData, effectiveConnectTimeoutMs(timeout), timeout),
      });
    }
    if (!await prepareSavedConnection(connectionData, false)) {
      // Missing credentials and server-driven prompts both need an explicit Connect.
      console.log(`[Restore] Connection ${connectionData.name} needs input`);
      markFailed();
      return false;
    }

    if (!liveTabIdsRef.current.has(tab.id) || needsWorkspaceReview(tab, connectionData)) return false;

    // A configured Connection Timeout above the restore default must not be
    // raced to death by this wrapper — take the larger of the two.
    const configuredTimeout = getConnectionTimeoutSetting();
    const connectTimeout = sshRouteTimeoutMs(
      connectionData, effectiveConnectTimeoutMs(configuredTimeout), configuredTimeout
    );
    const isDesktop = tab.tabType === 'desktop';
    const isFileBrowser = tab.tabType === 'file-browser'
      || (!isDesktop && (tab.protocol === 'SFTP' || tab.protocol === 'FTP'));

    try {
      if (isDesktop) {
        await withTimeout(
          desktopConnect({ connectionId: tab.id, request: buildDesktopConnectRequest(connectionData) }),
          // Allow the backend's 60s deadline to include the macOS prompt.
          Math.max(connectTimeout, 65_000),
          `desktop_connect ${connectionData.name}`,
        );
      } else if (isFileBrowser) {
        if (tab.protocol === 'SFTP' || connectionData.protocol === 'SFTP') {
          await withTimeout(
            sftpConnect(buildSftpConnectRequest(tab.id, connectionData), { interactive: false }),
            connectTimeout,
            `sftp_connect ${connectionData.name}`,
          );
        } else {
          await withTimeout(
            invoke('ftp_connect', {
              request: buildFtpConnectRequest(tab.id, connectionData),
            }),
            connectTimeout,
            `ftp_connect ${connectionData.name}`,
          );
        }
      } else {
        markFailed();
        return false;
      }

      // A pane can close during a slow handshake, before the backend has
      // registered a session for the normal close handler to release.
      if (!liveTabIdsRef.current.has(tab.id)) {
        disconnectTabBackend(tab, allTabsRef.current, new Set());
        return false;
      }

      if (!tab.originalConnectionId) {
        ConnectionStorageManager.updateLastConnected(connectionData.id);
      }
      dispatch({
        type: 'UPDATE_TAB_STATUS',
        tabId: tab.id,
        status: isDesktop || isFileBrowser ? 'connected' : 'connecting',
        ...(isDesktop ? desktopTabDisplay(connectionData) : {}),
        ...(isFileBrowser && { fileEndpoint: fileEndpoint(connectionData) }),
        terminalOnly: !isDesktop && !isFileBrowser && !!connectionData.terminalOnly,
      });
      return true;
    } catch (error) {
      if (isDesktop) {
        void invoke('desktop_disconnect', { connectionId: tab.id }).catch(() => {});
      } else {
        cancelSshConnect(tab.id);
        void invoke('ssh_cancel_connect', { connection_id: tab.id }).catch(() => {});
      }
      console.error(`[Restore] Error restoring connection ${connectionData.name}:`, error);
      markFailed();
      return false;
    }
  }, [dispatch, checkProtocol, connectStream, disconnectTabBackend, needsWorkspaceReview, login]);

  const connectRestoredTab = useCallback(async (tab: TerminalTab): Promise<LoginOutcome> => {
    const current = stateRef.current;
    const live = current.groups[current.tabToGroupMap[tab.id]]?.tabs.find(item => item.id === tab.id);
    if (live?.connectionStatus !== 'pending' || !beginConnect(tab.id)) return false;
    try {
      return await restoreTab(live);
    } finally {
      endConnect(tab.id);
    }
  }, [restoreTab]);

  // Named workspaces and startup restores share the same secure connection
  // path. Each visible pane owns one active tab, even when another has focus.
  useEffect(() => {
    if (!lazyRestoreTabIdsRef.current.size) return;
    for (const group of Object.values(state.groups)) {
      const tab = group.tabs.find(item => item.id === group.activeTabId);
      // Claim the tab synchronously so rapid re-activation cannot double-connect.
      if (tab?.connectionStatus !== 'pending') continue;
      if (lazyRestoreTabIdsRef.current.delete(tab.id)) void connectRestoredTab(tab);
    }
  }, [state.groups, connectRestoredTab]);

  // Restore outcomes are informational and every toast is dismissible now
  // (#246) — a beat shorter than sonner's 4 s default keeps the corner clear.
  // Errors keep the default: they deserve the reading time.
  const RESTORE_TOAST_DURATION_MS = 3000;

  // Surface a corrupt connection store once on mount. The read below marks the
  // store read-only, so the user must know their edits will not be saved.
  const storageCorruptionReportedRef = useRef(false);
  useEffect(() => {
    if (storageCorruptionReportedRef.current) return;
    storageCorruptionReportedRef.current = true;

    ConnectionStorageManager.getConnections();
    ConnectionStorageManager.getFolders();
    const corruption = getStorageCorruption();
    if (corruption.connections || corruption.folders) {
      notify.error(t('app.storageCorrupted'), {
        description: t('app.storageCorruptedDesc'),
        // Keep it up long enough to survive the restore-failure toasts that
        // follow on the same launch.
        duration: 15000,
      });
    }
  }, [t]);

  // Restore connections on mount
  useEffect(() => {
    // Soft-cancel flag: once the overall timeout fires, the restore loop stops
    // initiating NEW connections. The connection currently in flight is allowed
    // to finish naturally so a just-succeeding host is not killed mid-handshake.
    let restoreCancelled = false;
    // A named workspace can be opened while the legacy migration is pending.
    // Its tabs already have an owner and must not be connected a second time.
    const startupIds = liveTabIdsRef.current;

    const prepareSessionRestore = async () => {
      // Wait for the one-time legacy-secret encryption so restored
      // connections can decrypt their stored credentials.
      try {
        await legacyMigrationRef.current;
      } catch (error) {
        console.error('[Credential] Legacy migration did not complete cleanly; continuing restore:', error);
      }

      const activeConnections = ActiveConnectionsManager.getActiveConnections();

      if (activeConnections.length === 0) {
        return;
      }

      if (!isRestoreSessionsOnStartupEnabled()) {
        // The user opted out of automatic reconnect at startup (issue #126).
        // TerminalGroupProvider started from a fresh, empty workspace and
        // discarded the previous layout, so there is nothing to reconnect
        // into. This branch is a guard: it keeps a stale active-connections
        // list (e.g. after an effect-order change) from ever initiating a
        // connection when the setting is off.
        console.log('Session restore skipped by setting');
        return;
      }

      // The restored layout is the source of truth: only tabs present in it
      // are reconnected. Entries without a matching tab (a stale list, or a
      // store written by an older app version) are dropped; the persist
      // effect rewrites the list from the real tabs right after mount.
      const restoredTabs = Object.values(stateRef.current.groups)
        .flatMap(g => g.tabs)
        .map(tab => [tab.id, tab] as const);
      const tabsById = new Map(restoredTabs);

      // Chrome-style lazy restore: only the tab that was active in each
      // group is visible at startup, so only those reconnect now. The rest
      // stay `pending` in the restored layout and reconnect when the user
      // first activates them (see the lazy-restore effect above).
      const activeTabIds = new Set(
        Object.values(stateRef.current.groups)
          .map(g => g.activeTabId)
          .filter((id): id is string => Boolean(id)),
      );

      const eager: TerminalTab[] = [];
      let waiting = 0;
      const lazy = new Set<string>();
      for (const activeConn of [...activeConnections].sort((a, b) => a.order - b.order)) {
        if (!startupIds.has(activeConn.connectionId)) continue;
        const tab = tabsById.get(activeConn.connectionId);
        if (!tab || tab.tabType === 'dashboard' || tab.tabType === 'local-terminal') {
          console.warn(`[Restore] No restored tab for ${activeConn.connectionId}; skipping`);
          continue;
        }
        const source = ConnectionStorageManager.getConnection(tab.originalConnectionId ?? tab.id);
        if (source && tab.workspacePending && needsWorkspaceReview(tab, workspaceProfile(source))) {
          waiting++;
          continue;
        }
        if (source && (source.protocol === 'SFTP' || isSshTerminalTab(tab)) && holdManualRoute(tab.id, source)) {
          waiting++;
        } else if (activeTabIds.has(tab.id)) {
          eager.push(tab);
        } else {
          lazy.add(tab.id);
        }
      }
      for (const id of lazy) lazyRestoreTabIdsRef.current.add(id);


      const configuredTimeout = getConnectionTimeoutSetting();
      const routeBudgets = eager.map(tab => {
        const connection = ConnectionStorageManager.getConnection(tab.originalConnectionId || tab.id);
        return connection
          ? sshRouteTimeoutMs(connection, effectiveConnectTimeoutMs(configuredTimeout), configuredTimeout)
          : 0;
      });
      const restoreEagerTabs = async () => {
        let restoredCount = 0;
        let failedCount = 0;
        let repair = 0;

        for (let i = 0; i < eager.length; i++) {
          if (restoreCancelled) {
            // The lazy effect runs on every group update, including a late
            // success from the in-flight tab. Only hidden tabs can wait for
            // activation. Visible tabs need an explicit Connect action.
            const current = stateRef.current;
            const visibleSkipped: string[] = [];
            for (const { id } of eager.slice(i)) {
              const group = current.groups[current.tabToGroupMap[id]];
              if (!group?.tabs.some(tab => tab.id === id && tab.connectionStatus === 'pending')) continue;
              if (group.activeTabId === id) visibleSkipped.push(id);
              else lazyRestoreTabIdsRef.current.add(id);
            }
            if (visibleSkipped.length) setFailedPendingTabIds(prev => new Set([...prev, ...visibleSkipped]));
            console.warn(`[Restore] Cancelled at connection ${i + 1}/${eager.length}`);
            break;
          }

          const outcome = await connectRestoredTab(eager[i]);
          if (outcome === 'waiting') waiting++;
          else if (outcome === 'repair') repair++;
          else if (outcome) {
            restoredCount++;
            // Pace serial PTY attaches so the next connect's WebSocket does
            // not race this one's PtyStarted handshake.
            if (i < eager.length - 1) {
              await registerRestoration(eager[i].id, RESTORE_PACING_TIMEOUT_MS);
            }
          } else {
            failedCount++;
          }
        }

        clearAllRestorations();

        const lazyCount = [...lazyRestoreTabIdsRef.current].filter(id => startupIds.has(id)).length;
        if (restoreCancelled) {
          // The overall timeout fired (possibly while the LAST connection was
          // still in flight, so the loop never saw the flag at a loop head).
          // The timeout toast already told the user; keep the
          // active-connections list intact so a manual reconnect of the skipped
          // hosts is still possible, and do not emit a contradicting success or
          // "all failed" toast here.
        } else if (waiting || repair) {
          notify.info(t('app.restoreLazyTitle'), {
            duration: RESTORE_TOAST_DURATION_MS,
            description: t('sshLogin.summary', { ready: restoredCount, waiting, repair, failed: failedCount, lazy: lazyCount }),
          });
        } else if (restoredCount > 0) {
          notify.success(t('app.connectionsRestored'), {
            duration: RESTORE_TOAST_DURATION_MS,
            description: lazyCount > 0
              ? t('app.restoreLazyDesc', { restoredCount, lazyCount })
              : failedCount > 0
                ? t('app.connectionsRestoredDesc', { restoredCount, failedCount })
                : t('app.connectionsRestoredAllDesc', { restoredCount }),
          });
        } else if (failedCount > 0 && lazyCount === 0) {
          // Every restored connection failed and no lazy tabs are left to
          // activate: nothing left to restore.
          ActiveConnectionsManager.clearActiveConnections();
          notify.error(t('app.restoreFailed'), {
            description: t('app.restoreFailedDesc'),
          });
        } else if (failedCount > 0) {
          // The eager set failed but lazy tabs are still open — they retry
          // when activated, so keep the list and say so.
          notify.error(t('app.restoreFailed'), {
            description: t('app.restoreLazyFailedDesc', { lazyCount }),
          });
        } else if (lazyCount > 0) {
          // Only lazy tabs were restored (no tab was active at quit time).
          notify.info(t('app.restoreLazyTitle'), {
            duration: RESTORE_TOAST_DURATION_MS,
            description: t('app.restoreLazyOnlyDesc', { lazyCount }),
          });
        }
      };
      return { run: restoreEagerTabs, timeoutMs: effectiveOverallTimeoutMs(routeBudgets) };
    };

    // Bound preparation too (including credential migration), then start the
    // sequence deadline from the actual eager routes and their pacing waits.
    withTimeout(prepareSessionRestore(), effectiveOverallTimeoutMs([]), 'Session restore')
      .then(plan => plan && withTimeout(plan.run(), plan.timeoutMs, 'Session restore'))
      .catch((err) => {
        // Distinguish the overall-timeout rejection from an unexpected error
        // thrown by session preparation or restoration (e.g. storage parse). Only the
        // former should cancel the loop and show the timeout toast.
        const isOverallTimeout = err instanceof Error && err.message.startsWith('Timeout:');
        if (isOverallTimeout) {
          console.error('Session restore timed out:', err);
          // Soft-cancel: the in-flight connection may still complete, but the loop
          // must not start any new connections after this point.
          restoreCancelled = true;
          notify.error(t('app.restoreTimedOut'), {
            description: t('app.restoreTimedOutDesc'),
          });
        } else {
          console.error('Session restore failed:', err);
        }
        clearAllRestorations();
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleConnectionSelect = (connection: ConnectionNode) => {
    setSelectedConnection(connection);
  };

  // All interactive desktop opens share the same request and error handling.
  // Only the saved connection ID is reused. Each duplicate owns its socket.
  const connectDesktopTab = useCallback(async (
    source: ConnectionData | ConnectionConfig, tabId: string, addToGroup?: string,
  ): Promise<boolean> => {
    const { name, host, username, protocol } = source;
    const display = desktopTabDisplay(source);
    if (addToGroup) {
      if (!stateRef.current.groups[addToGroup]) return false;
      dispatch({ type: 'ADD_TAB', groupId: addToGroup, tab: {
        name, host, username, protocol, ...display, id: tabId, tabType: 'desktop',
        originalConnectionId: source.id === tabId ? undefined : source.id,
        connectionStatus: 'connecting', reconnectCount: 0,
      } });
    } else {
      dispatch({ type: 'UPDATE_TAB_CONNECTION', tabId, connection: { name, host, username, protocol, tabType: 'desktop' } });
      dispatch({ type: 'RECONNECT_TAB', tabId });
    }
    try {
      await desktopConnect({ connectionId: tabId, request: buildDesktopConnectRequest(source) });
      ConnectionStorageManager.updateLastConnected(source.id || tabId);
      dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connected', ...display });
      return true;
    } catch (error) {
      dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'disconnected' });
      if (!(error instanceof DesktopConnectCancelledError)) {
        notify.error(t('app.connectionFailed'), {
          description: error instanceof Error ? error.message : String(error),
        });
      }
      return false;
    }
  }, [dispatch, t]);

  const handleConnectionConnect = async (connection: ConnectionNode) => {
    if (connection.type === 'connection') {
      setSelectedConnection(connection);

      // Always use a unique session ID (see sessionId below) to prevent the backend
      // from reusing a stale session from a previously closed tab that was never
      // disconnected. This guarantees a fresh TCP connection with the latest config.
      const connectionData = ConnectionStorageManager.getConnection(connection.id);
      if (!connectionData) return;
      if (connectionData.protocol === 'WEB') return openWeb(connectionData.id);
      if (!checkProtocol(connectionData.protocol)) return;
      if (isStreamProtocol(connectionData.protocol)) {
        await connectStream(connectionData, nextDuplicateId(connection.id), { originalConnectionId: connection.id });
        return;
      }

      if (!connectionData.protocol || connectionData.protocol === 'SSH') {
        await login(nextDuplicateId(connection.id), connectionData, { origin: 'user', groupId: state.activeGroupId });
        return;
      }
      const hasCredentials = await prepareSavedConnection(connectionData);

      const isSftp = connectionData.protocol === 'SFTP';
      const isFtp = connectionData.protocol === 'FTP';
      const isFileBrowser = isSftp || isFtp;
      const isDesktop = isDesktopProtocol(connectionData.protocol);

      if (!hasCredentials) {
        setEditingConnection(toConnectionConfig(connectionData));
        setPendingConnectionId(connection.id);
        setConnectionDialogOpen(true);
        return;
      }

      // Always use a unique session ID — the backend may still hold a stale
      // session from a previously closed tab that was never disconnected.
      // A fresh session ID guarantees a new TCP connection with the latest config.
      const sessionId = nextDuplicateId(connection.id);

      if (isFileBrowser) {
        // SFTP/FTP connect flow
        const newTab: TerminalTab = {
          id: sessionId,
          name: connectionData.name,
          tabType: 'file-browser',
          protocol: connectionData.protocol,
          host: connectionData.host,
          username: connectionData.username,
          originalConnectionId: connection.id,
          connectionStatus: 'connecting',
          reconnectCount: 0,
        };
        dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });

        try {
          if (isSftp) {
            await sftpConnect(buildSftpConnectRequest(sessionId, connectionData));
          } else {
            await invoke('ftp_connect', {
              request: buildFtpConnectRequest(sessionId, connectionData),
            });
          }
          ConnectionStorageManager.updateLastConnected(connection.id);
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'connected', fileEndpoint: fileEndpoint(connectionData) });
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'disconnected' });
          if (error instanceof SshConnectionError && error.result.cancelled) return;
          if (error instanceof SshConnectionError && error.result.missing_managed_key_id && liveTabIdsRef.current.has(sessionId)) {
            setEditingConnection(toConnectionConfig(connectionData));
            setPendingConnectionId(connection.id);
            setConnectionDialogOpen(true);
          }
          notify.error(t('app.connectionFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      } else if (isDesktop) {
        await connectDesktopTab(connectionData, sessionId, state.activeGroupId);
      }
    }
  };

  const handleTabSelect = useCallback((tabId: string) => {
    // Find which group contains this tab and activate it
    for (const group of Object.values(state.groups)) {
      if (group.tabs.some(t => t.id === tabId)) {
        dispatch({ type: 'ACTIVATE_GROUP', groupId: group.id });
        dispatch({ type: 'ACTIVATE_TAB', groupId: group.id, tabId });
        break;
      }
    }
  }, [state.groups, dispatch]);

  // Wired straight into onClick in several places, so `folderPath` may be a
  // MouseEvent rather than a path; only a real folder string is used (#218).
  const handleNewTab = useCallback((folderPath?: unknown) => {
    setConnectionInitialFolder(folderPathFromArg(folderPath));
    setConnectionDialogOpen(true);
    setEditingConnection(null);
    setEditingWebConnection(null);
    setPendingConnectionId(null);
    setPendingReconnectTabId(null);
  }, []);

  const openLocalTerminal = useCallback((groupId = stateRef.current.activeGroupId) => {
    const tab: TerminalTab = {
      id: nextDuplicateId('local:session'),
      name: '',
      tabType: 'local-terminal',
      connectionStatus: 'pending',
      reconnectCount: 0,
    };
    dispatch({ type: 'ACTIVATE_GROUP', groupId });
    dispatch({ type: 'ADD_TAB', groupId, tab });
  }, [dispatch]);

  const handleDuplicateTab = useCallback(async (tabId: string) => {
    const tabToDuplicate = allTabs.find(tab => tab.id === tabId);
    if (!tabToDuplicate || tabToDuplicate.tabType === 'editor' || tabToDuplicate.tabType === 'dashboard') return;

    if (tabToDuplicate.tabType === 'local-terminal') {
      openLocalTerminal(stateRef.current.tabToGroupMap[tabId]);
      return;
    }
    const originalConnectionId = tabToDuplicate.originalConnectionId || tabId;
    const connectionData = ConnectionStorageManager.getConnection(originalConnectionId);
    const stream = getStreamSource(tabId, connectionData);
    if (stream) {
      await connectStream(stream, nextDuplicateId(originalConnectionId), { originalConnectionId });
      return;
    }
    if (!connectionData || connectionData.protocol === 'WEB' || isStreamProtocol(tabToDuplicate.protocol)) {
      notify.error(t('app.cannotDuplicate'), {
        description: t('app.cannotDuplicateDesc'),
      });
      return;
    }
    if (!checkProtocol(connectionData.protocol, tabToDuplicate.protocol)) return;

    if (!connectionData.protocol || connectionData.protocol === 'SSH') {
      const groupId = stateRef.current.tabToGroupMap[tabId];
      if (groupId) await login(nextDuplicateId(originalConnectionId), connectionData, { origin: 'user', groupId });
      return;
    }
    const hasCredentials = await prepareSavedConnection(connectionData);
    if (isDesktopProtocol(connectionData.protocol)) {
      const groupId = stateRef.current.tabToGroupMap[tabId];
      if (!groupId) return;
      if (!hasCredentials) {
        setEditingConnection(toConnectionConfig(connectionData));
        setPendingConnectionId(originalConnectionId);
        setPendingReconnectTabId(null);
        setConnectionDialogOpen(true);
        return;
      }
      await connectDesktopTab(connectionData, nextDuplicateId(originalConnectionId), groupId);
      return;
    }

    const isSftp = tabToDuplicate.protocol === 'SFTP' || connectionData.protocol === 'SFTP';
    const isFtp = tabToDuplicate.protocol === 'FTP' || connectionData.protocol === 'FTP';
    const isFileBrowser = isSftp || isFtp;

    if (!hasCredentials) {
      notify.error(t('app.cannotDuplicate'), {
        description: t('app.noCredentialsDesc'),
      });
      return;
    }

    try {
      const duplicateId = nextDuplicateId(originalConnectionId);

      if (isFileBrowser) {
        // SFTP/FTP duplicate flow
        const duplicatedTab: TerminalTab = {
          id: duplicateId,
          name: tabToDuplicate.name,
          tabType: 'file-browser',
          protocol: tabToDuplicate.protocol,
          host: tabToDuplicate.host,
          username: tabToDuplicate.username,
          originalConnectionId,
          connectionStatus: 'connecting',
          reconnectCount: 0,
        };
        dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: duplicatedTab });

        try {
          if (isSftp) {
            await sftpConnect(buildSftpConnectRequest(duplicateId, connectionData));
          } else {
            await invoke('ftp_connect', {
              request: buildFtpConnectRequest(duplicateId, connectionData),
            });
          }
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: duplicateId, status: 'connected', fileEndpoint: fileEndpoint(connectionData) });
          notify.success(t('app.tabDuplicated'), {
            description: t('app.tabDuplicatedDesc', { name: tabToDuplicate.name }),
          });
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: duplicateId, status: 'disconnected' });
          if (error instanceof SshConnectionError && error.result.cancelled) return;
          notify.error(t('app.duplicationFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      console.error('Error duplicating tab:', error);
      notify.error(t('app.duplicationError'), {
        description: error instanceof Error ? error.message : t('app.duplicationErrorDesc'),
      });
    }
  }, [allTabs, state.activeGroupId, dispatch, t, openLocalTerminal, checkProtocol, connectStream, connectDesktopTab, login]);

  const runReconnect = useCallback(async (tabId: string, automatic = false) => {
    const tabToReconnect = allTabs.find(tab => tab.id === tabId);
    if (!tabToReconnect || tabToReconnect.tabType === 'dashboard') {
      return;
    }

    if (tabToReconnect.tabType === 'local-terminal') {
      if (!automatic && tabToReconnect.connectionStatus === 'disconnected') {
        try {
          await closeLocalShell(tabId);
          dispatch({ type: 'RECONNECT_TAB', tabId });
        } catch (error) {
          notify.error(t('localShell.closeFailed'), { description: String(error) });
        }
      }
      return;
    }

    lazyRestoreTabIdsRef.current.delete(tabId);
    const originalConnectionId = tabToReconnect.originalConnectionId || tabId;
    const connectionData = ConnectionStorageManager.getConnection(originalConnectionId);
    if (tabToReconnect.workspacePending) {
      if (!connectionData || !isSupportedProtocol(connectionData.protocol)) {
        setFailedPendingTabIds(prev => new Set(prev).add(tabId));
        notify.error(t('app.cannotReconnect'), { description: t('app.cannotReconnectDesc') });
        return;
      }
      if (needsWorkspaceReview(tabToReconnect, workspaceProfile(connectionData))) return;
    }
    if (!connectionData && isSshTerminalTab(tabToReconnect)) {
      const previous = unsaved.current.get(tabId);
      if (previous) {
        if (!automatic) await login(tabId, previous, { origin: 'user', reconnect: true });
        return;
      }
    }
    const stream = getStreamSource(tabId, connectionData);
    if (stream) {
      if (tabToReconnect.tabType === 'editor') return;
      if (!isStreamProtocol(tabToReconnect.protocol)) {
        disconnectTabBackend(tabToReconnect, allTabs.filter(tab => tab.id !== tabId), new Set());
      }
      await connectStream(stream, tabId, { existing: true, originalConnectionId: tabToReconnect.originalConnectionId });
      return;
    }
    if (!connectionData || connectionData.protocol === 'WEB' || isStreamProtocol(tabToReconnect.protocol)) {
      notify.error(t('app.cannotReconnect'), {
        description: t('app.cannotReconnectDesc'),
      });
      return;
    }
    if (!checkProtocol(connectionData.protocol, tabToReconnect.protocol)) {
      return;
    }

    if (!connectionData.protocol || connectionData.protocol === 'SSH') {
      if (tabToReconnect.tabType === 'editor') return;
      if (!isSshTerminalTab(tabToReconnect)) {
        if (automatic) return;
        disconnectTabBackend(tabToReconnect, allTabs.filter(tab => tab.id !== tabId), new Set());
      }
      await login(tabId, connectionData, { origin: automatic ? 'reconnect' : 'user', reconnect: true });
      return;
    }
    const hasCredentials = await prepareSavedConnection(connectionData, !automatic);
    if (tabToReconnect.workspacePending && (!liveTabIdsRef.current.has(tabId) ||
        (hasCredentials && needsWorkspaceReview(tabToReconnect, connectionData)))) return;

    const isSftp = tabToReconnect.protocol === 'SFTP' || connectionData.protocol === 'SFTP';
    const isFtp = tabToReconnect.protocol === 'FTP' || connectionData.protocol === 'FTP';
    const isFileBrowser = isSftp || isFtp;

    if (!hasCredentials) {
      if (automatic) {
        dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'pending' });
        setFailedPendingTabIds(prev => new Set(prev).add(tabId));
        return;
      }
      if (!connectionData.askForPassword) {
        notify.error(t('app.cannotReconnect'), { description: t('app.noCredentialsDesc') });
      }
      // A context-menu reconnect can claim a never-activated workspace tab.
      // Cancelling the credential dialog must leave a usable Connect button.
      if (tabToReconnect.workspacePending) setFailedPendingTabIds(prev => new Set(prev).add(tabId));
      setEditingConnection(toConnectionConfig(connectionData));
      setPendingConnectionId(originalConnectionId);
      setPendingReconnectTabId(tabId);
      setConnectionDialogOpen(true);
      return;
    }

    const isDesktop = isDesktopProtocol(connectionData.protocol);
    if (desktopTransportChanged(tabToReconnect, connectionData.protocol)) {
      disconnectTabBackend(tabToReconnect, allTabs.filter(tab => tab.id !== tabId), new Set());
      dispatch({ type: 'UPDATE_TAB_CONNECTION', tabId, connection: tabConnection(toConnectionConfig(connectionData)) });
    }

    // A `pending` tab has no terminal mounted (a connect still in flight).
    // Keep it pending while the backend session is established: dispatching
    // `connecting` now would mount PtyTerminal, which sends StartPty against
    // a session that does not exist yet and can race a dead-session reconnect
    // with this one. RECONNECT_TAB on success is what mounts the terminal.
    const wasPending = tabToReconnect.connectionStatus === 'pending';
    // A menu reconnect can complete after the workspace tab closed, even
    // when the original close already tried to cancel the backend operation.
    const discardClosedSession = (hasSession = true) => {
      if (!tabToReconnect.workspacePending || liveTabIdsRef.current.has(tabId)) return false;
      if (hasSession) disconnectTabBackend(tabToReconnect, allTabsRef.current, new Set());
      return true;
    };
    // Swap the Connect action for the in-flight placeholder while connecting.
    setFailedPendingTabIds(prev => {
      if (!prev.has(tabId)) return prev;
      const next = new Set(prev);
      next.delete(tabId);
      return next;
    });
    /**
     * Failed while still pending: offer Connect again instead of a dead
     * terminal. Applies to backoff retries too (they re-enter with the marker
     * already cleared), so the final failure never strands the tab.
     */
    const failPending = () => {
      setFailedPendingTabIds(prev => new Set(prev).add(tabId));
    };

    if (!wasPending) {
      dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connecting' });
    }

    try {
      if (isDesktop) {
        // RDP/VNC reconnect: same request as the startup restore path.
        try {
          await invoke('desktop_disconnect', { connectionId: tabId });
        } catch {
          // Ignore errors when disconnecting
        }
        if (discardClosedSession(false)) return;

        await desktopConnect({ connectionId: tabId, request: buildDesktopConnectRequest(connectionData) });
        if (discardClosedSession()) return;

        if (!tabToReconnect.originalConnectionId) {
          ConnectionStorageManager.updateLastConnected(originalConnectionId);
        }
        dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connected', ...desktopTabDisplay(connectionData) });
        notify.success(t('app.reconnected'), {
          description: t('app.reconnectedDesc', { name: tabToReconnect.name }),
        });
      } else if (isFileBrowser) {
        // SFTP/FTP reconnect
        try {
          if (isSftp) {
            await invoke('sftp_standalone_disconnect', { connection_id: tabId });
          } else {
            await invoke('ftp_disconnect', { connection_id: tabId });
          }
        } catch {
          // Ignore errors when disconnecting
        }
        if (discardClosedSession(false)) return;

        if (isSftp) {
          await sftpConnect(buildSftpConnectRequest(tabId, connectionData), { interactive: !automatic });
        } else {
          await invoke('ftp_connect', {
            request: buildFtpConnectRequest(tabId, connectionData),
          });
        }
        if (discardClosedSession()) return;

        if (!tabToReconnect.originalConnectionId) {
          ConnectionStorageManager.updateLastConnected(originalConnectionId);
        }
        dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connected', fileEndpoint: fileEndpoint(connectionData) });
        notify.success(t('app.reconnected'), {
          description: t('app.reconnectedDesc', { name: tabToReconnect.name }),
        });
      }
    } catch (error) {
      if (discardClosedSession(false)) return;
      if (error instanceof SshConnectionError &&
          (error.result.cancelled || error.result.auth_required || error.result.host_key_changed || error.result.missing_managed_key_id)) {
        if (error.result.missing_managed_key_id && !automatic) notify.error(error.message);
        dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'pending' });
        failPending();
        return;
      }
      console.error('Error reconnecting:', error);
      if (wasPending) {
        failPending();
      } else {
        dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'disconnected' });
      }
      if (error instanceof DesktopConnectCancelledError) return;
      notify.error(t('app.reconnectionError'), {
        description: error instanceof Error ? error.message : t('app.reconnectionErrorDesc'),
      });
    }
  }, [allTabs, dispatch, t, checkProtocol, connectStream, disconnectTabBackend, login, unsaved, needsWorkspaceReview]);

  // A double-click on a placeholder's Connect button (or a retry timer
  // firing while a manual reconnect is still running) would start two
  // backend connects for the same tab id; the second replaces the first
  // connection, killing the session the first reconnect just established.
  const handleReconnect = useCallback(async (tabId: string, automatic = false) => {
    // A deliberate Reconnect during a decision replaces that attempt. Ignore
    // duplicate gestures while dialing and never let a background callback
    // supersede a user decision.
    const attempt = activeLogins.current.get(tabId);
    if (attempt) {
      if (automatic || !['ask', 'password', 'verifying', 'backoff'].includes(attempt.phase ?? '')) return;
      cancelLogin(tabId);
    }
    const groupId = stateRef.current.tabToGroupMap[tabId];
    const tab = stateRef.current.groups[groupId]?.tabs.find(item => item.id === tabId);
    if (!tab) return;
    if (isSshTerminalTab(tab)) {
      if (automatic && tab.connectionStatus === 'pending') return;
      await runReconnect(tabId, automatic);
      return;
    }
    if (!beginConnect(tabId)) return;
    try {
      await runReconnect(tabId, automatic);
    } finally {
      endConnect(tabId);
    }
  }, [runReconnect, activeLogins, cancelLogin]);

  // Handle a detached session. PtyTerminal has already sent the
  // Detach WS message to the backend; here we remove the tab and record the
  // session so the user can re-attach to it later.
  const handleDetachTab = useCallback((tabId: string) => {
    const tab = allTabs.find(t => t.id === tabId);
    if (!tab || !isSshTerminalTab(tab) || tab.connectionStatus === 'pending') return;

    // If the tab-bar context menu initiated this, the PtyTerminal itself hasn't
    // sent the Detach WS message yet — ask the mounted terminal to do so.
    requestDetach(tabId);

    // Record the detached session for the sidebar.
    setDetachedSessions(prev => {
      if (prev.some(s => s.connectionId === tabId)) return prev;
      return [...prev, {
        connectionId: tabId,
        name: tab.name,
        terminalOnly: tab.terminalOnly,
        host: tab.host,
        username: tab.username,
        protocol: tab.protocol || 'SSH',
        originalConnectionId: tab.originalConnectionId,
        detachedAt: Date.now(),
      }];
    });

    // Remove the tab from its group.
    for (const group of Object.values(state.groups)) {
      if (group.tabs.some(t => t.id === tabId)) {
        dispatch({ type: 'REMOVE_TAB', groupId: group.id, tabId });
        break;
      }
    }

    notify.success(t('app.sessionDetached'), {
      description: t('app.sessionDetachedDesc', { name: tab.name }),
    });
  }, [allTabs, state.groups, dispatch, t]);

  // Handler: re-attach a detached background session by opening a new tab that
  // reuses the same connection ID (the backend re-attaches to the live PTY).
  // The tab id is the fixed session.connectionId, so two rapid clicks on the
  // detached row must not both pass the alive-check and add two tabs with
  // one id — the in-flight guard keeps the second click out until the first
  // reattach finished.
  const runReattachSession = useCallback(async (session: DetachedSession) => {
    // Verify the backend still has the session alive.
    try {
      const alive = await invoke<boolean>('has_detached_session', {
        connection_id: session.connectionId,
      });
      if (!alive) {
        forgetForwardSession(session.connectionId);
        setDetachedSessions(prev => prev.filter(s => s.connectionId !== session.connectionId));
        notify.error(t('app.detachedSessionExpired'), {
          description: t('app.detachedSessionExpiredDesc', { name: session.name }),
        });
        return;
      }
    } catch {
      // Assume alive if the check fails.
    }

    const newTab: TerminalTab = {
      id: session.connectionId,
      name: session.name,
      protocol: session.protocol || 'SSH',
      host: session.host,
      username: session.username,
      originalConnectionId: session.originalConnectionId,
      terminalOnly: session.terminalOnly,
      connectionStatus: 'connecting',
      reconnectCount: 0,
    };
    dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });
    setDetachedSessions(prev => prev.filter(s => s.connectionId !== session.connectionId));
    notify.success(t('app.sessionReattached'), {
      description: t('app.sessionReattachedDesc', { name: session.name }),
    });
  }, [state.activeGroupId, dispatch, t]);

  const handleReattachSession = useCallback(async (session: DetachedSession) => {
    if (!beginConnect(session.connectionId)) return;
    try {
      await runReattachSession(session);
    } finally {
      endConnect(session.connectionId);
    }
  }, [runReattachSession]);

  // Handler: terminate a detached background session (PTY + SSH connection).
  const handleCloseDetachedSession = useCallback(async (connectionId: string) => {
    setDetachedSessions(prev => prev.filter(s => s.connectionId !== connectionId));
    try {
      await invoke('close_detached_session', { connection_id: connectionId });
      forgetForwardSession(connectionId);
      notify.success(t('app.detachedSessionClosed'));
    } catch (error) {
      notify.error(t('app.detachedSessionCloseFailed'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  }, [t]);

  // Handler: open a remote file in the Log Monitor panel
  const handleOpenInLogMonitor = useCallback((filePath: string) => {
    setExternalLogPath(filePath);
    setExternalLogPathKey((k) => k + 1);
    // `select` (not just setActive) so the Logs panel is mounted before it is
    // shown — otherwise this entry point would focus an empty panel.
    selectRightTab("logs");
    // Ensure right sidebar is visible
    if (!layout.rightSidebarVisible) {
      toggleRightSidebar();
    }
    notify.success(t('app.openingInLogMonitor', { filename: filePath.split("/").pop() }));
  }, [selectRightTab, layout.rightSidebarVisible, toggleRightSidebar, t]);

  // Keep one live buffer per (connection, path) in the main tab strip.
  const handleOpenInEditor = useCallback((filePath: string, fileName: string) => {
    if (!activeConnection) return;
    const tab = createEditorTab(activeConnection, filePath, fileName);
    dispatch({ type: 'OPEN_EDITOR_TAB', tab });
    focusTab(tab.id);
  }, [activeConnection, dispatch, focusTab]);

  // Track open editor windows (persisted so they can be restored on next
  // launch) via events emitted by the viewer windows themselves.
  useEffect(() => {
    return listenUntilCleanup<EditorWindowEventPayload>(EDITOR_WINDOW_CHANGED_EVENT, (event) => {
      const { event: kind, connectionId, filePath, fileName } = event.payload;
      const entry = { connectionId, filePath, fileName };
      if (kind === 'opened') {
        addOpenEditor(entry);
      } else {
        removeOpenEditor(entry);
        // A tab close keeps the SSH session alive while an editor window
        // borrows it. When the last such window closes and no tab uses the
        // connection either, tear the session down instead of leaving it
        // orphaned until the app exits.
        const stillOpen = loadOpenEditors().some(
          editor => editor.connectionId === connectionId,
        );
        const hasTab = allTabsRef.current.some(tab => tab.id === connectionId || tab.editorConnectionId === connectionId);
        if (!stillOpen && !hasTab) {
          void invoke('ssh_disconnect', { connection_id: connectionId }).catch(() => {
            // The session may already be gone.
          });
        }
      }
    });
  }, []);

  // Bring legacy editor-window entries into their connection's tab group.
  // Do not steal focus from a restoring terminal or open more native windows.
  const restoredEditorsRef = useRef(false);
  useEffect(() => {
    if (restoredEditorsRef.current) return;
    restoredEditorsRef.current = true;
    for (const entry of loadOpenEditors()) {
      const groupId = stateRef.current.tabToGroupMap[entry.connectionId];
      const owner = stateRef.current.groups[groupId]?.tabs.find(tab => tab.id === entry.connectionId);
      if (owner && isRestoreSessionsOnStartupEnabled()) {
        dispatch({
          type: 'OPEN_EDITOR_TAB', groupId, activate: false,
          tab: createEditorTab({
            connectionId: owner.id, savedConnectionId: owner.originalConnectionId ?? owner.id, name: owner.name, host: owner.host,
            username: owner.username, status: 'disconnected',
          }, entry.filePath, entry.fileName),
        });
      }
      removeOpenEditor(entry);
    }
  }, [dispatch]);

  const handleConnectionDialogConnect = useCallback(async (
    config: ConnectionConfig, typed?: OpenSecretsOptions,
  ) => {
    if (!checkProtocol(config.protocol)) return;
    const tabId = config.id || `connection-${Date.now()}`;
    const isSftp = config.protocol === 'SFTP';
    const isFtp = config.protocol === 'FTP';
    const isFileBrowser = isSftp || isFtp;
    const isDesktop = isDesktopProtocol(config.protocol);

    // Check if a tab with this ID already exists in any group
    const current = stateRef.current;
    const existingTab = current.tabToGroupMap[tabId];

    if (isStreamProtocol(config.protocol)) {
      await connectStream(config, tabId, { existing: !!existingTab });
      return;
    }

    if (config.protocol === 'SSH') {
      if (existingTab) handleTabSelect(tabId);
      await login(tabId, config, { origin: 'user', typed: typed ?? { typed: true },
        groupId: existingTab ? undefined : current.activeGroupId, reconnect: !!existingTab });
      return;
    }
    if (existingTab) {
      // Tab exists - activate it and update status
      for (const group of Object.values(current.groups)) {
        if (group.tabs.some(t => t.id === tabId)) {
          dispatch({ type: 'ACTIVATE_GROUP', groupId: group.id });
          dispatch({ type: 'ACTIVATE_TAB', groupId: group.id, tabId });
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connecting' });
          break;
        }
      }

      // For SFTP/FTP reconnect flow
      if (isFileBrowser) {
        try {
          if (isSftp) {
            await sftpConnect(buildSftpConnectRequest(tabId, config));
          } else {
            await invoke('ftp_connect', {
              request: buildFtpConnectRequest(tabId, config),
            });
          }
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connected', fileEndpoint: fileEndpoint(config) });
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'disconnected' });
          notify.error(t('app.connectionFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      } else if (isDesktop) {
        return connectDesktopTab(config, tabId);
      }
    } else {
      if (isDesktop) {
        return connectDesktopTab(config, tabId, current.activeGroupId);
      } else if (isFileBrowser) {
        // For SFTP/FTP: connect first, then add file-browser tab
        const newTab: TerminalTab = {
          id: tabId,
          name: config.name,
          tabType: 'file-browser',
          protocol: config.protocol,
          host: config.host,
          username: config.username,
          connectionStatus: 'connecting',
          reconnectCount: 0,
        };
        dispatch({ type: 'ADD_TAB', groupId: current.activeGroupId, tab: newTab });

        try {
          if (isSftp) {
            await sftpConnect(buildSftpConnectRequest(tabId, config));
          } else {
            await invoke('ftp_connect', {
              request: buildFtpConnectRequest(tabId, config),
            });
          }
          ConnectionStorageManager.updateLastConnected(config.id || tabId);
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connected', fileEndpoint: fileEndpoint(config) });
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'disconnected' });
          notify.error(t('app.connectionFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }, [dispatch, t, checkProtocol, connectStream, connectDesktopTab, handleTabSelect, login]);

  const handleOpenSettings = useCallback(() => {
    setShowLocalShellSettings(false);
    setSettingsModalOpen(true);
  }, []);

  useKeyboardShortcuts(() => [
    ...layoutShortcuts,
    ...splitViewShortcuts(),
    ...createCommandShortcuts({
      newSession: () => handleNewTab(),
      newLocalTerminal: () => openLocalTerminal(),
      openSettings: handleOpenSettings,
      duplicateSession: () => { if (activeTab) void handleDuplicateTab(activeTab.id); },
      reconnect: () => { if (activeTab && activeTab.tabType !== 'editor' && activeTab.tabType !== 'dashboard') void handleReconnect(activeTab.id); },
    }, shortcutBindings),
  ]);

  // App quit with live remote sessions: the backend quit guard (quit_guard.rs)
  // emits `confirm-quit-sessions` with the connection count — Terminal.app
  // style confirmation before quitting tears down remote work. Confirming
  // re-runs the quit with the session gate satisfied (dirty editor windows
  // are still consulted); Cancel aborts the quit entirely.
  useEffect(() => {
    return listenUntilCleanup<number>('confirm-quit-sessions', event => {
      setSessionQuitCount(event.payload);
    });
  }, []);

  // Open settings requested from below App-level state (empty terminal group welcome screen)
  useEffect(() => {
    const openRequestedSettings = (event: Event) => {
      setShowLocalShellSettings((event as CustomEvent<unknown>).detail === 'local-shell');
      setSettingsModalOpen(true);
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, openRequestedSettings);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, openRequestedSettings);
  }, []);

  // Listen for native macOS menu events forwarded by Rust via app.emit("menu-action", id)
  useEffect(() => {
    return listenUntilCleanup<string>('menu-action', (event) => {
      // Native menu clicks are broadcast; only the focused window handles
      // them. The command router applies the same dialog/recording guards.
      if (!document.hasFocus() || isShortcutRecording()) return;
      const commands: Partial<Record<string, ShortcutCommandId>> = {
        new_connection: 'newSession', new_tab: 'newSession', close_connection: 'closeSession',
        clone_tab: 'duplicateSession', save_connection: 'saveFile',
        next_tab: 'nextTab', prev_tab: 'previousTab', settings: 'openSettings', reconnect: 'reconnect',
        find: focusedFindCommand(activeTab?.tabType === 'editor' ? 'findInEditor' : activeTab?.tabType === 'file-browser' ? 'filterFiles' : 'findInTerminal'),
        clear_screen: 'clearTerminal',
      };
      const command = commands[event.payload];
      if (command) dispatchShortcutCommand(command);
      else if (event.payload === 'check_updates') setUpdateCheckSignal(c => c + 1);
    });
  }, [activeTab?.tabType]);

  const handleEditConnection = useCallback((connection: ConnectionNode) => {
    if (connection.type === 'connection') {
      const connectionData = ConnectionStorageManager.getConnection(connection.id);
      if (connectionData) {
        const web = connectionData.protocol === 'WEB';
        setEditingWebConnection(web ? connectionData : null);
        setEditingConnection(web ? null : toConnectionConfig(connectionData));
        setConnectionDialogOpen(true);
        setPendingConnectionId(null);
        setPendingReconnectTabId(null);
      } else {
        notify.error(t('app.connectionNotFound'), {
          description: t('app.connectionNotFoundDesc1'),
        });
      }
    }
  }, [t]);

  useEffect(() => {
    const editConnection = (event: Event) => {
      const id: unknown = (event as CustomEvent).detail;
      if (typeof id === 'string') handleEditConnection({ id, name: '', type: 'connection' });
    };
    const newConnection = () => handleNewTab();
    window.addEventListener(DASHBOARD_EDIT_CONNECTION_EVENT, editConnection);
    window.addEventListener(DASHBOARD_NEW_CONNECTION_EVENT, newConnection);
    return () => {
      window.removeEventListener(DASHBOARD_EDIT_CONNECTION_EVENT, editConnection);
      window.removeEventListener(DASHBOARD_NEW_CONNECTION_EVENT, newConnection);
    };
  }, [handleEditConnection, handleNewTab]);

  const repairLogin = useCallback((tabId: string) => {
    const tab = allTabs.find(item => item.id === tabId);
    if (!tab) return;
    const id = tab.originalConnectionId ?? tabId;
    handleEditConnection({ id, type: 'connection', name: tab.name });
    setPendingConnectionId(id);
    setPendingReconnectTabId(tabId);
  }, [allTabs, handleEditConnection]);

  const handleSaveConnection = useCallback(async (config: ConnectionConfig) => {
    if (!config.id || !checkProtocol(config.protocol)) return;

    // Editor tabs share the saved connection identity, but their names are filenames.
    for (const group of Object.values(state.groups)) {
      for (const tab of group.tabs) {
        if (tab.tabType !== 'editor' && tab.tabType !== 'dashboard' && (tab.id === config.id || tab.originalConnectionId === config.id)) {
          // Only migrate inactive placeholders. A pending tab can also be an
          // in-flight connection that still owns its original transport.
          if (tab.connectionStatus === 'pending' && tab.protocol !== config.protocol &&
              (failedPendingTabIds.has(tab.id) || lazyRestoreTabIdsRef.current.has(tab.id)) &&
              (isStreamProtocol(tab.protocol) || isStreamProtocol(config.protocol))) {
            if (isStreamProtocol(tab.protocol)) await closeTerminalStream(tab.id);
            if (isSshTerminalTab(tab)) cancelLogin(tab.id, true);
            dispatch({ type: 'UPDATE_TAB_CONNECTION', tabId: tab.id, connection: tabConnection(config) });
            continue;
          }
          dispatch({ type: 'UPDATE_TAB_NAME', tabId: tab.id, name: config.name });
        }
      }
    }

    const wasPendingConnect = pendingConnectionId === config.id;
    if (wasPendingConnect) {
      setPendingConnectionId(null);
      const targetTabId = pendingReconnectTabId;
      setPendingReconnectTabId(null);

      // Reuse the existing disconnected/pending tab (created by the initial failed
      // connection attempt) instead of creating a new one. This avoids leaving a
      // dead tab behind after the user saves a fix and auto-connects. Prefer the
      // exact tab that opened the dialog: a primary tab has no
      // originalConnectionId, and several duplicates would be ambiguous.
      const pendingTab = targetTabId
        ? allTabs.find(tab => tab.tabType !== 'editor' && tab.tabType !== 'dashboard' && tab.id === targetTabId)
        : allTabs.find(tab =>
          !isDesktopProtocol(config.protocol) && tab.tabType !== 'editor' && tab.tabType !== 'dashboard' &&
          !tab.workspacePending && tab.originalConnectionId === config.id &&
          (tab.connectionStatus === 'disconnected' || tab.connectionStatus === 'pending')
        );
      if (targetTabId && (!pendingTab || !liveTabIdsRef.current.has(targetTabId))) return;
      if (pendingTab?.workspacePending) {
        if (isSshTerminalTab(pendingTab) && config.protocol !== 'SSH') cancelLogin(pendingTab.id, true);
        dispatch({ type: 'UPDATE_TAB_CONNECTION', tabId: pendingTab.id, connection: tabConnection(config) });
      }
      const sessionId = pendingTab ? pendingTab.id : nextDuplicateId(config.id);

      if (isStreamProtocol(config.protocol)) {
        await connectStream(config, sessionId, { existing: !!pendingTab, originalConnectionId: config.id });
        return;
      }

      if (config.protocol === 'SSH') {
        // Repair applies to exactly the tab that requested it, even when
        // several duplicates share a saved profile.
        if (targetTabId && !stateRef.current.tabToGroupMap[targetTabId]) return;
        const saved = ConnectionStorageManager.getConnection(config.id);
        if (!saved) return;
        const connect = { ...config };
        for (const field of CONNECT_SECRET_FIELDS) {
          if (!connect[field] && saved[field] && !(field === 'password' && config.askForPassword)) connect[field] = saved[field];
        }
        if (connect.askForPassword && !config.password) delete connect.password;
        connect.jumpHosts = config.jumpHosts?.map((hop, index) => ({
          ...hop, password: hop.password || saved.jumpHosts?.[index]?.password || (hop.authMethod === 'password' ? '' : undefined),
          passphrase: hop.passphrase || saved.jumpHosts?.[index]?.passphrase,
        }));
        await login(sessionId, connect, {
          origin: 'user', groupId: pendingTab ? undefined : state.activeGroupId,
          typed: { typed: CONNECT_SECRET_FIELDS.filter(field => !!config[field]),
            typedHops: config.jumpHosts?.map(hop => ({ password: !!hop.password, passphrase: !!hop.passphrase })) },
        });
        return;
      }

      // Only a pending login needs secrets. Read the freshly saved links so
      // a rotation made in the nested manager takes effect immediately. An
      // ask-every-time password lives only in the submitting form.
      const stored = ConnectionStorageManager.getConnection(config.id);
      if (!stored || (config.askForPassword && !config.password)) return;
      const connect = { ...config };
      for (const field of CONNECT_SECRET_FIELDS) {
        if (!connect[field] && stored[field] && !(field === 'password' && config.askForPassword)) {
          connect[field] = stored[field];
        }
      }
      connect.jumpHosts = config.jumpHosts?.map(hop => {
        const previous = stored.jumpHosts?.find(h => h.host === hop.host && h.port === hop.port && h.username === hop.username);
        return { ...hop, password: hop.password || previous?.password || (hop.authMethod === 'password' ? '' : undefined),
          passphrase: hop.passphrase || previous?.passphrase };
      });
      try {
        await openConnectionSecrets(connect);
      } catch (error) {
        notify.error(error instanceof Error ? error.message : t('sharedCredentials.unavailable'));
        return;
      }
      Object.assign(config, connect);

      const isSftp = config.protocol === 'SFTP';
      const isFtp = config.protocol === 'FTP';
      const isFileBrowser = isSftp || isFtp;
      const isDesktop = isDesktopProtocol(config.protocol);

      if (isDesktop) {
        await connectDesktopTab(config, sessionId, pendingTab ? undefined : state.activeGroupId);
      } else if (isFileBrowser) {
        if (!pendingTab) {
          const newTab: TerminalTab = {
            id: sessionId,
            name: config.name,
            tabType: 'file-browser',
            protocol: config.protocol,
            host: config.host,
            username: config.username,
            originalConnectionId: config.id,
            connectionStatus: 'connecting',
            reconnectCount: 0,
          };
          dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });
        } else {
          dispatch({ type: 'UPDATE_TAB_NAME', tabId: sessionId, name: config.name });
          dispatch({ type: 'RECONNECT_TAB', tabId: sessionId });
        }

        try {
          if (isSftp) {
            await sftpConnect(buildSftpConnectRequest(sessionId, config));
          } else {
            await invoke('ftp_connect', {
              request: buildFtpConnectRequest(sessionId, config),
            });
          }
          ConnectionStorageManager.updateLastConnected(config.id);
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'connected', fileEndpoint: fileEndpoint(config) });
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'disconnected' });
          if (error instanceof SshConnectionError && error.result.cancelled) return;
          notify.error(t('app.connectionFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }, [state.groups, state.activeGroupId, allTabs, dispatch, t, pendingConnectionId, pendingReconnectTabId, failedPendingTabIds, checkProtocol, connectStream, connectDesktopTab, login, cancelLogin]);

  // Get recent connections for quick connect
  const recentConnections = useRecentConnections(8);

  // Guard two quick-connect gestures in the same render.
  const runQuickConnect = useCallback(async (connectionId: string) => {
    const connectionData = ConnectionStorageManager.getConnection(connectionId);
    if (connectionData?.protocol === 'WEB') return openWeb(connectionId);

    const existingTab = allTabs.find(tab => tab.tabType !== 'editor' && tab.tabType !== 'dashboard' &&
      (tab.id === connectionId || tab.originalConnectionId === connectionId));
    if (existingTab) {
      if (!checkProtocol(existingTab.protocol)) return;
      handleTabSelect(existingTab.id);
      if (existingTab.connectionStatus === 'pending' || existingTab.connectionStatus === 'connecting') return;
      notify.info(t('app.alreadyConnected'), {
        description: t('app.alreadyConnectedDesc', { name: existingTab.name }),
      });
      return;
    }

    // A detached quick-connect terminal still owns its backend ID and
    // listeners. Reattach it instead of replacing the live transport.
    const detached = detachedSessions.find(session => session.connectionId === connectionId);
    if (detached) {
      await runReattachSession(detached);
      return;
    }

    if (!connectionData) {
      notify.error(t('app.connectionNotFound'), {
        description: t('app.connectionNotFoundDesc2'),
      });
      return;
    }
    if (!checkProtocol(connectionData.protocol)) return;
    if (isStreamProtocol(connectionData.protocol)) {
      await connectStream(connectionData, connectionId);
      return;
    }

    if (!connectionData.protocol || connectionData.protocol === 'SSH') {
      await login(connectionId, connectionData, { origin: 'user', groupId: stateRef.current.activeGroupId });
      return;
    }
    const hasCredentials = await prepareSavedConnection(connectionData);

    const isSftp = connectionData.protocol === 'SFTP';
    const isFtp = connectionData.protocol === 'FTP';
    const isFileBrowser = isSftp || isFtp;
    const isDesktop = isDesktopProtocol(connectionData.protocol);

    if (!hasCredentials) {
      setEditingConnection(toConnectionConfig(connectionData));
      setPendingConnectionId(connectionData.id);
      setConnectionDialogOpen(true);
      return;
    }

    if (isFileBrowser || isDesktop) {
      // Route through handleConnectionDialogConnect which handles SFTP/FTP
      // and RDP/VNC (desktop tab + desktop_connect)
      const config: ConnectionConfig = toConnectionConfig(connectionData);
      if (await handleConnectionDialogConnect(config) === false) return;
      notify.success(t('app.quickConnected'), {
        description: t('app.quickConnectedDesc', { name: connectionData.name }),
      });
    }
  }, [allTabs, detachedSessions, runReattachSession, handleTabSelect, handleConnectionDialogConnect, openWeb, t, checkProtocol, connectStream, login]);

  const handleQuickConnect = useCallback(async (connectionId: string) => {
    if (!beginConnect(connectionId)) return;
    try {
      await runQuickConnect(connectionId);
    } finally {
      endConnect(connectionId);
    }
  }, [runQuickConnect]);

  // Quick-connect requested from below App-level callbacks (welcome screen recents)
  useEffect(() => {
    const handler = (event: Event) => {
      const connectionId = (event as CustomEvent<{ connectionId: string }>).detail?.connectionId;
      if (connectionId) void handleQuickConnect(connectionId);
    };
    window.addEventListener(QUICK_CONNECT_EVENT, handler);
    return () => window.removeEventListener(QUICK_CONNECT_EVENT, handler);
  }, [handleQuickConnect]);

  const rememberWorkspaceTarget = (id: string, endpoint: string, source: ConnectionData) => {
    workspaceTargetsRef.current.set(id, endpoint);
    if (!holdManualRoute(id, source)) lazyRestoreTabIdsRef.current.add(id);
  };
  const showSection = (value: string) => {
    if (editorMode) setEditorSection(value);
    else setNormalSection(value);
    if (!layout.leftSidebarVisible) toggleLeftSidebar();
  };

  const port = activeSshTab?.sshPort ?? ownerTab?.fileEndpoint?.port;
  const currentHost = activeConnection?.host;
  const endpoint = currentHost && port
    ? `${currentHost.includes(':') && !currentHost.startsWith('[') ? `[${currentHost}]` : currentHost}:${port}`
    : currentHost;
  const identity = endpoint && (activeConnection?.username ? `${activeConnection.username}@${endpoint}` : endpoint);
  // Derive active connection info for StatusBar (compatible format)
  const statusBarConnection = activeConnection ? {
    name: activeConnection.name,
    protocol: ownerTab?.fileEndpoint?.ftps ? 'FTPS' : activeConnection.protocol || 'SSH',
    host: identity,
    inputTarget: activeSshTab && activeSshTab.id === activeTab?.id && activeSshTab.connectionStatus === 'connected'
      ? connectionNames[activeSshTab.id] ?? activeSshTab.name : undefined,
    runtimeId: activeSshTab?.id,
    status: sessionStatusForDisplay(activeTab, activeConnection),
  } : undefined;

  // Check if there are any tabs across all groups
  const hasAnyTabs = allTabs.length > 0;
  // Check if the grid has only one empty group (show welcome screen)
  const showWelcomeInMainArea = !hasAnyTabs && Object.keys(state.groups).length <= 1;
  // File-browser tabs don't need right sidebar (system monitor) or bottom panel (integrated file browser)
  // Desktop tabs (RDP/VNC) also don't need right sidebar or bottom panel
  const isDesktopTab = activeTab?.tabType === 'desktop';
  // The editor has a separate directory cursor and restores the shell layout on return.
  const hideExtraPanels = editorMode || activeSshTab?.connectionStatus === 'pending' || activeSshTab?.terminalOnly || activeTab?.tabType === 'local-terminal' || isFileBrowserTab || isDesktopTab || activeTab?.tabType === 'dashboard'
    || isStreamProtocol(activeConnection?.protocol) || activeConnection?.protocol === 'SFTP' || activeConnection?.protocol === 'FTP';
  const showFilePanel = layout.bottomPanelVisible && !hideExtraPanels && !!activeConnection;
  const showRightSidebar = layout.rightSidebarVisible && hasAnyTabs && !!activeConnection && !hideExtraPanels;

  return (
    <div
      className="relative h-screen flex flex-col overflow-hidden bg-background"
      // Panels turn translucent while this attribute is set (see globals.css),
      // so the single wallpaper shows through the whole shell.
      data-wallpaper={appearance.backgroundImage ? 'true' : undefined}
    >
      <AppBackground appearance={appearance} />
      <UpdateChecker
        checkSignal={updateCheckSignal}
        openDialogSignal={updateDialogSignal}
        onAnnouncement={setUpdateAnnouncement}
      />

      {broadcastOpen && <TerminalBroadcastDialog groups={state.groups} gridLayout={state.gridLayout} onClose={() => setBroadcastOpen(false)} />}

      {/* Web menu bar – on macOS shows only layout controls (native system menu handles File/Edit); on Windows/Linux shows full menus */}
      <MenuBar
        quickConnect={{ onSaved: id => { void handleQuickConnect(id); }, onDraft: draft => { handleNewTab(); setSshDraft(draft); } }}
        onBroadcast={() => setBroadcastOpen(true)}
        onNewConnection={() => { dispatchShortcutCommand('newSession'); }}
        onRecentConnectionSelect={connection => void handleQuickConnect(connection.id)}
        onNewTab={() => { dispatchShortcutCommand('newSession'); }}
        onCloseConnection={() => { dispatchShortcutCommand('closeSession'); }}
        onNextTab={() => { dispatchShortcutCommand('nextTab'); }}
        onPreviousTab={() => { dispatchShortcutCommand('previousTab'); }}
        onCloneTab={() => { dispatchShortcutCommand('duplicateSession'); }}
        onReconnect={activeTab?.tabType === 'local-terminal' && activeTab.connectionStatus !== 'disconnected'
          ? undefined : () => { dispatchShortcutCommand('reconnect'); }}
        hasActiveLocalShell={activeTab?.tabType === 'local-terminal'}
        hasActiveEditor={activeTab?.tabType === 'editor'}
        findCommand={activeTab?.tabType === 'editor' ? 'findInEditor' : activeTab?.tabType === 'file-browser' ? 'filterFiles' : 'findInTerminal'}
        onSaveConnection={() => { dispatchShortcutCommand('saveFile'); }}
        onCopy={() => runActiveTerminalCommand('copy')}
        onPaste={() => runActiveTerminalCommand('paste')}
        onSelectAll={() => runActiveTerminalCommand('select-all')}
        onFind={() => { dispatchShortcutCommand(focusedFindCommand(activeTab?.tabType === 'editor' ? 'findInEditor' : activeTab?.tabType === 'file-browser' ? 'filterFiles' : 'findInTerminal')); }}
        onFindNext={() => runActiveTerminalCommand('find-next')}
        onFindPrevious={() => runActiveTerminalCommand('find-previous')}
        onClearScreen={() => { dispatchShortcutCommand('clearTerminal'); }}
        onOpenSettings={handleOpenSettings}
        onCheckForUpdates={() => setUpdateCheckSignal((current) => current + 1)}
        updateAnnouncement={updateAnnouncement}
        onOpenUpdateDialog={() => setUpdateDialogSignal((current) => current + 1)}
        hasActiveConnection={!!activeTab}
        hasActiveTerminal={activeTerminalId !== null}
        canPaste={activeTab?.connectionStatus === 'connected'}
        onToggleLeftSidebar={toggleLeftSidebar}
        onToggleRightSidebar={toggleRightSidebar}
        onToggleBottomPanel={toggleBottomPanel}
        onToggleZenMode={toggleZenMode}
        onApplyPreset={handleApplyPreset}
        leftSidebarVisible={layout.leftSidebarVisible}
        rightSidebarVisible={showRightSidebar}
        bottomPanelVisible={layout.bottomPanelVisible && !hideExtraPanels}
        zenMode={layout.zenMode}
      />

      <Tabs orientation="vertical" activationMode="manual" value={layout.leftSidebarVisible ? leftSidebarTab : ''} onValueChange={showSection}
        className="relative z-10 flex-1 min-h-0 flex-row gap-0 overflow-hidden">
        {!layout.zenMode && (
          <nav className="workbench-rail" aria-label={t('dashboard.workspaceSections')}>
            <div>
              <TabsList aria-label={t('dashboard.workspaceSections')}>
                {[
                  { value: 'connections', label: t('dashboard.connections'), Icon: Server },
                  { value: 'dashboards', label: t('dashboard.title'), Icon: LayoutDashboard },
                  { value: 'workspaces', label: t('namedWorkspaces.title'), Icon: Layers },
                  ...(editorMode ? [{ value: 'editor-files', label: t('fileBrowser.fileList'), Icon: Folders }] : []),
                ].map(({ value, label, Icon }) => (
                  <TabsTrigger key={value} value={value} title={label} aria-label={label}
                    onMouseDown={event => {
                      // Radix activates an inactive tab on mouse-down. A click
                      // handler would see the new value and hide it immediately.
                      if (event.button === 0 && !event.ctrlKey && layout.leftSidebarVisible && value === leftSidebarTab) {
                        event.preventDefault();
                        event.currentTarget.focus();
                        toggleLeftSidebar();
                      }
                    }}
                    onKeyDown={event => {
                      if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ') &&
                          !event.repeat && layout.leftSidebarVisible && value === leftSidebarTab) {
                        event.preventDefault();
                        toggleLeftSidebar();
                      }
                    }}>
                    <Icon aria-hidden />
                  </TabsTrigger>
                ))}
              </TabsList>
              {!hideExtraPanels && activeSshTab && <button type="button" aria-pressed={showFilePanel}
                aria-label={t('app.fileBrowser')} title={t('app.fileBrowser')} onClick={toggleBottomPanel}>
                <Folders size={17} aria-hidden />
              </button>}
              {standaloneFiles && <button type="button" aria-pressed={!layout.leftSidebarVisible}
                aria-label={t('fileBrowser.workspace.fullWidth')} title={t('fileBrowser.workspace.fullWidth')} onClick={toggleLeftSidebar}>
                <Folders size={17} aria-hidden />
              </button>}
            </div>
            <button type="button" onClick={handleOpenSettings} title={t('welcome.preferences')} aria-label={t('welcome.preferences')}>
              <Settings size={17} aria-hidden />
            </button>
          </nav>
        )}
        {/* The outer divider belongs to navigation. Changing terminal tabs only
            changes the inner group's panels, so the navigation width stays put. */}
        <ResizablePanelGroup id="workspace-layout" direction="horizontal" userResizeOnly onLayout={handleNavigationLayout}>
          {/* Left Sidebar - Connection Manager */}
          {layout.leftSidebarVisible && (
            <>
              <ResizablePanel
                id="left-sidebar"
                panelRef={leftSidebarRef}
                groupResizeBehavior="preserve-pixel-size"
                order={1}
                defaultSize={leftSidebarSize}
                minSize={leftSidebarMinSize}
                maxSize={35}
              >
                <div className="h-full min-h-0 min-w-0 flex flex-col bg-sidebar @container/sidebar">
                  <TabsContent value="connections" forceMount className="flex-1 min-h-0 mt-0 data-[state=inactive]:hidden">
                <ConnectionManager
                  onConnectionSelect={handleConnectionSelect}
                  onConnectionConnect={handleConnectionConnect}
                  selectedConnectionId={selectedConnection?.id || null}
                  currentSession={leftSidebarTab === 'connections' ? activeConnection : null}
                  activeConnections={activeConnectionIds}
                  refreshTrigger={connectionSaveTrigger}
                  onNewConnection={handleNewTab}
                  onEditConnection={handleEditConnection}
                  recentConnections={recentConnections}
                  onQuickConnect={handleQuickConnect}
                  detachedSessions={detachedSessions}
                  onReattachSession={handleReattachSession}
                  onCloseDetachedSession={handleCloseDetachedSession}
                />
                  </TabsContent>
                  {editorMode && activeConnection && activeTab.editorFilePath && (
                    <TabsContent value="editor-files" className="flex-1 min-h-0 mt-0">
                      <EditorDirectory key={activeTab.id} connectionId={activeConnection.connectionId} protocol={activeConnection.protocol}
                        host={connectionNames[activeConnection.connectionId] ?? activeConnection.name}
                        filePath={activeTab.editorFilePath} connected={activeConnection.status === 'connected'}
                        dirtyPaths={new Set(allTabs.flatMap(tab => tab.editorConnectionId === activeConnection.connectionId &&
                          tab.editorFilePath && editorTabs.dirtyTabIds.has(tab.id) ? [tab.editorFilePath] : []))}
                        onOpen={handleOpenInEditor} />
                    </TabsContent>
                  )}
                  <TabsContent value="workspaces" className="flex-1 min-h-0 mt-0">
                    <NamedWorkspacesSidebar onPending={rememberWorkspaceTarget} />
                  </TabsContent>
                  <TabsContent value="dashboards" forceMount className="flex-1 min-h-0 mt-0 data-[state=inactive]:hidden"><DashboardSidebar /></TabsContent>
                </div>
              </ResizablePanel>

              <ResizableHandle />
            </>
          )}

          <ResizablePanel id="workspace" defaultSize={100 - leftSidebarSize}>
            <ResizablePanelGroup id="terminal-layout" direction="horizontal" userResizeOnly onLayout={handleToolsLayout}>
              {/* Main Content - Grid Renderer replaces ConnectionTabs + single terminal */}
              <ResizablePanel
                id="main-content"
                defaultSize={showRightSidebar ? 100 - rightSizeInGroup : 100}
                minSize={mainMinSize}
              >
                <div className="relative h-full flex flex-col">
                  <div className="flex min-h-0 flex-1 flex-col">
                    {showWelcomeInMainArea ? (
                      <WelcomeScreen
                        onBrowseConnections={() => showSection('connections')}
                        workspaces={<NamedWorkspacesSidebar overview onPending={rememberWorkspaceTarget} />}
                        onNewConnection={handleNewTab}
                        onNewLocalTerminal={() => openLocalTerminal()}
                        onOpenSettings={handleOpenSettings}
                      />
                    ) : (
                      <ResizablePanelGroup direction="vertical" className="flex-1" onLayout={handleVerticalLayout}>
                        {/* Terminal Grid Panel */}
                        <ResizablePanel id="terminal-grid" order={1} defaultSize={showFilePanel ? 100 - layout.bottomPanelSize : 100} minSize={30}>
                          <TerminalCallbacksProvider value={{
                            onShowFiles: (id, path) => {
                              if (!layout.bottomPanelVisible) toggleBottomPanel();
                              setFilesTarget({ id, path });
                            },
                            onDuplicateTab: handleDuplicateTab,
                            onNewTab: handleNewTab,
                            onNewLocalTerminal: openLocalTerminal,
                            onReconnectTab: handleReconnect,
                            closeTabShortcut: shortcutBindings.closeSession,
                            workingDirectories: terminalWorkingDirectories,
                            onWorkingDirectoryChange: handleWorkingDirectoryChange,
                            onCloseTab: handleCloseTab,
                            onShellExit: handleShellExit,
                            onCloseAllTabs: handleCloseAllTabs,
                            onCloseTabs: handleCloseTabs,
                            onDetachTab: handleDetachTab,
                            failedPendingTabIds,
                            sshLogin: { displays, answer, cancel: cancelLogin, repair: repairLogin, select: handleTabSelect },
                          }}>
                            <ErrorBoundary label={t('app.terminal')}>
                              <GridRenderer node={state.gridLayout} path={[]} />
                            </ErrorBoundary>
                          </TerminalCallbacksProvider>
                        </ResizablePanel>

                        {showFilePanel && activeConnection && (
                          <>
                            <ResizableHandle
                              aria-label={t('app.fileBrowser')}
                              title={t('fileBrowser.toolbar.resetHeight')}
                              onDoubleClick={() => filePanelRef.current?.resize(`${FILE_PANEL.initial}%`)}
                              className="file-panel-resizer"
                            />
                            <ResizablePanel
                              id="file-browser"
                              panelRef={filePanelRef}
                              order={2}
                              defaultSize={layout.bottomPanelSize}
                              minSize={FILE_PANEL.min}
                              maxSize={FILE_PANEL.max}
                            >
                              <ErrorBoundary label={t('app.fileBrowser')}>
                                <IntegratedFileBrowser
                                  revealFileRef={revealFileRef}
                                  connectionId={activeConnection.connectionId}
                                  host={connectionNames[activeConnection.connectionId] ?? activeConnection.host}
                                  isConnected={activeConnection.status === 'connected'}
                                  terminalWorkingDirectory={terminalWorkingDirectories[activeConnection.connectionId]}
                                  raised={layout.bottomPanelSize >= FILE_PANEL.max - 0.1}
                                  onToggleHeight={toggleFilePanelHeight}
                                  onClose={toggleBottomPanel}
                                  onOpenInLogMonitor={handleOpenInLogMonitor}
                                  onOpenInEditor={handleOpenInEditor}
                                />
                              </ErrorBoundary>
                            </ResizablePanel>
                          </>
                        )}
                      </ResizablePanelGroup>
                    )}
                  </div>
                </div>
              </ResizablePanel>

              {showRightSidebar && (
                <>
                  <ResizableHandle />

                  {/* Right Sidebar - Monitor/Logs using activeConnection from context */}
                  <ResizablePanel
                    id="right-sidebar"
                    panelRef={rightSidebarRef}
                    groupResizeBehavior="preserve-pixel-size"
                    defaultSize={rightSizeInGroup}
                    minSize={rightSidebarMinSize / workspaceFraction}
                  >
                    <Tabs value={rightSidebar.active} onValueChange={selectRightTab} className="inspector h-full min-w-0 min-h-0 flex flex-col bg-sidebar gap-0">
                      {activeConnection && <header className="inspector-identity">
                        <Server className="size-4 shrink-0 text-info" aria-hidden />
                        <div className="min-w-0">
                          <strong className="block truncate">{connectionNames[activeConnection.connectionId] ?? activeConnection.name}</strong>
                          <bdi className="block truncate font-mono text-muted-foreground" title={identity}>{identity}</bdi>
                        </div>
                        <span className="ms-auto shrink-0 text-info">{activeConnection.protocol}</span>
                      </header>}
                      <TabsList className="flex w-auto shrink-0 justify-start overflow-x-auto mx-2 mt-2">
                        <TabsTrigger value="monitor" className="text-xs px-2">{t('app.monitor')}</TabsTrigger>
                        <TabsTrigger value="logs" className="text-xs px-2">{t('app.logs')}</TabsTrigger>
                        <TabsTrigger value="commands" className="text-xs px-2">{t('app.quickCommands')}</TabsTrigger>
                        <TabsTrigger value="port-forwarding" className="text-xs px-2" title={t('portForwarding.title')}>{t('app.portForwarding')}</TabsTrigger>
                      </TabsList>

                      <div className="flex-1 mt-0 overflow-hidden relative">
                        <TabsContent value="monitor" forceMount className="absolute inset-0 mt-0 p-2 data-[state=inactive]:hidden">
                          <div ref={attachMonitorHost} className="h-full overflow-hidden" />
                        </TabsContent>

                        <TabsContent value="logs" forceMount className="absolute inset-0 mt-0 p-2 data-[state=inactive]:hidden">
                          {activeConnection && rightSidebar.mounted.has('logs') ? (
                            <ErrorBoundary label={t('app.logMonitor')}>
                              <LogMonitor
                                connectionId={activeConnection.connectionId}
                                externalLogPath={externalLogPath}
                                externalLogPathKey={externalLogPathKey}
                                active={rightSidebar.active === 'logs'}
                                connectionStatus={activeConnection.status}
                              />
                            </ErrorBoundary>
                          ) : null}
                        </TabsContent>

                        <TabsContent value="commands" forceMount className="absolute inset-0 mt-0 p-2 data-[state=inactive]:hidden">
                          <div className="h-full overflow-hidden">
                            {rightSidebar.mounted.has('commands') ? (
                              <ErrorBoundary label={t('app.quickCommands')}>
                                <QuickCommandsPanel
                                  activeTerminalId={activeTab?.connectionStatus === 'connected' ? activeTerminalId : null}
                                  activeTerminalName={activeTab && activeTerminalId && activeGroup
                                    ? getTerminalTabLabel(activeTab, activeGroup.tabs, t) : undefined}
                                  reconnectCount={activeTab?.reconnectCount}
                                />
                              </ErrorBoundary>
                            ) : null}
                          </div>
                        </TabsContent>

                        <TabsContent value="port-forwarding" forceMount className="absolute inset-0 mt-0 p-2 data-[state=inactive]:hidden">
                          {rightSidebar.mounted.has('port-forwarding') ? (
                            <ErrorBoundary label={t('portForwarding.title')}>
                              <PortForwardingPanel
                                connectionId={activeSshTab?.connectionStatus === 'connected' ? activeSshTab.id : null}
                                savedConnectionId={activeSshTab?.originalConnectionId ?? activeSshTab?.id ?? null}
                                connectionNames={connectionNames}
                                onActivateSession={id => {
                                  const detached = detachedSessions.find(session => session.connectionId === id);
                                  if (detached) void handleReattachSession(detached);
                                  else handleTabSelect(id);
                                }}
                              />
                            </ErrorBoundary>
                          ) : null}
                        </TabsContent>
                      </div>
                    </Tabs>
                  </ResizablePanel>
                </>
              )}
            </ResizablePanelGroup>
          </ResizablePanel>
        </ResizablePanelGroup>
      </Tabs>

      <SessionMonitors
        host={monitorHost}
        tabs={allTabs}
        visibleConnectionId={showRightSidebar && rightSidebar.active === 'monitor' ? activeConnection?.connectionId : undefined}
        onColumnsChange={handleMonitorColumnsChange}
      />
      <StatusBar
        activeConnection={statusBarConnection}
        dashboard={activeTab?.tabType === 'dashboard' && activeTab.dashboardId
          ? { id: activeTab.dashboardId, name: activeTab.name } : undefined}
      />

      {/* Modals */}
      <HostKeyChangedDialog />
      <SshKeyUnlockDialog />
      {webConfirmation}
      <ConnectionDialog
        sshDraft={sshDraft}
        onWebSaved={rememberWebAddress}
        onOpenWeb={openWeb}
        editingWebConnection={editingWebConnection}
        open={connectionDialogOpen}
        onOpenChange={(open) => {
          setConnectionDialogOpen(open);
          if (!open) {
            setSshDraft(undefined);
            setPendingConnectionId(null);
            setPendingReconnectTabId(null);
            setConnectionInitialFolder(undefined);
            setEditingConnection(null);
            setEditingWebConnection(null);
            setConnectionSaveTrigger(t => t + 1);
          }
        }}
        onConnect={handleConnectionDialogConnect}
        onSave={handleSaveConnection}
        editingConnection={editingConnection}
        pendingLogin={!!editingConnection?.id && pendingConnectionId === editingConnection.id}
        initialFolder={connectionInitialFolder}
      />

      <SettingsModal
        open={settingsModalOpen}
        showLocalShell={showLocalShellSettings}
        onOpenChange={setSettingsModalOpen}
        onCheckForUpdates={() => setUpdateCheckSignal((current) => current + 1)}
      />

      {/* Quit confirmation while SSH sessions are still connected (emitted
          by the backend quit guard). Only the Cancel button notifies the
          backend — clicking Quit must not cancel the quit it just confirmed,
          so onOpenChange merely clears the prompt state. */}
      <AlertDialog
        open={sessionQuitCount !== null}
        onOpenChange={(open) => {
          if (!open) setSessionQuitCount(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('app.quitSessionsTitle', { count: sessionQuitCount ?? 0 })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('app.quitSessionsDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              onClick={() => {
                invoke('cancel_app_quit').catch(() => {});
              }}
            >
              {t('common.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: 'destructive' })}
              onClick={() => {
                void invoke('confirm_app_quit').catch(() => {});
              }}
            >
              {t('app.quitSessionsConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* VS Code-style notifications (#246): anchored bottom-right above the
          status bar (top-right covered the right sidebar during session
          restore), stacked with hover-to-expand, and every toast carries a
          close button. Styling lives in ui/sonner.tsx + the .toaster skin in
          index.css. */}
      <Toaster
        closeButton
        position="bottom-right"
        visibleToasts={3}
        expand={false}
        gap={8}
        offset={{ bottom: 40, right: 16 }}
      />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary label="R-Shell">
      <LayoutProvider>
        <TerminalGroupProvider>
          <DashboardProvider>
            <EditorTabsProvider>
              <AppContent />
            </EditorTabsProvider>
          </DashboardProvider>
        </TerminalGroupProvider>
      </LayoutProvider>
    </ErrorBoundary>
  );
}
