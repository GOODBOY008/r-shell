import { afterEach, describe, expect, it } from 'vitest';
import { LayoutManager } from '../layout-config';

describe('stored layout settings', () => {
  afterEach(() => { LayoutManager.resetLayout(); });

  it('restores valid fields even when other settings are missing or malformed', () => {
    const defaults = LayoutManager.resetLayout();
    localStorage.setItem('r-shell-layout-config', JSON.stringify({
      leftSidebarVisible: false,
      leftSidebarSize: '15',
      rightSidebarSize: 0,
      bottomPanelVisible: 1,
      zenMode: true,
      unknownOption: 'unexpected',
    }));
    expect(LayoutManager.loadLayout()).toEqual({
      ...defaults, leftSidebarVisible: false, rightSidebarSize: 0, zenMode: true,
    });
  });

  it('round-trips every saved preset', () => {
    for (const { config } of LayoutManager.getPresets()) {
      LayoutManager.saveLayout(config);
      expect(LayoutManager.loadLayout()).toEqual(config);
    }
  });
});
