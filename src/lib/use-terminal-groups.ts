import { createContext, useContext, type Dispatch } from 'react';
import type { TerminalGroupState, TerminalGroupAction, TerminalGroup, TerminalTab } from './terminal-group-types';

interface TerminalGroupContextType {
  state: TerminalGroupState;
  dispatch: Dispatch<TerminalGroupAction>;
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

export const TerminalGroupContext = createContext<TerminalGroupContextType | null>(null);

export function useTerminalGroups(): TerminalGroupContextType {
  const context = useContext(TerminalGroupContext);
  if (!context) {
    throw new Error('useTerminalGroups must be used within a TerminalGroupProvider');
  }
  return context;
}
