import React, { createContext, useContext, useReducer, useEffect, useRef, useMemo } from 'react';
import type { TerminalGroupState, TerminalGroupAction, TerminalGroup, TerminalTab } from './terminal-group-types';
import { terminalGroupReducer, createDefaultState } from './terminal-group-reducer';
import { saveState, loadState, migrateFromLegacy, STORAGE_KEY } from './terminal-group-serializer';
import { isRestoreSessionsOnStartupEnabled } from './startup-restore';

interface TerminalGroupContextType {
  state: TerminalGroupState;
  dispatch: React.Dispatch<TerminalGroupAction>;
  /** 当前活动组 */
  activeGroup: TerminalGroup | null;
  /** 当前活动标签页 */
  activeTab: TerminalTab | null;
  /** 当前活动连接信息（驱动面板联动） */
  activeConnection: {
    connectionId: string;
    savedConnectionId?: string;
    name: string;
    protocol: string;
    host?: string;
    username?: string;
    status: 'connected' | 'connecting' | 'disconnected' | 'pending';
  } | null;
}

const TerminalGroupContext = createContext<TerminalGroupContextType | null>(null);

function initializeState(): TerminalGroupState {
  migrateFromLegacy();

  // The user opted out of session restore ("Reconnect Sessions on Startup"
  // off, issue #126): start with a fresh, empty workspace instead of reopening
  // the previous session's tabs. The persisted layout is discarded too, so a
  // later re-enable of the setting can never resurrect stale tabs saved
  // before it was switched off.
  if (!isRestoreSessionsOnStartupEnabled()) {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Storage unavailable — starting from the default state is still correct.
    }
    return createDefaultState();
  }

  const loaded = loadState();
  if (!loaded) return createDefaultState();

  // Reset all tabs to 'pending' — SSH sessions don't survive app restart.
  // This indicates the tab needs SSH connection to be established.
  // The restoreConnections effect in App.tsx will re-establish connections.
  const groups: Record<string, TerminalGroup> = {};
  const tabToGroupMap: Record<string, string> = {};
  
  for (const [id, group] of Object.entries(loaded.groups)) {
    groups[id] = {
      ...group,
      tabs: group.tabs.map((tab) => ({
        ...tab,
        // A restored local tab will use the current device preference on launch.
        name: tab.tabType === 'local-terminal' ? '' : tab.name,
        connectionStatus: tab.tabType === 'dashboard' ? 'disconnected' as const : 'pending' as const,
      })),
    };
    for (const tab of group.tabs) {
      tabToGroupMap[tab.id] = id;
    }
  }
  return { ...loaded, groups, tabToGroupMap };
}

export function TerminalGroupProvider({ children }: { children: React.ReactNode }) {
  const [state, dispatch] = useReducer(terminalGroupReducer, undefined, initializeState);

  const isInitialMount = useRef(true);
  const prevGroupCountRef = useRef(Object.keys(state.groups).length);
  // An empty split inherits the panels of the tab the user just left.
  const lastConnectionTabIdRef = useRef<string | null>(null);

  useEffect(() => {
    const group = state.groups[state.activeGroupId];
    const tab = group?.tabs.find((t) => t.id === group.activeTabId);
    if (!tab) return;
    // Legacy SSH tabs can lack a type or protocol. Clear the fallback when
    // leaving a tab whose protocol cannot serve the SSH panels.
    const supportsPanels = (tab.tabType === undefined || tab.tabType === 'terminal' || tab.tabType === 'editor')
      && (!tab.protocol || tab.protocol === 'SSH');
    lastConnectionTabIdRef.current = supportsPanels ? tab.id : null;
  }, [state.activeGroupId, state.groups]);

  // Save state on every change (skip the initial mount to avoid re-saving loaded state)
  useEffect(() => {
    if (isInitialMount.current) {
      isInitialMount.current = false;
      return;
    }
    saveState(state);
  }, [state]);

  // When the number of groups changes (split/merge), fire window resize events
  // so all PtyTerminal instances refit to their new container dimensions.
  // Multiple staggered events ensure the terminal catches the final layout size
  // after react-resizable-panels finishes its CSS transitions.
  useEffect(() => {
    const groupCount = Object.keys(state.groups).length;
    if (groupCount !== prevGroupCountRef.current) {
      prevGroupCountRef.current = groupCount;
      const delays = [50, 150, 300];
      const timers = delays.map(ms =>
        setTimeout(() => window.dispatchEvent(new Event('resize')), ms)
      );
      return () => timers.forEach(clearTimeout);
    }
  }, [state.groups]);

  const contextValue = useMemo(() => {
    const activeGroup = state.groups[state.activeGroupId] ?? null;
    const activeTab = activeGroup?.tabs.find((t) => t.id === activeGroup.activeTabId) ?? null;

    // Keep the panels bound to the last real connection when the active group
    // is empty (right after a split). Resolve the id against live state so the
    // fallback reflects the tab's current status, not a stale snapshot.
    let fallbackTab: TerminalTab | null = null;
    const lastConnectionTabId = lastConnectionTabIdRef.current;
    if (!activeTab && lastConnectionTabId) {
      const fallbackGroupId = state.tabToGroupMap[lastConnectionTabId];
      fallbackTab = state.groups[fallbackGroupId]?.tabs.find(
        (t) => t.id === lastConnectionTabId,
      ) ?? null;
    }
    const connectionTab = activeTab ?? fallbackTab;

    // An editor's creation-time status can outlive reconnects or the owning tab.
    const editorOwnerId = connectionTab?.tabType === 'editor' ? connectionTab.editorConnectionId : undefined;
    const editorOwner = editorOwnerId
      ? state.groups[state.tabToGroupMap[editorOwnerId]]?.tabs.find(tab => tab.id === editorOwnerId)
      : undefined;
    const activeConnection = connectionTab && connectionTab.tabType !== 'dashboard' && connectionTab.tabType !== 'local-terminal'
      ? {
          connectionId: connectionTab.editorConnectionId ?? connectionTab.id,
          savedConnectionId: connectionTab.originalConnectionId ?? connectionTab.editorConnectionId ?? connectionTab.id,
          name: connectionTab.editorConnectionName ?? connectionTab.name,
          protocol: connectionTab.protocol ?? '',
          host: connectionTab.host,
          username: connectionTab.username,
          status: connectionTab.tabType === 'editor' ? editorOwner?.connectionStatus ?? 'disconnected' : connectionTab.connectionStatus,
        }
      : null;

    return { state, dispatch, activeGroup, activeTab, activeConnection };
  }, [state]);

  return (
    <TerminalGroupContext.Provider value={contextValue}>
      {children}
    </TerminalGroupContext.Provider>
  );
}

export function useTerminalGroups(): TerminalGroupContextType {
  const context = useContext(TerminalGroupContext);
  if (!context) {
    throw new Error('useTerminalGroups must be used within a TerminalGroupProvider');
  }
  return context;
}
