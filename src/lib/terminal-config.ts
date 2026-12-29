// Terminal configuration and utilities
import { ITerminalOptions, ITheme } from '@xterm/xterm';
import { normalizeFontFamily, TERMINAL_FONT_FAMILIES } from './font-families';
import { enumSetting, numberSetting, withSettingDefaults } from './settings-validation';

export interface TerminalConfig {
  rendererType: 'webgl' | 'canvas' | 'dom';
  enableFlowControl: boolean;
  enableUnicode: boolean;
  enableSixel: boolean;
  flowControl: {
    limit: number;
    highWater: number;
    lowWater: number;
  };
}

export interface TerminalAppearanceSettings {
  fontSize: number;
  fontFamily: string;
  lineHeight: number;
  letterSpacing: number;
  cursorStyle: 'block' | 'underline' | 'bar';
  cursorBlink: boolean;
  theme: string;
  scrollback: number;
  allowTransparency: boolean;
  opacity: number;
  // Background image settings
  backgroundImage: string; // Base64 data URL or empty string
  backgroundImageOpacity: number; // 0-100
  backgroundImageBlur: number; // 0-20 pixels
  backgroundImagePosition: 'cover' | 'contain' | 'center' | 'tile';
}

export const DEFAULT_TERMINAL_SCROLLBACK = 10000;
export const MIN_TERMINAL_SCROLLBACK = 1000;
export const MAX_TERMINAL_SCROLLBACK = 50000;

export function normalizeScrollbackLines(value: unknown): number {
  // Only an explicit zero disables history. Keep migrating the old 500-line
  // default (#34) and never coerce malformed settings such as null to zero.
  if (value === 0 || value === '0') return 0;
  const numericValue = typeof value === 'string' ? Number(value) : value;

  if (typeof numericValue !== 'number' || !Number.isFinite(numericValue) || numericValue < MIN_TERMINAL_SCROLLBACK) {
    return DEFAULT_TERMINAL_SCROLLBACK;
  }

  return Math.min(Math.round(numericValue), MAX_TERMINAL_SCROLLBACK);
}

export function normalizeAppearanceSettings(
  value: unknown,
): TerminalAppearanceSettings {
  const settings = withSettingDefaults(value, defaultAppearanceSettings);
  return {
    ...settings,
    fontFamily: normalizeFontFamily(settings.fontFamily, TERMINAL_FONT_FAMILIES),
    fontSize: numberSetting(settings.fontSize, defaultAppearanceSettings.fontSize, 8, 32, true),
    lineHeight: numberSetting(settings.lineHeight, defaultAppearanceSettings.lineHeight, 1, 2),
    letterSpacing: numberSetting(settings.letterSpacing, defaultAppearanceSettings.letterSpacing, -2, 5),
    cursorStyle: enumSetting(settings.cursorStyle, ['block', 'underline', 'bar'], defaultAppearanceSettings.cursorStyle),
    theme: enumSetting(settings.theme, Object.keys(terminalThemes), defaultAppearanceSettings.theme),
    scrollback: normalizeScrollbackLines(settings.scrollback),
    opacity: numberSetting(settings.opacity, defaultAppearanceSettings.opacity, 10, 100),
    backgroundImageOpacity: numberSetting(settings.backgroundImageOpacity, defaultAppearanceSettings.backgroundImageOpacity, 5, 100),
    backgroundImageBlur: numberSetting(settings.backgroundImageBlur, defaultAppearanceSettings.backgroundImageBlur, 0, 20),
    backgroundImagePosition: enumSetting(settings.backgroundImagePosition, ['cover', 'contain', 'center', 'tile'], defaultAppearanceSettings.backgroundImagePosition),
  };
}

