import React, {
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import { RefreshCw } from 'lucide-react';
import { Button } from '../ui/button';
import { useTerminalGroups } from '../../lib/terminal-group-context';
import { useTerminalCallbacks } from '../../lib/terminal-callbacks-context';
import { APP_SETTINGS_CHANGED_EVENT } from '../../lib/keyboard-shortcuts';
import { ensureCustomFont } from '../../lib/custom-fonts';
import { loadAppearanceSettings, type TerminalAppearanceSettings } from '../../lib/terminal-config';
import { isInteractiveTerminalTab, type TerminalTab } from '../../lib/terminal-group-types';
import { isTerminalTabVisible } from '../../lib/terminal-group-reducer';
import { ConnectionStorageManager } from '../../lib/connection-storage';
import { isStreamProtocol } from '../../lib/protocol-config';
import { desktopTabDisplay } from '../../lib/desktop-connect';
import type { DesktopScalingMode } from '../../lib/desktop-utils';
import { SshLoginPanel } from './ssh-login-panel';
import { PtyTerminal } from '../pty-terminal';
import { FileBrowserView } from '../file-browser-view';
import { DesktopViewer } from '../desktop-viewer';
import { createEditorTab } from '../../lib/editor-tabs';
import { useEditorTabs } from '../../lib/editor-tabs-context';
import { DashboardView } from '../dashboard-view';

// The editor owns CodeMirror (~1 MB of chunks). Most sessions never open a
// file, so load it on first use instead of paying for it at startup.
const FileEditorView = lazy(() =>
  import('../file-editor-view').then((module) => ({ default: module.FileEditorView })),
);

type PortalSlot = 'content' | 'file-actions';

interface TerminalTabPortalContextValue {
  getPortalNode: (tabId: string, slot?: PortalSlot) => HTMLDivElement;
}

const TerminalTabPortalContext = createContext<TerminalTabPortalContextValue | null>(null);

function useThemeKey(): number {
  const [themeKey, setThemeKey] = useState(0);

  useEffect(() => {
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.attributeName === 'class') {
          setThemeKey((key) => key + 1);
          break;
        }
      }
    });

    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });

    return () => observer.disconnect();
  }, []);

  return themeKey;
}

// Read settings (including any wallpaper) once per change for all live tabs.
function useTerminalAppearance() {
  const [appearance, setAppearance] = useState(loadAppearanceSettings);

  useEffect(() => {
    let revision = 0;
    const onSettingsChanged = () => {
      // xterm builds its glyph atlas as soon as the font option changes.
      const current = ++revision;
      const next = loadAppearanceSettings();
      void ensureCustomFont(next.fontFamily).catch(() => {}).then(() => {
        if (current === revision) setAppearance(next);
      });
    };
    window.addEventListener(APP_SETTINGS_CHANGED_EVENT, onSettingsChanged);
    return () => {
      revision++;
      window.removeEventListener(APP_SETTINGS_CHANGED_EVENT, onSettingsChanged);
    };
  }, []);

  return appearance;
}

