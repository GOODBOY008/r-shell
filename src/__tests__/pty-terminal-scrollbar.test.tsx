import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { PtyTerminal } from '../components/pty-terminal';

const mocks = vi.hoisted(() => {
  const terminals: Array<any> = [];
  let capturedWriteParsedCallback: (() => void) | null = null;

  class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    buffer = {
      active: {
        length: 0,
        getLine: vi.fn(),
      },
    };
    parser = {
      registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })),
    };

    loadAddon = vi.fn();
    open = vi.fn();
    focus = vi.fn();
    refresh = vi.fn();
    writeln = vi.fn();
    write = vi.fn((_data: string, callback?: () => void) => callback?.());
    onSelectionChange = vi.fn(() => ({ dispose: vi.fn() }));
    attachCustomKeyEventHandler = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    onResize = vi.fn(() => ({ dispose: vi.fn() }));
    onWriteParsed = vi.fn((callback: () => void) => {
      capturedWriteParsedCallback = callback;
      return { dispose: vi.fn() };
    });
    hasSelection = vi.fn(() => false);
    getSelection = vi.fn(() => '');
    selectAll = vi.fn();
    clear = vi.fn();
    reset = vi.fn();
    dispose = vi.fn();
  }

  class MockWebSocket {
    static OPEN = 1;
    readyState = MockWebSocket.OPEN;
    send = vi.fn();
    close = vi.fn(() => {
      this.readyState = 3;
    });
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(public url: string) {}
  }

  const Terminal = vi.fn(function Terminal() {
    const terminal = new MockTerminal();
    terminals.push(terminal);
    return terminal;
  });

  return { terminals, Terminal, MockWebSocket, getWriteParsedCallback: () => capturedWriteParsedCallback };
});

vi.mock('@xterm/xterm', () => ({
  Terminal: mocks.Terminal,
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(function FitAddon() {
    return { fit: vi.fn(), dispose: vi.fn() };
  }),
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: vi.fn(function WebLinksAddon() {
    return { dispose: vi.fn() };
  }),
}));

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: vi.fn(function WebglAddon() {
    return { dispose: vi.fn(), onContextLoss: vi.fn() };
  }),
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: vi.fn(function SearchAddon() {
    return {
      findNext: vi.fn(),
      findPrevious: vi.fn(),
    };
  }),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) => (command === 'get_websocket_endpoint' ? { port: 9001, token: 'test-token' } : undefined)),
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn().mockResolvedValue(''),
  writeText: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../lib/terminal-config', () => ({
  defaultTerminalTheme: {
    background: '#000000',
  },
  terminalThemes: {
    'vs-code-dark': {
      background: '#000000',
    },
  },
  loadAppearanceSettings: vi.fn(() => ({
    allowTransparency: false,
    backgroundImage: '',
    opacity: 100,
    theme: 'vs-code-dark',
  })),
  getThemeAwareTerminalOptions: vi.fn(() => ({
    cursorBlink: true,
    cursorStyle: 'block',
    fontFamily: 'monospace',
    fontSize: 14,
    scrollback: 10000,
    theme: {},
  })),
  getThemeAwareTerminalTheme: vi.fn(() => ({
    background: '#000000',
  })),
}));

vi.mock('../components/terminal/terminal-context-menu', () => ({
  TerminalContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../components/terminal/terminal-search-bar', () => ({
  TerminalSearchBar: () => null,
}));

vi.mock('../lib/restoration-manager', () => ({
  signalReady: vi.fn(),
}));

vi.mock('../lib/terminal-callbacks-context', () => ({
  useTerminalCallbacks: () => ({}),
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}));

function renderTerminal() {
  return render(
    <PtyTerminal
      connectionId="connection-1"
      connectionName="SSH Server"
      host="127.0.0.1"
      username="root"
      isActive
    />,
  );
}

describe('PtyTerminal scrollbar visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.terminals.length = 0;

    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      value: 600,
    });

    vi.stubGlobal('WebSocket', mocks.MockWebSocket);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn();
        disconnect = vi.fn();
      },
    );
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn((callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 0)),
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => window.clearTimeout(id)));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('hides the xterm viewport scrollbar when content fits in the viewport', () => {
    const { container } = renderTerminal();
    const styles = Array.from(container.querySelectorAll('style'))
      .map((style) => style.textContent ?? '')
      .join('\n');

    // No class-based hiding — CSS-only approach
    expect(container.querySelector('.terminal-no-scrollbar')).toBeNull();
    // No heavy-handed hiding techniques
    expect(styles).not.toContain('display: none');
    // Content doesn't overflow — viewport should have scrollbar hidden
    expect(styles).toContain('overflow-y: hidden');
    expect(styles).toContain('scrollbar-width: none');
    // No webkit scrollbar thumb/track rules injected when not scrollable
    expect(styles).not.toContain('::-webkit-scrollbar-thumb');
  });

  it('shows the xterm viewport scrollbar when content overflows the viewport', () => {
    const { container } = renderTerminal();
    const terminal = mocks.terminals[0];
    const writeParsedCallback = mocks.getWriteParsedCallback();

    // Simulate more lines than the 24-row viewport
    terminal.buffer.active.length = 30;

    act(() => {
      writeParsedCallback?.();
    });

    const styles = Array.from(container.querySelectorAll('style'))
      .map((s) => s.textContent ?? '')
      .join('\n');

    expect(styles).toContain('overflow-y: auto');
    expect(styles).toContain('scrollbar-gutter: stable');
    expect(styles).toContain('::-webkit-scrollbar');
    expect(styles).toContain('scrollbar-width: thin');

    // A resize back to the last PTY dimensions still affects local overflow.
    terminal.buffer.active.length = terminal.rows;
    act(() => {
      terminal.onResize.mock.calls[0][0]({ cols: terminal.cols, rows: terminal.rows });
    });
    expect(container.querySelector('style')?.textContent).toContain('scrollbar-width: none');

    // Switching to and from the alternate screen can happen without an LF.
    terminal.buffer.active.length = 30;
    act(() => writeParsedCallback?.());
    expect(container.querySelector('style')?.textContent).toContain('scrollbar-width: thin');
    terminal.buffer.active.length = terminal.rows;
    act(() => writeParsedCallback?.());
    expect(container.querySelector('style')?.textContent).toContain('scrollbar-width: none');
  });
});
