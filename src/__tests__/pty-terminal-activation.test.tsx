import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { PtyTerminal } from '../components/pty-terminal';
import { MenuBar } from '../components/menu-bar';
import { dispatchTerminalCommand } from '../lib/terminal-commands';
import { APP_SETTINGS_STORAGE_KEY } from '../lib/keyboard-shortcuts';

const mocks = vi.hoisted(() => {
  const terminals: Array<any> = [];
  const fitAddons: Array<any> = [];
  const searchAddons: Array<any> = [];
  const webSockets: Array<any> = [];
  const terminalCallbacks = {
    onWorkingDirectoryChange: vi.fn(),
  };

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
    oscHandlers = new Map<number, (data: string) => boolean | Promise<boolean>>();
    parser = {
      registerOscHandler: vi.fn((identifier: number, handler: (data: string) => boolean | Promise<boolean>) => {
        this.oscHandlers.set(identifier, handler);
        return { dispose: vi.fn() };
      }),
    };

    loadAddon = vi.fn();
    open = vi.fn();
    focus = vi.fn();
    refresh = vi.fn();
    writeln = vi.fn();
    write = vi.fn((_data: string, callback?: () => void) => callback?.());
    paste = vi.fn();
    onSelectionChange = vi.fn(() => ({ dispose: vi.fn() }));
    onWriteParsed = vi.fn(() => ({ dispose: vi.fn() }));
    attachCustomKeyEventHandler = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    onResize = vi.fn(() => ({ dispose: vi.fn() }));
    hasSelection = vi.fn(() => false);
    getSelection = vi.fn(() => '');
    selectAll = vi.fn();
    clear = vi.fn();
    reset = vi.fn();
    dispose = vi.fn();
  }

  class MockFitAddon {
    fit = vi.fn();
    dispose = vi.fn();

    constructor() {
      fitAddons.push(this);
    }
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

    constructor(public url: string) {
      webSockets.push(this);
    }
  }

  const Terminal = vi.fn(function Terminal() {
    const terminal = new MockTerminal();
    terminals.push(terminal);
    return terminal;
  });

  return { terminals, fitAddons, searchAddons, webSockets, terminalCallbacks, Terminal, MockFitAddon, MockWebSocket };
});

vi.mock('@xterm/xterm', () => ({
  Terminal: mocks.Terminal,
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: mocks.MockFitAddon,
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
    const addon = {
      findNext: vi.fn(),
      findPrevious: vi.fn(),
    };
    mocks.searchAddons.push(addon);
    return addon;
  }),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) => (command === 'get_websocket_endpoint' ? { port: 9001, token: 'test-token' } : undefined)),
  // MenuBar's About dialog checks the runtime; this test doesn't exercise it
  isTauri: () => false,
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
  TerminalSearchBar: ({
    visible,
    onSearchStateChange,
  }: {
    visible: boolean;
    onSearchStateChange?: (state: { query: string; caseSensitive: boolean; regex: boolean }) => void;
  }) => {
    React.useEffect(() => {
      if (visible) {
        onSearchStateChange?.({ query: 'needle', caseSensitive: true, regex: false });
      }
    }, [onSearchStateChange, visible]);
    return visible ? <div data-testid="terminal-search-bar" /> : null;
  },
}));

vi.mock('../lib/restoration-manager', () => ({
  signalReady: vi.fn(),
}));

vi.mock('../lib/terminal-callbacks-context', () => ({
  useTerminalCallbacks: () => mocks.terminalCallbacks,
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}));

function renderTerminal(
  isActive: boolean,
  props: Partial<React.ComponentProps<typeof PtyTerminal>> = {},
) {
  return render(
    <PtyTerminal
      connectionId="connection-1"
      connectionName="SSH Server"
      host="127.0.0.1"
      username="root"
      isActive={isActive}
      {...props}
    />,
  );
}

async function flushTimers() {
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
}

function getCustomKeyHandler() {
  const handler = mocks.terminals[0].attachCustomKeyEventHandler.mock.calls[0]?.[0];
  expect(handler).toBeDefined();
  return handler as (event: KeyboardEvent) => boolean;
}

