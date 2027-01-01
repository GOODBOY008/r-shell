import { useCallback } from 'react';
import { Plus, Terminal, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useTerminalGroups } from '../../lib/terminal-group-context';
import { useTerminalCallbacks } from '../../lib/terminal-callbacks-context';
import { openAppSettings } from '../../lib/app-events';
import { GroupTabBar } from './group-tab-bar';
import { TerminalTabPortalHost } from './terminal-tab-portals';
import { WelcomeScreen } from '../welcome-screen';

interface TerminalGroupViewProps {
  groupId: string;
}

export function TerminalGroupView({ groupId }: TerminalGroupViewProps) {
  const { t } = useTranslation();
  const { state, dispatch } = useTerminalGroups();
  const { workingDirectories, onDuplicateTab, onNewTab, onNewLocalTerminal, onReconnectTab, onCloseTab, onCloseAllTabs, onCloseTabs, closeTabShortcut, onDetachTab } = useTerminalCallbacks();
  const group = state.groups[groupId];
  const isActive = state.activeGroupId === groupId;

  const handleMouseDown = useCallback(() => {
    if (!isActive) {
      dispatch({ type: 'ACTIVATE_GROUP', groupId });
    }
  }, [dispatch, groupId, isActive]);

  const handleReconnect = useCallback(
    (tabId: string) => {
      if (onReconnectTab) {
        // Full reconnect: re-establishes the backend SSH/SFTP/desktop session
        // before remounting the terminal (App.tsx dispatches RECONNECT_TAB on success).
        void onReconnectTab(tabId);
      } else {
        // Fallback: just remount the terminal component.
        dispatch({ type: 'RECONNECT_TAB', tabId });
      }
    },
    [dispatch, onReconnectTab],
  );

  if (!group) return null;

  const isLastGroup = Object.keys(state.groups).length === 1;
  const selected = group.tabs.find(tab => tab.id === group.activeTabId);
  const showWelcome = group.tabs.length === 0 && isLastGroup;
  const ssh = selected?.protocol === 'SSH' && selected.connectionStatus === 'connected' && (!selected.tabType || selected.tabType === 'terminal');
  const currentDirectory = ssh && selected ? workingDirectories?.[selected.id]?.path : undefined;

  // Keep the terminal's dimensions stable when focus moves between groups.
  // The active-group marker is an overlay instead of a border so it neither
  // consumes layout nor gets covered by the opaque tab bar / terminal surface.
  const containerClass = 'relative h-full w-full min-w-0 flex flex-col';

  return (
    <section
      data-group-id={groupId}
      data-input-target={isActive && !isLastGroup || undefined}
      data-testid={`terminal-group-view-${groupId}`}
      className={containerClass}
      onMouseDownCapture={handleMouseDown}
      // Focus also activates the group when navigating its controls with Tab.
      // Never cancel descendant key events: buttons and xterm need their defaults.
      onFocusCapture={handleMouseDown}
      aria-label={t('terminal.groupAriaLabel', { id: groupId })}
    >
      <GroupTabBar
        groupId={groupId}
        tabs={group.tabs}
        activeTabId={group.activeTabId}
        actions={selected?.tabType === 'file-browser' && selected.connectionStatus !== 'pending'
          ? <TerminalTabPortalHost tabId={selected.id} slot="file-actions" isActive />
          : undefined}
        onReconnect={handleReconnect}
        onDuplicateTab={onDuplicateTab}
        onNewTab={onNewTab}
        onNewLocalTerminal={onNewLocalTerminal}
        onCloseTab={onCloseTab}
        onCloseAllTabs={onCloseAllTabs}
        onCloseTabs={onCloseTabs}
        closeTabShortcut={closeTabShortcut}
        onDetachTab={onDetachTab}
      />
      {selected && (ssh || (!isLastGroup && (!selected.tabType || selected.tabType === 'terminal' || selected.tabType === 'local-terminal'))) && (
        <div className="pane-identity" data-focused={isActive} data-connected={selected.connectionStatus === 'connected'}>
          <strong className="truncate" title={selected.name}>{selected.name}</strong>
          <bdi className="truncate" dir="ltr" title={currentDirectory}>
            {selected.username ? selected.username + '@' : ''}{selected.host}
            {currentDirectory && `:${currentDirectory}`}
          </bdi>
          {isActive && <span className="pane-input">{t('workbench.input')}</span>}
          {ssh && <span className="pane-status">{t(`statusBar.${selected.connectionStatus}`)}</span>}
        </div>
      )}
      <div className="flex-1 relative overflow-hidden">
        {showWelcome ? (
          <WelcomeScreen
            onNewConnection={() => onNewTab?.()}
            onNewLocalTerminal={() => onNewLocalTerminal?.(groupId)}
            onOpenSettings={openAppSettings}
          />
        ) : group.tabs.length === 0 ? (
          <div className="empty-split">
            <div>
              {onNewTab && <button type="button" onClick={() => onNewTab()}>
                <Plus aria-hidden />{t('welcome.newConnection')}
              </button>}
              {onNewLocalTerminal && <button type="button" onClick={() => onNewLocalTerminal(groupId)}>
                <Terminal aria-hidden />{t('localShell.open')}
              </button>}
              <button type="button" onClick={() => dispatch({ type: 'REMOVE_GROUP', groupId })}>
                <X aria-hidden />{t('nightShift.closePane')}
              </button>
            </div>
          </div>
        ) : (
          group.tabs.map((tab) => (
            <TerminalTabPortalHost
              key={tab.id}
              tabId={tab.id}
              isActive={tab.id === group.activeTabId}
            />
          ))
        )}
      </div>
      {isActive && !isLastGroup && (
        <div
          aria-hidden="true"
          data-testid={`terminal-group-active-marker-${groupId}`}
          className="pointer-events-none absolute inset-0 z-20 border border-primary/60"
        />
      )}
    </section>
  );
}
