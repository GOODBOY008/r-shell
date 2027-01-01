import { createContext, useContext } from 'react';
import type { LayoutConfig } from './layout-config';

interface LayoutContextType {
  layout: LayoutConfig;
  toggleLeftSidebar: () => void;
  toggleRightSidebar: () => void;
  toggleBottomPanel: () => void;
  toggleZenMode: () => void;
  setLeftSidebarSize: (size: number) => void;
  setRightSidebarSize: (size: number) => void;
  setBottomPanelSize: (size: number) => void;
  applyPreset: (presetName: string) => LayoutConfig;
  resetLayout: () => void;
}

export const LayoutContext = createContext<LayoutContextType | undefined>(undefined);

export function useLayout() {
  const context = useContext(LayoutContext);
  if (!context) {
    throw new Error('useLayout must be used within a LayoutProvider');
  }
  return context;
}