async function flushPromises() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mountTerminalWithPty() {
  renderTerminal(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60);
  });

  const webSocket = mocks.webSockets[0];
  expect(webSocket?.onmessage).toBeTypeOf('function');
  webSocket.onmessage({
    data: JSON.stringify({
      type: 'PtyStarted',
      connection_id: 'connection-1',
      generation: 1,
    }),
  } as MessageEvent);
  return webSocket;
}

function sendOutputFrame(webSocket: any, payload: Uint8Array, id = 'connection-1') {
  const connectionId = new TextEncoder().encode(id);
  const frame = new Uint8Array(3 + connectionId.length + payload.length);
  frame[0] = 0x01;
  frame[1] = connectionId.length >> 8;
  frame[2] = connectionId.length & 0xff;
  frame.set(connectionId, 3);
  frame.set(payload, 3 + connectionId.length);
  webSocket.onmessage({ data: frame.buffer } as MessageEvent);
}

function sentMessagesOfType(webSocket: any, type: string) {
  return webSocket.send.mock.calls
    .map(([data]: [string]) => JSON.parse(data))
    .filter((message: { type: string }) => message.type === type);
}

describe('PtyTerminal activation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.terminals.length = 0;
    mocks.fitAddons.length = 0;
    mocks.searchAddons.length = 0;
    mocks.webSockets.length = 0;
    mocks.terminalCallbacks.onWorkingDirectoryChange.mockClear();
    localStorage.removeItem(APP_SETTINGS_STORAGE_KEY);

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
      vi.fn((callback: FrameRequestCallback) => {
        return window.setTimeout(() => callback(performance.now()), 0);
      }),
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => window.clearTimeout(id)));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    // Clipboard tests override navigator.platform per OS; leaving the
    // override in place makes MenuBar's isMac-dependent menus order-dependent.
    Reflect.deleteProperty(navigator, 'platform');
  });

  it('does not focus the terminal when it mounts inactive', () => {
    renderTerminal(false);

    expect(mocks.terminals[0].focus).not.toHaveBeenCalled();
  });

  it('reports OSC 7 working-directory changes for its own connection', () => {
    renderTerminal(true);

    expect(mocks.terminals[0].oscHandlers.get(7)?.('file://server/srv/app')).toBe(true);
    expect(mocks.terminalCallbacks.onWorkingDirectoryChange)
      .toHaveBeenCalledWith('connection-1', '/srv/app');
  });

  it('uses the latest OSC 7 callback without restarting the PTY', async () => {
    const view = renderTerminal(true);
    const original = mocks.terminalCallbacks.onWorkingDirectoryChange;
    const updated = vi.fn();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(60); });
      mocks.terminalCallbacks.onWorkingDirectoryChange = updated;
      view.rerender(<PtyTerminal connectionId="connection-1" connectionName="SSH Server" host="127.0.0.1" username="root" />);
      mocks.terminals[0].oscHandlers.get(7)?.('file://server/srv/app');
      expect(updated).toHaveBeenCalledWith('connection-1', '/srv/app');
      expect(original).not.toHaveBeenCalled();
      expect(mocks.terminals).toHaveLength(1);
      expect(mocks.webSockets[0].close).not.toHaveBeenCalled();
    } finally {
      mocks.terminalCallbacks.onWorkingDirectoryChange = original;
    }
  });

  it('fits, refreshes, and focuses the terminal when it becomes active', async () => {
    const { rerender } = renderTerminal(false);
    const terminal = mocks.terminals[0];
    const fitAddon = mocks.fitAddons[0];
    terminal.focus.mockClear();
    terminal.refresh.mockClear();
    fitAddon.fit.mockClear();

    rerender(
      <PtyTerminal
        connectionId="connection-1"
        connectionName="SSH Server"
        host="127.0.0.1"
        username="root"
        isActive={true}
      />,
    );
    await flushTimers();

    expect(fitAddon.fit).toHaveBeenCalled();
    expect(terminal.refresh).toHaveBeenCalledWith(0, terminal.rows - 1);
    expect(terminal.focus).toHaveBeenCalled();
  });

  it('does not recreate the terminal or WebSocket when only active state changes', async () => {
    const { rerender } = renderTerminal(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
    });
    expect(mocks.webSockets).toHaveLength(1);

    const terminal = mocks.terminals[0];
    terminal.refresh.mockClear();
    const terminalCount = mocks.terminals.length;
    const webSocketCount = mocks.webSockets.length;

    rerender(
      <PtyTerminal
        connectionId="connection-1"
        connectionName="SSH Server"
        host="127.0.0.1"
        username="root"
        isActive={true}
      />,
    );
    await flushTimers();

    expect(mocks.terminals).toHaveLength(terminalCount);
    expect(mocks.webSockets).toHaveLength(webSocketCount);
    expect(terminal.refresh).toHaveBeenCalledWith(0, terminal.rows - 1);
  });

  it('routes Edit menu commands only to the addressed active terminal', () => {
    // The in-app Edit menu only renders on non-macOS; state the platform
    // explicitly instead of inheriting it from whichever test ran before.
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'Win32',
    });
    render(
      <>
        <div data-testid="terminal-one">
          <PtyTerminal connectionId="connection-1" connectionName="Server 1" isActive={false} />
        </div>
        <div data-testid="terminal-two">
          <PtyTerminal connectionId="connection-2" connectionName="Server 2" isActive />
        </div>
        <MenuBar
          hasActiveConnection
          hasActiveTerminal
          onSelectAll={() => dispatchTerminalCommand('connection-2', 'select-all')}
          onFind={() => dispatchTerminalCommand('connection-2', 'find')}
          onFindNext={() => dispatchTerminalCommand('connection-2', 'find-next')}
        />
      </>,
    );

    fireEvent.pointerDown(screen.getByRole('button', { name: 'Edit' }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole('menuitem', { name: /^Select All/ }));

    expect(mocks.terminals[0].selectAll).not.toHaveBeenCalled();
    expect(mocks.terminals[1].selectAll).toHaveBeenCalledOnce();

    fireEvent.pointerDown(screen.getByRole('button', { name: 'Edit' }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole('menuitem', { name: /^Find\.\.\./ }));

    expect(within(screen.getByTestId('terminal-one')).queryByTestId('terminal-search-bar')).toBeNull();
    expect(within(screen.getByTestId('terminal-two')).getByTestId('terminal-search-bar')).toBeTruthy();

    fireEvent.pointerDown(screen.getByRole('button', { name: 'Edit' }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole('menuitem', { name: /^Find Next/ }));

    expect(mocks.searchAddons[0].findNext).not.toHaveBeenCalled();
    expect(mocks.searchAddons[1].findNext).toHaveBeenCalledWith('needle', {
      caseSensitive: true,
      regex: false,
    });
  });

  it('sends terminal input as a binary frame with a length-prefixed id', async () => {
    const webSocket = await mountTerminalWithPty();
    const terminal = mocks.terminals[0];
    const onData = terminal.onData.mock.calls[0][0] as (data: string) => void;

    onData('ls\r');

    const sent = webSocket.send.mock.calls[webSocket.send.mock.calls.length - 1][0];
    expect(sent).toBeInstanceOf(Uint8Array);
    const view = sent as Uint8Array;
    expect(view[0]).toBe(0x00);
    const idLen = (view[1] << 8) | view[2];
    const decoder = new TextDecoder();
    expect(decoder.decode(view.subarray(3, 3 + idLen))).toBe('connection-1');
    expect(decoder.decode(view.subarray(3 + idLen))).toBe('ls\r');
  });

  it('returns exactly one credit after xterm processes one output frame', async () => {
    const webSocket = await mountTerminalWithPty();
    const terminal = mocks.terminals[0];
    let writeComplete: (() => void) | undefined;
    terminal.write.mockImplementation((_data: string, callback?: () => void) => {
      writeComplete = callback;
    });

    expect(sentMessagesOfType(webSocket, 'Resume')).toHaveLength(2);

    sendOutputFrame(webSocket, new TextEncoder().encode('output'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(sentMessagesOfType(webSocket, 'Resume')).toHaveLength(2);
    writeComplete?.();
    expect(sentMessagesOfType(webSocket, 'Resume')).toHaveLength(3);
  });

  it('returns one credit per output frame batched into the same xterm write', async () => {
    const webSocket = await mountTerminalWithPty();

    sendOutputFrame(webSocket, new TextEncoder().encode('one'));
    sendOutputFrame(webSocket, new TextEncoder().encode('two'));
    sendOutputFrame(webSocket, new TextEncoder().encode('three'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(sentMessagesOfType(webSocket, 'Resume')).toHaveLength(5);
  });

  it('returns credits for UTF-8 output split across frames', async () => {
    const webSocket = await mountTerminalWithPty();
    const terminal = mocks.terminals[0];
    terminal.write.mockClear();
    const encoded = new TextEncoder().encode('中');

    sendOutputFrame(webSocket, encoded.subarray(0, 1));
    sendOutputFrame(webSocket, encoded.subarray(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(terminal.write).toHaveBeenCalledWith('中', expect.any(Function));
    expect(sentMessagesOfType(webSocket, 'Resume')).toHaveLength(4);
  });

  it('shares one UTF-8 stream across binary and legacy JSON frames', async () => {
    const ws = await mountTerminalWithPty();
    const term = mocks.terminals[0];
    term.write.mockClear();
    sendOutputFrame(ws, new Uint8Array([65, 0xe4]));
    ws.onmessage({ data: JSON.stringify({ type: 'Output', data: [0xb8, 0xad, 0xf0, 0x9f] }) });
    sendOutputFrame(ws, new Uint8Array([0x99, 0x82, 66]));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(term.write).toHaveBeenCalledExactlyOnceWith('A中🙂B', expect.any(Function));
    expect(sentMessagesOfType(ws, 'Resume')).toHaveLength(5);
  });

  it('matches a multibyte id by its full wire length without decoding each frame id', async () => {
    const id = '终'.repeat(90) + '🙂';
    const onOutput = vi.fn();
    renderTerminal(true, { connectionId: id, onOutput });
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    const ws = mocks.webSockets[0];
    const term = mocks.terminals[0];
    term.write.mockClear();
    const decode = vi.spyOn(TextDecoder.prototype, 'decode');
    try {
      sendOutputFrame(ws, new Uint8Array([65]), '终'.repeat(90) + '😉');
      sendOutputFrame(ws, new Uint8Array([66]), id);
      expect(decode).toHaveBeenCalledOnce();
    } finally {
      decode.mockRestore();
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(onOutput).toHaveBeenCalledExactlyOnceWith(id);
    expect(term.write).toHaveBeenCalledExactlyOnceWith('B', expect.any(Function));
    expect(sentMessagesOfType(ws, 'Resume')).toEqual([{ type: 'Resume', connection_id: id }]);
  });

  it('submits remote bytes before error and disconnect messages even without a paint', async () => {
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ autoReconnect: false }));
    const ws = await mountTerminalWithPty();
    const term = mocks.terminals[0];
    term.write.mockClear();
    sendOutputFrame(ws, new TextEncoder().encode('first'));
    ws.onmessage({ data: JSON.stringify({ type: 'Error', message: 'synthetic error' }) });
    sendOutputFrame(ws, new TextEncoder().encode('last'));
    ws.onclose();
    expect(term.write.mock.calls.map(([text]: [string]) => text)).toEqual([
      'first', expect.stringContaining('synthetic error'), 'last', expect.stringContaining('Press R'),
    ]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(term.write).toHaveBeenCalledTimes(4);
    expect(mocks.webSockets).toHaveLength(1);
  });

  it('detaches a dropped socket and ignores late callbacks during backoff and after reconnect', async () => {
    const ws = await mountTerminalWithPty();
    const term = mocks.terminals[0];
    let parsed: (() => void) | undefined;
    term.write.mockImplementationOnce((_: string, done: () => void) => { parsed = done; });
    sendOutputFrame(ws, new Uint8Array([65]));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(parsed).toBeTypeOf('function');
    const { onclose, onmessage, onopen, onerror } = ws;
    onclose();
    expect(ws).toMatchObject({ onclose: null, onmessage: null, onopen: null, onerror: null });
    const writes = term.write.mock.calls.length;
    onopen();
    onclose();
    onerror(new Event('error'));
    onmessage({ data: JSON.stringify({ type: 'Output', data: [90] }) });
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(mocks.webSockets).toHaveLength(2);
    parsed?.();
    expect(term.write).toHaveBeenCalledTimes(writes);
    expect(sentMessagesOfType(ws, 'Resume')).toHaveLength(2);
    expect(mocks.webSockets[1].send).not.toHaveBeenCalled();
  });

  it('cancels the pending size poll on unmount', async () => {
    const view = renderTerminal(true);
    mocks.terminals[0].cols = 1;
    await act(async () => { await vi.advanceTimersByTimeAsync(75); });
    expect(mocks.webSockets).toHaveLength(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    await flushPromises();
    expect(mocks.webSockets).toHaveLength(0);
  });

  it.each([true, false])('cancels reconnect timers on unmount (established=%s)', async (established) => {
    const view = renderTerminal(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    const ws = mocks.webSockets[0];
    ws.onopen();
    if (established) ws.onmessage({ data: JSON.stringify({ type: 'Success', message: 'PTY connection started' }) });
    ws.onclose();
    // Only the reconnect remains. The old handshake watchdog must be gone.
    expect(vi.getTimerCount()).toBe(1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('relies on bounded scrollback without resetting after 2 MiB of output', async () => {
    const webSocket = await mountTerminalWithPty();
    const terminal = mocks.terminals[0];
    terminal.clear.mockClear();
    terminal.reset.mockClear();
    terminal.write.mockClear();
    const payload = new Uint8Array(16 * 1024).fill(0x61);

    for (let batch = 0; batch < 65; batch++) {
      sendOutputFrame(webSocket, payload);
      sendOutputFrame(webSocket, payload);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }

    expect(terminal.write).toHaveBeenCalled();
    expect(terminal.reset).not.toHaveBeenCalled();
    expect(terminal.clear).not.toHaveBeenCalled();
    expect(sentMessagesOfType(webSocket, 'Resume')).toHaveLength(132);
  });

  it('stops after a disconnect when automatic reconnect is disabled', async () => {
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ autoReconnect: false }));
    renderTerminal(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
    });

    const terminal = mocks.terminals[0];
    const socket = mocks.webSockets[0];
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({ type: 'Success', message: 'PTY connection started' }),
      } as MessageEvent);
      socket.onclose?.();
      await vi.advanceTimersByTimeAsync(2100);
    });

    expect(mocks.webSockets).toHaveLength(1);
    expect(terminal.write).toHaveBeenCalledWith(expect.stringContaining('Press R'));
  });

  it('pastes the clipboard on Windows Ctrl+V instead of letting xterm send ^V (#194)', async () => {
    const { readText } = await import('@tauri-apps/plugin-clipboard-manager');
    const readTextMock = vi.mocked(readText);
    readTextMock.mockClear();
    readTextMock.mockResolvedValue('pasted-by-ctrl-v');
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'Win32',
    });
    renderTerminal(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
    });

    const preventDefault = vi.fn();
    const handled = getCustomKeyHandler()({
      type: 'keydown',
      key: 'v',
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault,
    } as unknown as KeyboardEvent);
    await flushPromises();

    // On Windows/Linux xterm evaluates Ctrl+V into control byte 0x16 and the
    // native paste event never fires — the handler must intercept it and
    // route through the clipboard → term.paste() path instead.
    expect(handled).toBe(false);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(readTextMock).toHaveBeenCalledTimes(1);
    expect(mocks.terminals[0].paste).toHaveBeenCalledWith('pasted-by-ctrl-v');
  });

  it('lets xterm handle Command+V paste without duplicate custom send on macOS', async () => {
    const { readText } = await import('@tauri-apps/plugin-clipboard-manager');
    const readTextMock = vi.mocked(readText);
    readTextMock.mockClear();
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'MacIntel',
    });
    renderTerminal(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
    });

    const preventDefault = vi.fn();
    const handled = getCustomKeyHandler()({
      type: 'keydown',
      key: 'v',
      ctrlKey: false,
      metaKey: true,
      preventDefault,
    } as unknown as KeyboardEvent);
    await flushPromises();

    expect(handled).toBe(true);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(readTextMock).not.toHaveBeenCalled();
  });

  it('reports non-empty PTY bytes in both wire formats, including incomplete UTF-8', async () => {
    const onOutput = vi.fn();
    renderTerminal(false, { onOutput });
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    const ws = mocks.webSockets[0];
    ws.send.mockClear();
    // A partial character is still real received output, even before decoding emits text.
    sendOutputFrame(ws, new Uint8Array([0xe4]));
    expect(onOutput).toHaveBeenLastCalledWith('connection-1');
    expect(sentMessagesOfType(ws, 'Resume')).toHaveLength(1);
    sendOutputFrame(ws, new Uint8Array([0xb8, 0xad]));
    ws.onmessage({ data: JSON.stringify({ type: 'Output', connection_id: 'connection-1', data: [65] }) });
    expect(onOutput).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(mocks.terminals[0].write).toHaveBeenCalledWith('中A', expect.any(Function));
    expect(sentMessagesOfType(ws, 'Resume')).toHaveLength(3);
  });

  it('does not report empty, malformed, foreign-session or locally generated output', async () => {
    const onOutput = vi.fn();
    renderTerminal(false, { onOutput });
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    const ws = mocks.webSockets[0];
    ws.onopen();
    sendOutputFrame(ws, new Uint8Array());
    ws.onmessage({ data: new Uint8Array([1, 0, 20]).buffer });
    ws.onmessage({ data: new Uint8Array([0, 0, 0, 65]).buffer });
    const foreignId = new TextEncoder().encode('connection-2');
    const foreign = new Uint8Array(4 + foreignId.length);
    foreign.set([1, 0, foreignId.length]);
    foreign.set(foreignId, 3);
    foreign[foreign.length - 1] = 65;
    ws.onmessage({ data: foreign.buffer });
    for (const msg of [
      { type: 'Output', connection_id: 'connection-1', data: [] },
      { type: 'Output', connection_id: 'connection-2', data: [65] },
      { type: 'Output', connection_id: 'connection-1', data: 'not bytes' },
      { type: 'Success', message: 'PTY connection started' },
      { type: 'PtyStarted', connection_id: 'connection-1', generation: 1, reattached: true },
      { type: 'Error', message: 'synthetic status message' },
    ]) ws.onmessage({ data: JSON.stringify(msg) });
    expect(onOutput).not.toHaveBeenCalled();
  });

  it('uses the latest output callback without recreating xterm, WebSocket or StartPty', async () => {
    const first = vi.fn();
    const latest = vi.fn();
    const view = renderTerminal(false, { onOutput: first });
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    const ws = mocks.webSockets[0];
    ws.onopen();
    sendOutputFrame(ws, new Uint8Array([65]));
    expect(first).toHaveBeenCalledOnce();
    const startCount = sentMessagesOfType(ws, 'StartPty').length;
    expect(startCount).toBe(1);
    view.rerender(<PtyTerminal connectionId="connection-1" connectionName="SSH Server"
      host="127.0.0.1" username="root" isActive={false} onOutput={latest} />);
    sendOutputFrame(ws, new Uint8Array([66]));
    expect(first).toHaveBeenCalledOnce();
    expect(latest).toHaveBeenCalledWith('connection-1');
    view.rerender(<PtyTerminal connectionId="connection-1" connectionName="SSH Server"
      host="127.0.0.1" username="root" isActive />);
    sendOutputFrame(ws, new Uint8Array([67]));
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    expect(latest).toHaveBeenCalledOnce();
    expect(mocks.terminals).toHaveLength(1);
    expect(mocks.webSockets).toHaveLength(1);
    expect(mocks.terminals[0].dispose).not.toHaveBeenCalled();
    expect(ws.close).not.toHaveBeenCalled();
    expect(sentMessagesOfType(ws, 'StartPty')).toHaveLength(startCount);
    expect(sentMessagesOfType(ws, 'Close')).toHaveLength(0);
  });

  it('ignores an obsolete WebSocket handler after terminal remount', async () => {
    const oldOutput = vi.fn();
    const newOutput = vi.fn();
    const oldView = renderTerminal(false, { onOutput: oldOutput });
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    const oldHandler = mocks.webSockets[0].onmessage;
    oldView.unmount();
    renderTerminal(false, { onOutput: newOutput, connectionId: 'connection-2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    oldHandler({ data: JSON.stringify({ type: 'Output', connection_id: 'connection-1', data: [65] }) });
    expect(oldOutput).not.toHaveBeenCalled();
    expect(newOutput).not.toHaveBeenCalled();
    mocks.webSockets[1].onmessage({ data: JSON.stringify({ type: 'Output', connection_id: 'connection-2', data: [66] }) });
    expect(newOutput).toHaveBeenCalledWith('connection-2');
  });

  it('revokes the output callback at the unmount commit, before passive PTY cleanup', async () => {
    const onOutput = vi.fn();
    let lateOutput: (() => void) | undefined;
    function Harness({ mounted }: { mounted: boolean }) {
      React.useLayoutEffect(() => {
        if (!mounted) {
          // This is the gap after child layout cleanup but before its passive cleanup.
          expect(mocks.terminals[0].dispose).not.toHaveBeenCalled();
          lateOutput?.();
        }
      }, [mounted]);
      return mounted ? <PtyTerminal connectionId="connection-1" connectionName="SSH Server"
        host="127.0.0.1" username="root" isActive={false} onOutput={onOutput} /> : null;
    }
    const view = render(<Harness mounted />);
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    const oldHandler = mocks.webSockets[0].onmessage;
    lateOutput = () => oldHandler({
      data: JSON.stringify({ type: 'Output', connection_id: 'connection-1', data: [65] }),
    });
    view.rerender(<Harness mounted={false} />);
    expect(onOutput).not.toHaveBeenCalled();
    expect(mocks.terminals[0].dispose).toHaveBeenCalledOnce();
  });

  // Gates the bridge endpoint IPC so connectWebSocket() parks at its last
  // await; the effect can then be cleaned up before the continuation resumes.
  async function withGatedEndpoint(run: (releaseEndpoint: () => void) => Promise<void>) {
    const originalInvoke = vi.mocked(invoke).getMockImplementation();
    let releaseEndpoint: () => void = () => {};
    const endpointGate = new Promise<void>((resolve) => { releaseEndpoint = resolve; });
    vi.mocked(invoke).mockImplementation(async (command: string) =>
      command === 'get_websocket_endpoint'
        ? await endpointGate.then(() => ({ port: 9001, token: 'test-token' }))
        : undefined,
    );
    try {
      await run(releaseEndpoint);
    } finally {
      vi.mocked(invoke).mockImplementation(originalInvoke!);
    }
  }

  it('does not create a socket after unmount while the bridge endpoint request is in flight', async () => {
    await withGatedEndpoint(async (releaseEndpoint) => {
      const onConnectionStatusChange = vi.fn();
      const view = renderTerminal(false, { onConnectionStatusChange });
      await act(async () => { await vi.advanceTimersByTimeAsync(60); });
      expect(mocks.webSockets).toHaveLength(0);
      const statusCallsAtUnmount = onConnectionStatusChange.mock.calls.length;
      view.unmount();
      releaseEndpoint();
      await act(async () => { await vi.advanceTimersByTimeAsync(60); });
      // The parked continuation resumed into a cleaned-up effect: no orphan
      // socket, no phantom StartPty, and no status emitted after unmount.
      expect(mocks.webSockets).toHaveLength(0);
      expect(onConnectionStatusChange.mock.calls).toHaveLength(statusCallsAtUnmount);
    });
  });

  it('drops a pre-cleanup connection attempt instead of creating a stale socket on effect re-run', async () => {
    await withGatedEndpoint(async (releaseEndpoint) => {
      const view = renderTerminal(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(60); });
      // Changing a connection prop re-runs the terminal effect while the
      // first attempt is still parked at the endpoint await.
      view.rerender(<PtyTerminal connectionId="connection-1" connectionName="SSH Server"
        host="127.0.0.1" username="root2" isActive={false} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(60); });
      expect(mocks.webSockets).toHaveLength(0);
      releaseEndpoint();
      await act(async () => { await vi.advanceTimersByTimeAsync(60); });
      // Only the replacement attempt may create a socket — the stale one must
      // not overwrite wsRef, or this very frame would be dropped by the
      // onmessage identity check.
      expect(mocks.webSockets).toHaveLength(1);
      sendOutputFrame(mocks.webSockets[0], new Uint8Array([65]));
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(mocks.terminals[1].write).toHaveBeenCalledWith('A', expect.any(Function));
    });
  });
});
