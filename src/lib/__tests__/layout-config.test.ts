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

  it('remembers hidden panels and custom sizes across Zen mode and restart', () => {
    const layout = {
      ...LayoutManager.resetLayout(), leftSidebarSize: 22, rightSidebarSize: 27, bottomPanelSize: 41,
      bottomPanelVisible: false, leftSidebarVisible: false,
    };
    const zen = LayoutManager.toggleZen(layout);
    expect(zen).toMatchObject({
      zenMode: true, leftSidebarVisible: false, rightSidebarVisible: false, bottomPanelVisible: false,
    });
    LayoutManager.saveLayout(zen);
    expect(LayoutManager.toggleZen(LayoutManager.loadLayout())).toEqual(layout);
    expect(LayoutManager.toggleZen(layout)).toEqual(zen);
  });

  it('uses the existing layout for the Zen preset even when applied twice', () => {
    const current = { ...LayoutManager.resetLayout(), rightSidebarVisible: false, bottomPanelSize: 46 };
    const zen = LayoutManager.applyPreset('Zen Mode', current);
    expect(LayoutManager.applyPreset('Zen Mode')).toEqual(zen);
    expect(LayoutManager.toggleZen(LayoutManager.loadLayout())).toEqual(current);
    const reset = LayoutManager.applyPreset('Default', zen);
    expect(reset.zenMode).toBe(false);
    expect(reset.beforeZen).toBeUndefined();
  });

  it('uses the old size fallback for legacy Zen layouts and invalid visibility snapshots', () => {
    const legacy = LayoutManager.getPresets().find(preset => preset.name === 'Zen Mode')!.config;
    for (const beforeZen of [undefined, { leftSidebarVisible: 'false' }, null]) {
      localStorage.setItem('r-shell-layout-config', JSON.stringify({ ...legacy, rightSidebarSize: 0, beforeZen }));
      expect(LayoutManager.toggleZen(LayoutManager.loadLayout())).toMatchObject({
        zenMode: false, leftSidebarVisible: true, rightSidebarVisible: false, bottomPanelVisible: true,
      });
    }
  });

  it('round-trips every saved preset', () => {
    for (const { config } of LayoutManager.getPresets()) {
      LayoutManager.saveLayout(config);
      expect(LayoutManager.loadLayout()).toEqual(config);
    }
  });
});
