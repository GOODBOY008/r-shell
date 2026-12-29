import React, { useState, useReducer, useEffect, useRef, useMemo } from 'react';
import type { TerminalGroupState, TerminalGroup, TerminalTab } from './terminal-group-types';
import { terminalGroupReducer, createDefaultState } from './terminal-group-reducer';
import { saveState, loadState, migrateFromLegacy, STORAGE_KEY } from './terminal-group-serializer';
import { isRestoreSessionsOnStartupEnabled } from './startup-restore';
import { TerminalGroupContext } from './use-terminal-groups';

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
  // An empty split inherits the SSH panels of the tab the user just left.
  // Track only its id so reconnects and removals are resolved from live state.
  const activeGroup = state.groups[state.activeGroupId] ?? null;
  const activeTab = activeGroup?.tabs.find(tab => tab.id === activeGroup.activeTabId) ?? null;
  const [lastConnectionTabId, setLastConnectionTabId] = useState<string | null>(null);
  if (activeTab) {
    const supportsPanels = (activeTab.tabType === undefined || activeTab.tabType === 'terminal' || activeTab.tabType === 'editor')
      && (!activeTab.protocol || activeTab.protocol === 'SSH');
    const panelTabId = supportsPanels ? activeTab.id : null;
    if (panelTabId !== lastConnectionTabId) setLastConnectionTabId(panelTabId);
  } else if (lastConnectionTabId && !state.tabToGroupMap[lastConnectionTabId]) {
    setLastConnectionTabId(null);
  }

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
    let fallbackTab: TerminalTab | null = null;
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
  }, [state, activeGroup, activeTab, lastConnectionTabId]);

  return (
    <TerminalGroupContext.Provider value={contextValue}>
      {children}
    </TerminalGroupContext.Provider>
  );
}
