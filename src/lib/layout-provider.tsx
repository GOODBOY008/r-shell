import React, { useState, useEffect, useCallback } from 'react';
import { LayoutConfig, LayoutManager } from './layout-config';
import { LayoutContext } from './layout-context';

export function LayoutProvider({ children }: { children: React.ReactNode }) {
  const [layout, setLayout] = useState<LayoutConfig>(() => LayoutManager.loadLayout());

  // Save layout whenever it changes
  useEffect(() => {
    LayoutManager.saveLayout(layout);
  }, [layout]);

  const toggleLeftSidebar = useCallback(() => {
    setLayout(prev => ({
      ...prev,
      leftSidebarVisible: !prev.leftSidebarVisible,
    }));
  }, []);

  const toggleRightSidebar = useCallback(() => {
    setLayout(prev => ({
      ...prev,
      rightSidebarVisible: !prev.rightSidebarVisible,
    }));
  }, []);

  const toggleBottomPanel = useCallback(() => {
    setLayout(prev => ({
      ...prev,
      bottomPanelVisible: !prev.bottomPanelVisible,
    }));
  }, []);

  const toggleZenMode = useCallback(() => {
    setLayout(prev => LayoutManager.toggleZen(prev));
  }, []);

  const setLeftSidebarSize = useCallback((size: number) => {
    setLayout(prev => ({ ...prev, leftSidebarSize: size }));
  }, []);

  const setRightSidebarSize = useCallback((size: number) => {
    setLayout(prev => ({ ...prev, rightSidebarSize: size }));
  }, []);

  const setBottomPanelSize = useCallback((size: number) => {
    setLayout(prev => ({ ...prev, bottomPanelSize: size }));
  }, []);

  const applyPreset = useCallback((presetName: string) => {
    const newLayout = LayoutManager.applyPreset(presetName, layout);
    setLayout(newLayout);
    return newLayout;
  }, [layout]);

  const resetLayout = useCallback(() => {
    const newLayout = LayoutManager.resetLayout();
    setLayout(newLayout);
  }, []);

  return (
    <LayoutContext.Provider
      value={{
        layout,
        toggleLeftSidebar,
        toggleRightSidebar,
        toggleBottomPanel,
        toggleZenMode,
        setLeftSidebarSize,
        setRightSidebarSize,
        setBottomPanelSize,
        applyPreset,
        resetLayout,
      }}
    >
      {children}
    </LayoutContext.Provider>
  );
}