export const defaultTerminalTheme: ITheme = {
  foreground: '#d4d4d4',
  background: '#1e1e1e',
  cursor: '#aeafad',
  selectionBackground: 'rgba(255, 255, 255, 0.3)',
  selectionInactiveBackground: 'rgba(255, 255, 255, 0.15)',
  black: '#000000',
  red: '#cd3131',
  green: '#0dbc79',
  yellow: '#e5e510',
  blue: '#2472c8',
  magenta: '#bc3fbc',
  cyan: '#11a8cd',
  white: '#e5e5e5',
  brightBlack: '#666666',
  brightRed: '#f14c4c',
  brightGreen: '#23d18b',
  brightYellow: '#f5f543',
  brightBlue: '#3b8eea',
  brightMagenta: '#d670d6',
  brightCyan: '#29b8db',
  brightWhite: '#e5e5e5',
};

export const defaultLightTerminalTheme: ITheme = {
  foreground: '#1e1e1e',
  background: '#ffffff',
  cursor: '#333333',
  selectionBackground: 'rgba(0, 90, 200, 0.3)',
  selectionInactiveBackground: 'rgba(0, 90, 200, 0.15)',
  black: '#000000',
  red: '#cd3131',
  green: '#00bc00',
  yellow: '#949800',
  blue: '#0451a5',
  magenta: '#bc05bc',
  cyan: '#0598bc',
  white: '#555555',
  brightBlack: '#666666',
  brightRed: '#cd3131',
  brightGreen: '#14ce14',
  brightYellow: '#b5ba00',
  brightBlue: '#0451a5',
  brightMagenta: '#bc05bc',
  brightCyan: '#0598bc',
  brightWhite: '#a5a5a5',
};

