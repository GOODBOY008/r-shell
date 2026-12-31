import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { PtyTerminal } from '../components/pty-terminal';
import { closeLocalShell } from '../lib/local-shell-runtime';

// Issue #449: macOS pauses requestAnimationFrame while the window is in the
// background. Local PTY output is flushed and credited only from that frame,
// so the backend credit window fills and the child process stalls until the
// window is focused again.

const mocks = vi.hoisted(() => {
  const terminals: Array<any> = [];
  const webSockets: Array<any> = [];

  class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    buffer = { active: { length: 0, getLine: vi.fn() } };
    parser = { registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })) };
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

  return { terminals, webSockets, Terminal, MockFitAddon, MockWebSocket };
});

vi.mock('@xterm/xterm', () => ({ Terminal: mocks.Terminal }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: mocks.MockFitAddon }));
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
    return { findNext: vi.fn(), findPrevious: vi.fn() };
  }),
}));
vi.mock('@xterm/addon-clipboard', () => ({
  ClipboardAddon: vi.fn(function ClipboardAddon() {
    return { dispose: vi.fn() };
  }),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) => {
    if (command === 'get_websocket_endpoint') return { port: 9001, token: 'test-token' };
    if (command === 'local_shell_start') return { runId: 'native-pty', shellName: 'zsh' };
  }),
}));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn().mockResolvedValue(''),
  writeText: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../lib/terminal-config', () => ({
  defaultTerminalTheme: { background: '#000000' },
  terminalThemes: { 'vs-code-dark': { background: '#000000' } },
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
  getThemeAwareTerminalTheme: vi.fn(() => ({ background: '#000000' })),
}));
vi.mock('../components/terminal/terminal-context-menu', () => ({
  TerminalContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../components/terminal/terminal-search-bar', () => ({
  TerminalSearchBar: () => null,
}));
vi.mock('../lib/restoration-manager', () => ({ signalReady: vi.fn() }));
vi.mock('../lib/terminal-callbacks-context', () => ({
  useTerminalCallbacks: () => ({ onWorkingDirectoryChange: vi.fn() }),
}));
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

function sentJsonMessages(webSocket: { send: { mock: { calls: unknown[][] } } }) {
  return webSocket.send.mock.calls
    .map(([data]) => data)
    .filter((data): data is string => typeof data === 'string')
    .map((data) => JSON.parse(data) as { type?: string });
}

function resumeCount(webSocket: { send: { mock: { calls: unknown[][] } } }) {
  return sentJsonMessages(webSocket).filter((message) => message.type === 'Resume').length;
}

function sendLocalOutput(socket: { onmessage: ((event: MessageEvent) => void) | null }, text: string) {
  const id = new TextEncoder().encode('native-pty');
  const payload = new TextEncoder().encode(text);
  socket.onmessage?.({
    data: new Uint8Array([1, 0, id.length, ...id, ...payload]).buffer,
  } as MessageEvent);
}

describe('PtyTerminal background output flow', () => {
  const pendingFrames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.terminals.length = 0;
    mocks.webSockets.length = 0;
    pendingFrames.clear();
    nextFrame = 0;

    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 800 });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value: 600 });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });

    vi.stubGlobal('WebSocket', mocks.MockWebSocket);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn();
        disconnect = vi.fn();
      },
    );
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = ++nextFrame;
      pendingFrames.set(id, callback);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      pendingFrames.delete(id);
    });
  });

  afterEach(async () => {
    cleanup();
    await closeLocalShell('background-tab');
    vi.unstubAllGlobals();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    expect(pendingFrames.size).toBe(0);
  });

  async function mountLocalShell() {
    render(<PtyTerminal connectionId="background-tab" connectionName="" localShell />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
    });
    const socket = mocks.webSockets[0];
    expect(socket?.onmessage).toBeTypeOf('function');
    act(() => {
      socket.onopen();
      socket.onmessage({
        data: JSON.stringify({ type: 'PtyStarted', connection_id: 'native-pty', generation: 1 }),
      } as MessageEvent);
    });
    return socket;
  }

  function runAnimationFrame() {
    act(() => {
      for (const [id, callback] of [...pendingFrames]) {
        if (pendingFrames.delete(id)) callback(performance.now());
      }
    });
  }

  it('keeps draining two-credit windows after the first animation frame timeout', async () => {
    const socket = await mountLocalShell();
    const completions: Array<() => void> = [];
    let output = '';
    mocks.terminals[0].write.mockImplementation((text: string, done: () => void) => {
      output += text;
      completions.push(done);
    });

    // The PTY can only send two frames before xterm must return the credits.
    for (let batch = 0; batch < 3; batch++) {
      const credits = 2 * (batch + 1);
      expect(resumeCount(socket)).toBe(credits);
      const first = `batch-${batch}-a\n`;
      const second = `batch-${batch}-b\n`;
      await act(async () => {
        sendLocalOutput(socket, first);
        sendLocalOutput(socket, second);
        await vi.advanceTimersByTimeAsync(batch === 0 ? 1000 : 50);
      });

      expect(output).toBe(first + second);
      expect(resumeCount(socket)).toBe(credits);
      act(() => {
        for (const done of completions.splice(0)) done();
      });
      expect(resumeCount(socket)).toBe(credits + 2);
      output = '';
    }
  });

  it('returns to batching visible output when animation frames resume', async () => {
    const socket = await mountLocalShell();
    expect(resumeCount(socket)).toBe(2);

    act(() => sendLocalOutput(socket, 'paused\n'));
    expect(resumeCount(socket)).toBe(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(resumeCount(socket)).toBe(3);

    // The first real frame can beat the fast fallback timer. That timer
    // must not flush the next batch before its own animation frame.
    act(() => sendLocalOutput(socket, 'resuming\n'));
    runAnimationFrame();
    expect(mocks.terminals[0].write).toHaveBeenCalledWith('resuming\n', expect.any(Function));
    expect(resumeCount(socket)).toBe(4);
    await act(async () => {
      sendLocalOutput(socket, 'step-1\n');
      sendLocalOutput(socket, 'step-2\n');
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(resumeCount(socket)).toBe(4);

    runAnimationFrame();
    expect(mocks.terminals[0].write).toHaveBeenCalledWith('step-1\nstep-2\n', expect.any(Function));
    expect(resumeCount(socket)).toBe(6);
  });

  it('flushes queued local shell output as soon as the page becomes hidden', async () => {
    const socket = await mountLocalShell();

    act(() => {
      sendLocalOutput(socket, 'hidden-output\n');
    });
    expect(mocks.terminals[0].write).not.toHaveBeenCalledWith('hidden-output\n', expect.any(Function));

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mocks.terminals[0].write).toHaveBeenCalledWith('hidden-output\n', expect.any(Function));
    expect(resumeCount(socket)).toBe(3);
  });
});