function TerminalTabContent({ tab, themeKey, appearance }: {
  tab: TerminalTab;
  themeKey: number;
  appearance: TerminalAppearanceSettings;
}) {
  const { t } = useTranslation();
  const { state, dispatch } = useTerminalGroups();
  const editorTabs = useEditorTabs();
  const portals = useContext(TerminalTabPortalContext);
  const { onReconnectTab, onDetachTab, onCloseTab, onShowFiles, failedPendingTabIds, sshLogin } = useTerminalCallbacks();
  const login = sshLogin?.displays.get(tab.id);
  const savedConnectionId = tab.originalConnectionId || tab.id;
  const groupId = state.tabToGroupMap[tab.id];
  const group = groupId ? state.groups[groupId] : undefined;
  const isActive = groupId === state.activeGroupId && group?.activeTabId === tab.id;
  const isVisible = isTerminalTabVisible(state, tab.id);
  const isLocal = tab.tabType === 'local-terminal';
  const isStream = isStreamProtocol(tab.protocol);
  const isTerminal = isInteractiveTerminalTab(tab);
  // A restored local shell starts in its visible pane. Once mounted, switching
  // tabs only hides the portal and must preserve the shell and scrollback.
  const [localMounted, setLocalMounted] = useState(isLocal && isVisible);
  if (isLocal && isVisible && !localMounted) setLocalMounted(true);
  const handleShellName = useCallback((name: string) => {
    dispatch({ type: 'UPDATE_TAB_NAME', tabId: tab.id, name });
  }, [dispatch, tab.id]);
  const isViewingTerminal = isVisible && isTerminal && tab.connectionStatus !== 'pending';

  // This content owner survives grid host reparenting. A layout-only host remount
  // must not acknowledge hidden output; only a committed visible terminal does.
  useLayoutEffect(() => {
    if (isViewingTerminal) dispatch({ type: 'ACKNOWLEDGE_TAB_OUTPUT', tabId: tab.id });
  }, [dispatch, isViewingTerminal, tab.id]);

  const handleOutput = useCallback(() => {
    dispatch({ type: 'MARK_TAB_UNREAD_OUTPUT', tabId: tab.id, reconnectCount: tab.reconnectCount });
  }, [dispatch, tab.id, tab.reconnectCount]);

  const handleActivateGroup = useCallback(() => {
    if (groupId && state.activeGroupId !== groupId) {
      dispatch({ type: 'ACTIVATE_GROUP', groupId });
    }
  }, [dispatch, groupId, state.activeGroupId]);

  const handleReconnect = useCallback(() => {
    if (onReconnectTab) {
      void onReconnectTab(tab.id);
      return;
    }
    dispatch({ type: 'RECONNECT_TAB', tabId: tab.id });
  }, [dispatch, onReconnectTab, tab.id]);

  const handleDetach = useCallback(() => {
    if (onDetachTab) {
      void onDetachTab(tab.id);
      return;
    }
    // Fallback: no App-level handler — nothing to do.
  }, [onDetachTab, tab.id]);

  const handleReconnectKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const isTerminalTab = tab.tabType === undefined || tab.tabType === 'terminal';
      if (
        !isTerminalTab ||
        !isActive ||
        tab.connectionStatus !== 'disconnected' ||
        event.repeat ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229 ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        event.key.toLowerCase() !== 'r'
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      handleReconnect();
    },
    [handleReconnect, isActive, tab.connectionStatus, tab.tabType],
  );

  // A stale PTY may report closed after a new login has already started.
  // A pending pane cannot accept status from the previous PTY generation.
  const mountedGeneration = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    mountedGeneration.current = login ? undefined : tab.reconnectCount;
    return () => { mountedGeneration.current = undefined; };
  }, [login, tab.reconnectCount]);
  const handleConnectionStatusChange = useCallback(
    (
      connectionId: string,
      status: 'connected' | 'connecting' | 'disconnected' | 'pending',
    ) => {
      if (mountedGeneration.current === tab.reconnectCount) {
        dispatch({ type: 'UPDATE_TAB_STATUS', tabId: connectionId, status });
      }
    },
    [dispatch, tab.reconnectCount],
  );

  const handleScalingChange = useCallback((mode: DesktopScalingMode) => {
    try {
      ConnectionStorageManager.rememberRdpScalingMode(savedConnectionId, mode);
    } catch (error) {
      console.warn('Failed to save RDP scaling preference:', error);
    }
  }, [savedConnectionId]);

  let content: React.ReactNode;

  if (tab.tabType === 'dashboard') {
    content = <DashboardView dashboardId={tab.dashboardId ?? ''} visible={isVisible} />;
  } else if (tab.tabType === 'desktop' && tab.connectionStatus !== 'pending') {
    const profile = tab.rdpResolution === undefined || tab.rdpScalingMode === undefined
      ? ConnectionStorageManager.getConnection(savedConnectionId)
      : undefined;
    content = (
      <DesktopViewer
        connectionId={tab.id}
        connectionName={tab.name}
        host={tab.host}
        protocol={tab.protocol}
        rdpResolution={tab.rdpResolution ?? profile?.rdpResolution}
        rdpScalingMode={tab.rdpScalingMode ?? (profile && desktopTabDisplay(profile).rdpScalingMode)}
        onScalingChange={handleScalingChange}
        isConnected={tab.connectionStatus === 'connected'}
        isActive={isActive}
        onReconnect={onReconnectTab ? automatic => void onReconnectTab(tab.id, automatic) : handleReconnect}
        onDisconnected={() => handleConnectionStatusChange(tab.id, 'disconnected')}
      />
    );
  } else if (tab.tabType === 'file-browser' && tab.connectionStatus !== 'pending') {
    content = (
      <FileBrowserView
        actionsHost={portals?.getPortalNode(tab.id, 'file-actions')}
        port={tab.fileEndpoint?.port}
        isConnecting={tab.connectionStatus === 'connecting'}
        username={tab.username}
        onOpenInEditor={(path, name) => {
          const editor = createEditorTab({ connectionId: tab.id, savedConnectionId, name: tab.name, host: tab.host,
            username: tab.username, protocol: tab.protocol, status: tab.connectionStatus }, path, name);
          dispatch({ type: 'OPEN_EDITOR_TAB', tab: editor });
          editorTabs?.focusTab(editor.id);
        }}
        connectionId={tab.id}
        connectionName={tab.name}
        host={tab.host}
        protocol={tab.fileEndpoint?.ftps ? 'FTPS' : tab.protocol}
        isConnected={tab.connectionStatus === 'connected'}
        isActive={isActive}
        onReconnect={handleReconnect}
      />
    );
  } else if (tab.tabType === 'editor' && tab.editorFilePath && tab.editorConnectionId) {
    const ownerId = tab.editorConnectionId;
    const sourcePath = tab.editorFilePath;
    const ownerGroup = state.tabToGroupMap[ownerId];
    const owner = state.groups[ownerGroup]?.tabs.find(item => item.id === ownerId);
    const activateOwner = () => {
      dispatch({ type: 'ACTIVATE_GROUP', groupId: ownerGroup });
      dispatch({ type: 'ACTIVATE_TAB', groupId: ownerGroup, tabId: ownerId });
    };
    content = (
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center">
            <RefreshCw className="h-4 w-4 animate-spin text-muted-foreground" />
          </div>
        }
      >
        <FileEditorView
          tabId={tab.id}
          backTarget={tab.protocol === 'SFTP' || tab.protocol === 'FTP' ? 'files' : 'terminal'}
          isActive={isActive}
          host={tab.host}
          onClose={onCloseTab ? () => onCloseTab(tab.id) : undefined}
          onBackToTerminal={owner ? activateOwner : undefined}
          onBackToFiles={owner?.protocol === 'SSH' && !owner.terminalOnly && onShowFiles ? () => {
            activateOwner();
            onShowFiles(ownerId, sourcePath);
          } : undefined}
          connectionId={tab.editorConnectionId}
          filePath={tab.editorFilePath}
          fileName={tab.name}
          isConnected={tab.connectionStatus === 'connected'}
        />
      </Suspense>
    );
  } else if (isLocal && !isVisible && !localMounted) {
    content = null;
  } else if (sshLogin && login && !isStream) {
    const owner = login.owner ? state.groups[state.tabToGroupMap[login.owner]]?.tabs.find(item => item.id === login.owner) : undefined;
    content = <SshLoginPanel tab={tab} view={login} login={sshLogin} active={isActive} ownerName={owner?.name} connect={handleReconnect} />;
  } else if (!isLocal && tab.connectionStatus === 'pending') {
    // A `pending` tab whose latest connect attempt failed is not waiting for
    // anything: offer an explicit Connect action instead of the pulsing
    // placeholder.
    const hasFailedConnect = failedPendingTabIds?.has(tab.id) ?? false;
    content = (
      <div className="h-full w-full flex items-center justify-center bg-muted/30">
        <div className="text-center text-muted-foreground space-y-3">
          {hasFailedConnect ? (
            <>
              {tab.tabType !== 'desktop' && <div>{t('app.connectFailedHint')}</div>}
              <Button size="sm" variant="outline" onClick={handleReconnect}>
                <RefreshCw className="mr-2 h-4 w-4" />
                {t('app.connectNow')}
              </Button>
            </>
          ) : (
            <div className="animate-pulse">{t(isStream ? 'terminalStream.opening' : 'app.waitingForConnection')}</div>
          )}
        </div>
      </div>
    );
  } else {
    content = (
      <PtyTerminal
        key={`${tab.id}-${tab.reconnectCount}`}
        connectionId={tab.id}
        savedConnectionId={isLocal || isStream ? undefined : savedConnectionId}
        protocol={tab.protocol}
        localShell={isLocal}
        onShellName={isLocal ? handleShellName : undefined}
        connectionName={tab.name}
        host={tab.host}
        username={tab.username}
        themeKey={themeKey}
        appearance={appearance}
        isActive={isActive}
        onOutput={!isVisible && !tab.hasUnreadOutput ? handleOutput : undefined}
        onConnectionStatusChange={handleConnectionStatusChange}
        onDetach={isLocal || isStream ? undefined : handleDetach}
      />
    );
  }

  // Portal events follow the React owner tree rather than the host's DOM ancestry.
  // Activate the owning group here so clicking/focusing portal content retains the
  // same behaviour that TerminalGroupView previously provided.
  return (
    <div
      className="h-full w-full"
      onMouseDownCapture={handleActivateGroup}
      onFocusCapture={handleActivateGroup}
      onKeyDown={handleReconnectKeyDown}
    >
      {content}
    </div>
  );
}