// Popular terminal theme presets
export const terminalThemes: Record<string, ITheme> = {
  'vs-code-dark': defaultTerminalTheme,
  'vs-code-light': defaultLightTerminalTheme,
  
  'monokai': {
    foreground: '#f8f8f2',
    background: '#272822',
    cursor: '#f8f8f0',
    black: '#272822',
    red: '#f92672',
    green: '#a6e22e',
    yellow: '#f4bf75',
    blue: '#66d9ef',
    magenta: '#ae81ff',
    cyan: '#a1efe4',
    white: '#f8f8f2',
    brightBlack: '#75715e',
    brightRed: '#f92672',
    brightGreen: '#a6e22e',
    brightYellow: '#f4bf75',
    brightBlue: '#66d9ef',
    brightMagenta: '#ae81ff',
    brightCyan: '#a1efe4',
    brightWhite: '#f9f8f5',
  },
  
  'solarized-dark': {
    foreground: '#839496',
    background: '#002b36',
    cursor: '#839496',
    black: '#073642',
    red: '#dc322f',
    green: '#859900',
    yellow: '#b58900',
    blue: '#268bd2',
    magenta: '#d33682',
    cyan: '#2aa198',
    white: '#eee8d5',
    brightBlack: '#002b36',
    brightRed: '#cb4b16',
    brightGreen: '#586e75',
    brightYellow: '#657b83',
    brightBlue: '#839496',
    brightMagenta: '#6c71c4',
    brightCyan: '#93a1a1',
    brightWhite: '#fdf6e3',
  },
  
  'solarized-light': {
    foreground: '#657b83',
    background: '#fdf6e3',
    cursor: '#657b83',
    selectionBackground: 'rgba(0, 90, 200, 0.3)',
    selectionInactiveBackground: 'rgba(0, 90, 200, 0.15)',
    black: '#073642',
    red: '#dc322f',
    green: '#859900',
    yellow: '#b58900',
    blue: '#268bd2',
    magenta: '#d33682',
    cyan: '#2aa198',
    white: '#eee8d5',
    brightBlack: '#002b36',
    brightRed: '#cb4b16',
    brightGreen: '#586e75',
    brightYellow: '#657b83',
    brightBlue: '#839496',
    brightMagenta: '#6c71c4',
    brightCyan: '#93a1a1',
    brightWhite: '#fdf6e3',
  },
  
  'dracula': {
    foreground: '#f8f8f2',
    background: '#282a36',
    cursor: '#f8f8f2',
    black: '#000000',
    red: '#ff5555',
    green: '#50fa7b',
    yellow: '#f1fa8c',
    blue: '#bd93f9',
    magenta: '#ff79c6',
    cyan: '#8be9fd',
    white: '#bfbfbf',
    brightBlack: '#4d4d4d',
    brightRed: '#ff6e67',
    brightGreen: '#5af78e',
    brightYellow: '#f4f99d',
    brightBlue: '#caa9fa',
    brightMagenta: '#ff92d0',
    brightCyan: '#9aedfe',
    brightWhite: '#e6e6e6',
  },
  
  'one-dark': {
    foreground: '#abb2bf',
    background: '#282c34',
    cursor: '#528bff',
    black: '#282c34',
    red: '#e06c75',
    green: '#98c379',
    yellow: '#e5c07b',
    blue: '#61afef',
    magenta: '#c678dd',
    cyan: '#56b6c2',
    white: '#abb2bf',
    brightBlack: '#5c6370',
    brightRed: '#e06c75',
    brightGreen: '#98c379',
    brightYellow: '#e5c07b',
    brightBlue: '#61afef',
    brightMagenta: '#c678dd',
    brightCyan: '#56b6c2',
    brightWhite: '#ffffff',
  },
  
  'nord': {
    foreground: '#d8dee9',
    background: '#2e3440',
    cursor: '#d8dee9',
    black: '#3b4252',
    red: '#bf616a',
    green: '#a3be8c',
    yellow: '#ebcb8b',
    blue: '#81a1c1',
    magenta: '#b48ead',
    cyan: '#88c0d0',
    white: '#e5e9f0',
    brightBlack: '#4c566a',
    brightRed: '#bf616a',
    brightGreen: '#a3be8c',
    brightYellow: '#ebcb8b',
    brightBlue: '#81a1c1',
    brightMagenta: '#b48ead',
    brightCyan: '#8fbcbb',
    brightWhite: '#eceff4',
  },
  
  'gruvbox-dark': {
    foreground: '#ebdbb2',
    background: '#282828',
    cursor: '#ebdbb2',
    black: '#282828',
    red: '#cc241d',
    green: '#98971a',
    yellow: '#d79921',
    blue: '#458588',
    magenta: '#b16286',
    cyan: '#689d6a',
    white: '#a89984',
    brightBlack: '#928374',
    brightRed: '#fb4934',
    brightGreen: '#b8bb26',
    brightYellow: '#fabd2f',
    brightBlue: '#83a598',
    brightMagenta: '#d3869b',
    brightCyan: '#8ec07c',
    brightWhite: '#ebdbb2',
  },
  
  'tokyo-night': {
    foreground: '#a9b1d6',
    background: '#1a1b26',
    cursor: '#c0caf5',
    black: '#32344a',
    red: '#f7768e',
    green: '#9ece6a',
    yellow: '#e0af68',
    blue: '#7aa2f7',
    magenta: '#ad8ee6',
    cyan: '#449dab',
    white: '#787c99',
    brightBlack: '#444b6a',
    brightRed: '#ff7a93',
    brightGreen: '#b9f27c',
    brightYellow: '#ff9e64',
    brightBlue: '#7da6ff',
    brightMagenta: '#bb9af7',
    brightCyan: '#0db9d7',
    brightWhite: '#acb0d0',
  },
  
  'matrix': {
    foreground: '#00ff00',
    background: '#000000',
    cursor: '#00ff00',
    black: '#000000',
    red: '#008800',
    green: '#00ff00',
    yellow: '#88ff00',
    blue: '#00ff88',
    magenta: '#00ff00',
    cyan: '#00ffff',
    white: '#00ff00',
    brightBlack: '#008800',
    brightRed: '#00aa00',
    brightGreen: '#00ff00',
    brightYellow: '#88ff00',
    brightBlue: '#00ff88',
    brightMagenta: '#00ff00',
    brightCyan: '#00ffff',
    brightWhite: '#88ff88',
  },
};

