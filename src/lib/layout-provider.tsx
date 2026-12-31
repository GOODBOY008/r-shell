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
    setLayout(prev => {
      const newZenMode = !prev.zenMode;
      return {
        ...prev,
        zenMode: newZenMode,
        leftSidebarVisible: !newZenMode && prev.leftSidebarSize > 0,
        rightSidebarVisible: !newZenMode && prev.rightSidebarSize > 0,
        bottomPanelVisible: !newZenMode && prev.bottomPanelSize > 0,
      };
    });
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
    const newLayout = LayoutManager.applyPreset(presetName);
    setLayout(newLayout);
    return newLayout;
  }, []);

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
