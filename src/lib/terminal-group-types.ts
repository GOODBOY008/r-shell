import type { DesktopScalingMode } from './desktop-utils';

/** 分屏方向 */
export type SplitDirection = 'up' | 'down' | 'left' | 'right';

/** 网格布局节点 */
export type GridNode =
  | { type: 'leaf'; groupId: string }
  | { type: 'branch'; direction: 'horizontal' | 'vertical'; children: GridNode[]; sizes: number[] };

// Workspace panes use positions for selection so a snapshot never depends on
// live terminal or group IDs.
export type WorkspaceLayout<T> =
  | { type: 'leaf'; tabs: T[]; active: number; focused: boolean }
  | { type: 'branch'; direction: 'horizontal' | 'vertical'; children: WorkspaceLayout<T>[]; sizes: number[] };

/** 终端标签页 */
export interface TerminalTab {
  id: string;
  name: string;
  /** 'terminal' includes SSH, Telnet, raw TCP and serial devices. */
  tabType?: 'terminal' | 'local-terminal' | 'file-browser' | 'desktop' | 'editor' | 'dashboard';
  /** Saved dashboard identity; dashboard tabs do not own terminal sessions. */
  dashboardId?: string;
  protocol?: string;
  /** Captured at login so editing a saved profile cannot change a live session. */
  terminalOnly?: boolean;
  /** Captured on a successful transfer login, never read back from an edited profile. */
  fileEndpoint?: { port: number; ftps: boolean };
  sshPort?: number;
  /** Display mode used by this desktop session, including unsaved connections. */
  rdpResolution?: string;
  rdpScalingMode?: DesktopScalingMode;
  host?: string;
  username?: string;
  originalConnectionId?: string;
  /** Never persist a pending workspace's endpoint. A declined automatic
   * login must still require review after an application restart. */
  workspacePending?: 'restore' | 'review';
  connectionStatus: 'connected' | 'connecting' | 'disconnected' | 'pending';
  reconnectCount: number;
  /** Transient UI state; absent means read. Never persisted with the layout. */
  hasUnreadOutput?: boolean;
  /** For editor tabs: the remote file path being edited */
  editorFilePath?: string;
  /** For editor tabs: the SSH connectionId used to read/write the file */
  editorConnectionId?: string;
  /** Connection display name, retained if its terminal tab closes. */
  editorConnectionName?: string;
}

export function isInteractiveTerminalTab(tab: Pick<TerminalTab, 'tabType'>): boolean {
  return tab.tabType === undefined || tab.tabType === 'terminal' || tab.tabType === 'local-terminal';
}

/** 终端组 */
export interface TerminalGroup {
  id: string;
  tabs: TerminalTab[];
  activeTabId: string | null;
}

/** 完整布局状态 */
export interface TerminalGroupState {
  groups: Record<string, TerminalGroup>;
  activeGroupId: string;
  gridLayout: GridNode;
  nextGroupId: number;
  tabToGroupMap: Record<string, string>;
}

/** Reducer Action 类型 */
export type TerminalGroupAction =
  | { type: 'SPLIT_GROUP'; groupId: string; direction: SplitDirection; newTab?: TerminalTab }
  | { type: 'REMOVE_GROUP'; groupId: string }
  | { type: 'ACTIVATE_GROUP'; groupId: string }
  | { type: 'ADD_TAB'; groupId: string; tab: TerminalTab }
  | { type: 'OPEN_EDITOR_TAB'; tab: TerminalTab; groupId?: string; activate?: boolean }
  | { type: 'REMOVE_TAB'; groupId: string; tabId: string }
  | { type: 'ACTIVATE_TAB'; groupId: string; tabId: string }
  | { type: 'MOVE_TAB'; sourceGroupId: string; targetGroupId: string; tabId: string; targetIndex?: number }
  | { type: 'REORDER_TAB'; groupId: string; fromIndex: number; toIndex: number }
  | { type: 'CLOSE_OTHER_TABS'; groupId: string; tabId: string }
  | { type: 'CLOSE_TABS_TO_RIGHT'; groupId: string; tabId: string }
  | { type: 'CLOSE_TABS_TO_LEFT'; groupId: string; tabId: string }
  | { type: 'CLOSE_ALL_TABS'; groupId: string }
  | { type: 'MOVE_TAB_TO_NEW_GROUP'; groupId: string; tabId: string; direction: SplitDirection }
  | { type: 'MARK_TAB_UNREAD_OUTPUT'; tabId: string; reconnectCount: number }
  | { type: 'ACKNOWLEDGE_TAB_OUTPUT'; tabId: string }
  | { type: 'UPDATE_TAB_STATUS'; tabId: string; status: TerminalTab['connectionStatus']; fileEndpoint?: TerminalTab['fileEndpoint']; terminalOnly?: boolean; rdpResolution?: string; rdpScalingMode?: DesktopScalingMode }
  | { type: 'UPDATE_TAB_NAME'; tabId: string; name: string }
  | { type: 'UPDATE_TAB_CONNECTION'; tabId: string; connection: Pick<TerminalTab, 'name' | 'host' | 'sshPort' | 'username' | 'protocol' | 'tabType' | 'terminalOnly' | 'workspacePending'> }
  | { type: 'RECONNECT_TAB'; tabId: string; terminalOnly?: boolean }
  | { type: 'UPDATE_GRID_SIZES'; path: number[]; sizes: number[] }
  | { type: 'OPEN_WORKSPACE'; layout: WorkspaceLayout<TerminalTab> }
  | { type: 'RESET_LAYOUT' }
  | { type: 'RESTORE_LAYOUT'; state: TerminalGroupState };
