/**
 * Layout Configuration and Management
 * Provides VS Code-like layout functionality
 */

interface PanelVisibility {
  leftSidebarVisible: boolean;
  rightSidebarVisible: boolean;
  bottomPanelVisible: boolean;
}

export interface LayoutConfig extends PanelVisibility {
  leftSidebarSize: number;
  rightSidebarSize: number;
  bottomPanelSize: number;
  zenMode: boolean;
  beforeZen?: PanelVisibility;
}

export interface LayoutPreset {
  name: string;
  description: string;
  config: LayoutConfig;
}

export const FILE_PANEL = { min: 20, initial: 34, max: 50 } as const;

const DEFAULT_LAYOUT: LayoutConfig = {
  leftSidebarVisible: true,
  leftSidebarSize: 15,
  rightSidebarVisible: true,
  rightSidebarSize: 20,
  bottomPanelVisible: true,
  bottomPanelSize: FILE_PANEL.initial,
  zenMode: false,
};

const LAYOUT_STORAGE_KEY = 'r-shell-layout-config';

export class LayoutManager {
  /**
   * Load layout configuration from localStorage
   */
  static loadLayout(): LayoutConfig {
    try {
      const stored = localStorage.getItem(LAYOUT_STORAGE_KEY);
      if (stored) {
        const config: unknown = JSON.parse(stored);
        if (!config || typeof config !== 'object') return DEFAULT_LAYOUT;
        const layout = { ...DEFAULT_LAYOUT };
        for (const [key, value] of Object.entries(config)) {
          if (key === 'leftSidebarSize' || key === 'rightSidebarSize' || key === 'bottomPanelSize') {
            if (typeof value === 'number' && Number.isFinite(value)) {
              layout[key] = key === 'bottomPanelSize'
                ? Math.min(FILE_PANEL.max, Math.max(FILE_PANEL.min, value))
                : value;
            }
          } else if (key === 'leftSidebarVisible' || key === 'rightSidebarVisible' || key === 'bottomPanelVisible' || key === 'zenMode') {
            if (typeof value === 'boolean') layout[key] = value;
          }
        }
        if (layout.zenMode && 'beforeZen' in config) {
          const saved = config.beforeZen;
          if (saved && typeof saved === 'object'
              && 'leftSidebarVisible' in saved && typeof saved.leftSidebarVisible === 'boolean'
              && 'rightSidebarVisible' in saved && typeof saved.rightSidebarVisible === 'boolean'
              && 'bottomPanelVisible' in saved && typeof saved.bottomPanelVisible === 'boolean') {
            layout.beforeZen = {
              leftSidebarVisible: saved.leftSidebarVisible,
              rightSidebarVisible: saved.rightSidebarVisible,
              bottomPanelVisible: saved.bottomPanelVisible,
            };
          }
        }
        return layout;
      }
    } catch (error) {
      console.error('Failed to load layout config:', error);
    }
    return DEFAULT_LAYOUT;
  }

  /**
   * Save layout configuration to localStorage
   */
  static saveLayout(config: LayoutConfig): void {
    try {
      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(config));
    } catch (error) {
      console.error('Failed to save layout config:', error);
    }
  }

  /**
   * Reset layout to default
   */
  static resetLayout(): LayoutConfig {
    localStorage.removeItem(LAYOUT_STORAGE_KEY);
    return DEFAULT_LAYOUT;
  }

  /**
   * Get predefined layout presets
   */
  static getPresets(): LayoutPreset[] {
    return [
      {
        name: 'Default',
        description: 'Standard three-panel layout',
        config: DEFAULT_LAYOUT,
      },
      {
        name: 'Minimal',
        description: 'Terminal only, all panels hidden',
        config: {
          leftSidebarVisible: false,
          leftSidebarSize: 15,
          rightSidebarVisible: false,
          rightSidebarSize: 20,
          bottomPanelVisible: false,
          bottomPanelSize: 30,
          zenMode: false,
        },
      },
      {
        name: 'Focus Mode',
        description: 'Terminal with connection manager only',
        config: {
          leftSidebarVisible: true,
          leftSidebarSize: 15,
          rightSidebarVisible: false,
          rightSidebarSize: 20,
          bottomPanelVisible: false,
          bottomPanelSize: 30,
          zenMode: false,
        },
      },
      {
        name: 'Full Stack',
        description: 'All panels visible for maximum visibility',
        config: {
          leftSidebarVisible: true,
          leftSidebarSize: 15,
          rightSidebarVisible: true,
          rightSidebarSize: 20,
          bottomPanelVisible: true,
          bottomPanelSize: 35,
          zenMode: false,
        },
      },
      {
        name: 'Zen Mode',
        description: 'Distraction-free terminal experience',
        config: {
          leftSidebarVisible: false,
          leftSidebarSize: 15,
          rightSidebarVisible: false,
          rightSidebarSize: 20,
          bottomPanelVisible: false,
          bottomPanelSize: 30,
          zenMode: true,
        },
      },
    ];
  }

  static toggleZen(layout: LayoutConfig): LayoutConfig {
    if (layout.zenMode) {
      const { beforeZen, ...rest } = layout;
      // Older sessions only recorded sizes when entering Zen.
      return {
        ...rest,
        zenMode: false,
        ...(beforeZen ?? {
          leftSidebarVisible: layout.leftSidebarSize > 0,
          rightSidebarVisible: layout.rightSidebarSize > 0,
          bottomPanelVisible: layout.bottomPanelSize > 0,
        }),
      };
    }
    const { leftSidebarVisible, rightSidebarVisible, bottomPanelVisible } = layout;
    return {
      ...layout,
      beforeZen: { leftSidebarVisible, rightSidebarVisible, bottomPanelVisible },
      zenMode: true,
      leftSidebarVisible: false,
      rightSidebarVisible: false,
      bottomPanelVisible: false,
    };
  }

  /**
   * Apply a preset layout
   */
  static applyPreset(presetName: string, current?: LayoutConfig): LayoutConfig {
    if (presetName === 'Zen Mode') {
      const layout = current ?? this.loadLayout();
      const next = layout.zenMode ? layout : this.toggleZen(layout);
      this.saveLayout(next);
      return next;
    }
    const preset = this.getPresets().find(p => p.name === presetName);
    if (preset) {
      this.saveLayout(preset.config);
      return preset.config;
    }
    return DEFAULT_LAYOUT;
  }
}