/**
 * Owns one stable DOM container per tab and renders the live tab content into it.
 *
 * The recursive grid is free to remount or reparent lightweight portal hosts while
 * the actual terminal component remains mounted in the same portal container.
 * This prevents layout-only operations from closing WebSocket and PTY sessions.
 */
export function TerminalTabPortalProvider({ children }: { children: React.ReactNode }) {
  const { state } = useTerminalGroups();
  const [portalNodes] = useState(() => new Map<string, { tabId: string; node: HTMLDivElement }>());
  const themeKey = useThemeKey();
  const appearance = useTerminalAppearance();

  const allTabs = useMemo(
    () => Object.values(state.groups).flatMap((group) => group.tabs),
    [state.groups],
  );

  const getPortalNode = useCallback((tabId: string, slot: PortalSlot = 'content'): HTMLDivElement => {
    const key = `${slot}:${tabId}`;
    const existing = portalNodes.get(key);
    if (existing) return existing.node;

    const node = document.createElement('div');
    if (slot === 'content') {
      node.className = 'h-full w-full';
      node.dataset.terminalTabPortal = tabId;
    } else {
      node.dataset.fileActions = tabId;
    }
    portalNodes.set(key, { tabId, node });
    return node;
  }, [portalNodes]);

  useEffect(() => {
    const liveTabIds = new Set(allTabs.map((tab) => tab.id));
    for (const [key, { tabId, node }] of portalNodes) {
      if (!liveTabIds.has(tabId)) {
        node.remove();
        portalNodes.delete(key);
      }
    }
  }, [allTabs, portalNodes]);

  const contextValue = useMemo(() => ({ getPortalNode }), [getPortalNode]);

  return (
    <TerminalTabPortalContext.Provider value={contextValue}>
      {children}
      {allTabs.map((tab) =>
        createPortal(
          <TerminalTabContent tab={tab} themeKey={themeKey} appearance={appearance} />,
          getPortalNode(tab.id),
          tab.id,
        ),
      )}
    </TerminalTabPortalContext.Provider>
  );
}

export function TerminalTabPortalHost({
  tabId,
  isActive,
  slot = 'content',
}: {
  slot?: PortalSlot;
  tabId: string;
  isActive: boolean;
}) {
  const context = useContext(TerminalTabPortalContext);
  const hostRef = useRef<HTMLDivElement>(null);

  if (!context) {
    throw new Error('TerminalTabPortalHost must be used within TerminalTabPortalProvider');
  }

  const { getPortalNode } = context;

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const portalNode = getPortalNode(tabId, slot);
    host.appendChild(portalNode);

    return () => {
      if (portalNode.parentElement === host) {
        host.removeChild(portalNode);
      }
    };
  }, [getPortalNode, slot, tabId]);

  if (slot === 'file-actions') return <div ref={hostRef} className="file-actions-slot" />;

  return (
    <div
      ref={hostRef}
      data-terminal-tab-host={tabId}
      className="absolute inset-0"
      style={{ display: isActive ? 'block' : 'none' }}
      aria-hidden={!isActive}
    />
  );
}