export const defaultAppearanceSettings: TerminalAppearanceSettings = {
  fontSize: 14,
  fontFamily: TERMINAL_FONT_FAMILIES[0].value,
  lineHeight: 1.2,
  letterSpacing: 0,
  cursorStyle: 'block',
  cursorBlink: true,
  theme: 'vs-code-dark',
  scrollback: DEFAULT_TERMINAL_SCROLLBACK,
  allowTransparency: false,
  opacity: 100,
  // Background image defaults
  backgroundImage: '',
  backgroundImageOpacity: 30,
  backgroundImageBlur: 0,
  backgroundImagePosition: 'cover',
};

export const defaultTerminalOptions: ITerminalOptions = {
  cursorBlink: true,
  cursorStyle: 'block',
  fontFamily: 'Menlo, Monaco, "Courier New", monospace',
  fontSize: 14,
  lineHeight: 1.2,
  letterSpacing: 0,
  theme: defaultTerminalTheme,
  allowProposedApi: true,
  // A PTY controls CR/LF itself (including applications using raw mode).
  convertEol: false,
  scrollback: DEFAULT_TERMINAL_SCROLLBACK,
  tabStopWidth: 8,
  allowTransparency: false,
  scrollSensitivity: 1,
  rightClickSelectsWord: false,
};

export function getTerminalOptions(appearance: TerminalAppearanceSettings): ITerminalOptions {
  const theme = terminalThemes[appearance.theme] || defaultTerminalTheme;
  
  // Enable transparency if either allowTransparency is on OR a background image is set
  const needsTransparency = appearance.allowTransparency || !!appearance.backgroundImage;
  
  return {
    ...defaultTerminalOptions,
    // The command-output view receives plain LF-delimited text.
    convertEol: true,
    fontSize: appearance.fontSize,
    fontFamily: appearance.fontFamily,
    lineHeight: appearance.lineHeight,
    letterSpacing: appearance.letterSpacing,
    cursorStyle: appearance.cursorStyle,
    cursorBlink: appearance.cursorBlink,
    scrollback: normalizeScrollbackLines(appearance.scrollback),
    allowTransparency: needsTransparency,
    theme: needsTransparency ? {
      ...theme,
      background: '#00000000', // Fully transparent background
    } : { ...theme },
  };
}

// The portal, workspace and settings dialog may read the same large wallpaper.
// Compare with storage on every read to pick up imports and other windows.
let cachedAppearance: { source: string; settings: TerminalAppearanceSettings } | undefined;

function cacheAppearance(source: string, settings: TerminalAppearanceSettings) {
  // Known fields are primitives. Preserve unknown imported fields without
  // sharing a nested object between callers that edit their own copy.
  cachedAppearance = Object.keys(settings).length === Object.keys(defaultAppearanceSettings).length
    ? { source, settings }
    : undefined;
}

export function loadAppearanceSettings(): TerminalAppearanceSettings {
  try {
    const saved = localStorage.getItem('terminalAppearance');
    if (saved && cachedAppearance?.source === saved) return { ...cachedAppearance.settings };
    if (saved) {
      const settings = normalizeAppearanceSettings(JSON.parse(saved));
      cacheAppearance(saved, settings);
      return { ...settings };
    }
  } catch (e) {
    console.error('Failed to load terminal appearance settings:', e);
  }
  cachedAppearance = undefined;
  return { ...defaultAppearanceSettings };
}

export function saveAppearanceSettings(settings: TerminalAppearanceSettings): boolean {
  try {
    const normalized = normalizeAppearanceSettings(settings);
    const saved = JSON.stringify(normalized);
    localStorage.setItem('terminalAppearance', saved);
    cacheAppearance(saved, normalized);
    return true;
  } catch (e) {
    console.error('Failed to save terminal appearance settings:', e);
    return false;
  }
}

export const defaultConfig: TerminalConfig = {
  rendererType: 'webgl',
  enableFlowControl: true,
  enableUnicode: true,
  enableSixel: false,
  flowControl: {
    limit: 200000,
    highWater: 10,
    lowWater: 4,
  },
};

export function parseAnsiCodes(text: string): string {
  // Basic ANSI code handling
  return text;
}

export function measureText(text: string, fontSize: number, fontFamily: string): number {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) return text.length * fontSize * 0.6;
  
  context.font = `${fontSize}px ${fontFamily}`;
  return context.measureText(text).width;
}

export function getOptimalFontSize(containerWidth: number, cols: number): number {
  const charWidth = containerWidth / cols;
  // Monospace fonts typically have width = fontSize * 0.6
  return Math.floor(charWidth / 0.6);
}

export function getThemeAwareTerminalTheme(settings: TerminalAppearanceSettings): ITheme {
  const isDark = document.documentElement.classList.contains('dark');
  let theme = terminalThemes[settings.theme] || defaultTerminalTheme;
  
  // Only auto-switch the default vs-code-dark theme in light mode.
  // If the user explicitly chose a specific theme (dracula, tokyo-night, etc.),
  // respect their choice regardless of app theme.
  if (!isDark && settings.theme === 'vs-code-dark') {
    theme = defaultLightTerminalTheme;
  } else if (!isDark) {
    // Check if there's a matching light variant (e.g. solarized-dark → solarized-light)
    const lightThemeName = settings.theme.replace('-dark', '-light');
    if (lightThemeName !== settings.theme && terminalThemes[lightThemeName]) {
      theme = terminalThemes[lightThemeName];
    }
  }
  
  // Ensure selectionBackground is always set so selection is visible.
  // Detect whether the resolved theme has a light background and pick
  // an appropriate selection colour when the theme doesn't define one.
  if (!theme.selectionBackground) {
    const isLightBg = isLightBackground(theme.background);
    theme = {
      ...theme,
      selectionBackground: isLightBg
        ? 'rgba(0, 90, 200, 0.3)'
        : 'rgba(255, 255, 255, 0.3)',
      selectionInactiveBackground: isLightBg
        ? 'rgba(0, 90, 200, 0.15)'
        : 'rgba(255, 255, 255, 0.15)',
    };
  }
  
  return theme;
}

/** Return true when a hex colour (e.g. "#ffffff") is perceptually light. */
function isLightBackground(bg: string | undefined): boolean {
  if (!bg || !bg.startsWith('#') || bg.length < 7) return false;
  const r = parseInt(bg.slice(1, 3), 16);
  const g = parseInt(bg.slice(3, 5), 16);
  const b = parseInt(bg.slice(5, 7), 16);
  // Relative luminance approximation
  return (r * 299 + g * 587 + b * 114) / 1000 > 128;
}

export function getThemeAwareTerminalOptions(appearance: TerminalAppearanceSettings): ITerminalOptions {
  const theme = getThemeAwareTerminalTheme(appearance);
  const needsTransparency = appearance.allowTransparency || !!appearance.backgroundImage;
  
  return {
    ...defaultTerminalOptions,
    fontSize: appearance.fontSize,
    fontFamily: appearance.fontFamily,
    lineHeight: appearance.lineHeight,
    letterSpacing: appearance.letterSpacing,
    cursorStyle: appearance.cursorStyle,
    cursorBlink: appearance.cursorBlink,
    scrollback: normalizeScrollbackLines(appearance.scrollback),
    allowTransparency: needsTransparency,
    theme: needsTransparency ? {
      ...theme,
      background: '#00000000',
    } : { ...theme },
  };
}
