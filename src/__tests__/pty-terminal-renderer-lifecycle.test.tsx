import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { PtyTerminal } from '../components/pty-terminal';
import { loadAppearanceSettings } from '../lib/terminal-config';

const mocks = vi.hoisted(() => {
  const terminals: Array<any> = [];
  const webSockets: Array<any> = [];
  const webglInstances: Array<any> = [];
  const terminalCallbacks = {
    onReconnectTab: vi.fn(),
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

  const Terminal = vi.fn(function Terminal(options: Record<string, unknown>) {
    const terminal = new MockTerminal();
    terminal.options = { ...options };
    terminals.push(terminal);
    return terminal;
  });

  const FitAddon = vi.fn(function FitAddon() {
    return new MockFitAddon();
  });

  const WebglAddon = vi.fn(function WebglAddon() {
    const instance = {
      dispose: vi.fn(),
      onContextLoss: vi.fn(),
    };
    webglInstances.push(instance);
    return instance;
  });

  const resizeObservers: Array<{
    callback: (entries: Array<{ contentRect: { width: number; height: number } }>) => void;
  }> = [];

  return { terminals, webSockets, webglInstances, resizeObservers, terminalCallbacks, Terminal, FitAddon, WebglAddon, MockWebSocket };
});

vi.mock('@xterm/xterm', () => ({
  Terminal: mocks.Terminal,
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: mocks.FitAddon,
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: vi.fn(function WebLinksAddon() {
    return { dispose: vi.fn() };
  }),
}));

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: mocks.WebglAddon,
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: vi.fn(function SearchAddon() {
    return {
      findNext: vi.fn(),
      findPrevious: vi.fn(),
      dispose: vi.fn(),
    };
  }),
}));

vi.mock('@xterm/addon-clipboard', () => ({
  ClipboardAddon: vi.fn(function ClipboardAddon() {
    return { dispose: vi.fn() };
  }),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) => (command === 'get_websocket_endpoint' ? { port: 9001, token: 'test-token' } : undefined)),
  // App's keyboard-shortcut hook branches on this; these tests run in
  // browser mode where there is no Tauri backend.
  isTauri: () => false,
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn().mockResolvedValue(''),
  writeText: vi.fn().mockResolvedValue(undefined),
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
  useTerminalCallbacks: () => mocks.terminalCallbacks,
}));

vi.mock('../lib/terminal-working-directory', () => ({
  registerTerminalWorkingDirectoryHandler: vi.fn(() => ({ dispose: vi.fn() })),
}));

/** Controls what offsetWidth/offsetHeight report for every element. */
let containerSize = 800;

function stubContainerSize() {
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get: () => containerSize,
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get: () => containerSize,
  });
}

async function flushFrames(frames: number) {
  for (let i = 0; i < frames; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16);
    });
  }
}

describe('PtyTerminal renderer lifecycle (issue #87)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.terminals.length = 0;
    mocks.webSockets.length = 0;
    mocks.webglInstances.length = 0;
    mocks.resizeObservers.length = 0;
    containerSize = 800;
    stubContainerSize();

    vi.stubGlobal('WebSocket', mocks.MockWebSocket);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: (entries: Array<{ contentRect: { width: number; height: number } }>) => void) {
          mocks.resizeObservers.push({ callback });
        }
        observe = vi.fn();
        disconnect = vi.fn();
      },
    );
    // rAF paced like real frames (~16ms) so the activation retry budget
    // spans multiple flushFrames calls instead of collapsing into one tick.
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn((callback: FrameRequestCallback) => {
        return window.setTimeout(() => callback(performance.now()), 16);
      }),
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => window.clearTimeout(id)));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('refreshes wallpaper settings in place without creating a WebGL context or reconnecting', async () => {
    const props = { connectionId: 'wallpaper', connectionName: 'Wallpaper' };
    const initial = { ...loadAppearanceSettings(), backgroundImage: 'data:image/png;base64,AAAA' };
    const view = render(<PtyTerminal {...props} appearance={initial} />);
    await flushFrames(2);
    const changed = { ...initial, backgroundImage: 'data:image/png;base64,BBBB', allowTransparency: true, opacity: 75 };
    view.rerender(<PtyTerminal {...props} appearance={changed} />);
    await flushFrames(2);
    expect(view.container.querySelector<HTMLElement>('.pty-terminal-container')?.style.opacity).toBe('0.75');
    expect(mocks.terminals).toHaveLength(1);
    expect(mocks.webSockets).toHaveLength(1);
    expect(mocks.WebglAddon).not.toHaveBeenCalled();
  });

  it('keeps the existing theme and geometry on unrelated settings saves', async () => {
    const props = { connectionId: 'settings', connectionName: 'Settings' };
    const appearance = loadAppearanceSettings();
    const view = render(<PtyTerminal {...props} appearance={appearance} />);
    await flushFrames(5);
    const term = mocks.terminals[0];
    const fit = term.loadAddon.mock.calls[0][0].fit;
    const original = term.options.theme;
    fit.mockClear();
    view.rerender(<PtyTerminal {...props} appearance={{ ...appearance, backgroundImageBlur: 4 }} />);
    expect(term.options.theme).toBe(original);
    expect(fit).not.toHaveBeenCalled();

    view.rerender(<PtyTerminal {...props} appearance={{ ...appearance, fontSize: 18 }} />);
    expect(term.options.fontSize).toBe(18);
    expect(term.options.theme).toBe(original);
    expect(fit).toHaveBeenCalledOnce();

    view.rerender(<PtyTerminal {...props} appearance={appearance} themeKey={1} />);
    expect(term.options.theme).not.toBe(original);
    expect(mocks.webglInstances).toHaveLength(1);
    expect(mocks.webSockets).toHaveLength(1);
  });

  it('switches between opaque, wallpaper and transparent modes on one live terminal', async () => {
    const props = { connectionId: 'live', connectionName: 'Live' };
    const opaque = loadAppearanceSettings();
    const view = render(<PtyTerminal {...props} appearance={opaque} />);
    await flushFrames(5);
    const term = mocks.terminals[0];
    const ws = mocks.webSockets[0];
    const first = mocks.webglInstances[0];
    const lateLoss = first.onContextLoss.mock.calls[0][0];
    const wallpaper = { ...opaque, backgroundImage: 'data:image/png;base64,AAAA' };

    view.rerender(<PtyTerminal {...props} appearance={wallpaper} />);
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(term.options.theme.background).toBe('#00000000');
    view.rerender(<PtyTerminal {...props} appearance={{ ...opaque, allowTransparency: true }} />);
    expect(mocks.webglInstances).toHaveLength(1);
    expect(term.options.theme.background).toBe('#00000000');

    view.rerender(<PtyTerminal {...props} appearance={opaque} />);
    await flushFrames(5);
    expect(mocks.webglInstances).toHaveLength(2);
    expect(term.options.theme.background).not.toBe('#00000000');
    term.refresh.mockClear();
    lateLoss();
    expect(term.refresh).not.toHaveBeenCalled();
    expect(mocks.webglInstances[1].dispose).not.toHaveBeenCalled();
    expect(mocks.terminals).toEqual([term]);
    expect(mocks.webSockets).toEqual([ws]);
    expect(ws.close).not.toHaveBeenCalled();
    expect(term.dispose).not.toHaveBeenCalled();
    expect(term.clear).not.toHaveBeenCalled();

    view.unmount();
    expect(term.reset).not.toHaveBeenCalled();
    expect(term.dispose).toHaveBeenCalledTimes(1);
    expect(term.onSelectionChange.mock.results[0].value.dispose).toHaveBeenCalledOnce();
    expect(term.onWriteParsed.mock.results[0].value.dispose).toHaveBeenCalledOnce();
  });

  it('defers loading WebGL when a background is removed in a hidden pane', async () => {
    const props = { connectionId: 'hidden-bg', connectionName: 'Hidden' };
    const opaque = loadAppearanceSettings();
    const wallpaper = { ...opaque, backgroundImage: 'data:image/png;base64,AAAA' };
    const view = render(<PtyTerminal {...props} appearance={wallpaper} />);
    await flushFrames(5);
    view.rerender(<PtyTerminal {...props} appearance={opaque} isActive={false} />);
    await flushFrames(2);
    expect(mocks.WebglAddon).not.toHaveBeenCalled();
    view.rerender(<PtyTerminal {...props} appearance={opaque} isActive />);
    await flushFrames(2);
    expect(mocks.webglInstances).toHaveLength(1);
    expect(mocks.terminals).toHaveLength(1);
    expect(mocks.webSockets).toHaveLength(1);
  });

  it('disposes a failed WebGL activation once and keeps rendering with DOM', async () => {
    const props = { connectionId: 'no-gpu', connectionName: 'No GPU' };
    const view = render(<PtyTerminal {...props} isActive={false} />);
    await flushFrames(5);
    const term = mocks.terminals[0];
    term.loadAddon.mockImplementationOnce(() => { throw new Error('No WebGL2'); });
    view.rerender(<PtyTerminal {...props} isActive />);
    await flushFrames(2);
    expect(mocks.webglInstances[0].dispose).toHaveBeenCalledOnce();
    view.rerender(<PtyTerminal {...props} isActive={false} />);
    term.refresh.mockClear();
    view.rerender(<PtyTerminal {...props} isActive />);
    await flushFrames(2);
    expect(mocks.webglInstances).toHaveLength(1);
    expect(term.refresh).toHaveBeenCalled();
    expect(mocks.terminals).toHaveLength(1);
  });

  it('does not create a WebGL context for a terminal that mounts inactive', async () => {
    render(
      <PtyTerminal
        connectionId="hidden-1"
        connectionName="Hidden"
        host="127.0.0.1"
        username="root"
        isActive={false}
      />,
    );
    await flushFrames(3);

    // Hidden panes must stay on the DOM renderer so many mounted tabs cannot
    // exhaust Chromium's WebGL context budget.
    expect(mocks.WebglAddon).not.toHaveBeenCalled();
  });

  it('loads WebGL when the terminal becomes active and releases it when hidden again', async () => {
    const view = render(
      <PtyTerminal
        connectionId="lazy-1"
        connectionName="Lazy"
        host="127.0.0.1"
        username="root"
        isActive={false}
      />,
    );
    await flushFrames(2);
    expect(mocks.webglInstances).toHaveLength(0);

    // Becoming visible: activation loads the renderer and repaints.
    view.rerender(
      <PtyTerminal
        connectionId="lazy-1"
        connectionName="Lazy"
        host="127.0.0.1"
        username="root"
        isActive
      />,
    );
    await flushFrames(3);

    expect(mocks.webglInstances).toHaveLength(1);
    expect(mocks.terminals[0].loadAddon).toHaveBeenCalledWith(mocks.webglInstances[0]);
    expect(mocks.terminals[0].refresh).toHaveBeenCalledWith(0, mocks.terminals[0].rows - 1);
    expect(mocks.terminals[0].focus).toHaveBeenCalled();

    // Hidden again: the GPU context is kept through the grace period …
    view.rerender(
      <PtyTerminal
        connectionId="lazy-1"
        connectionName="Lazy"
        host="127.0.0.1"
        username="root"
        isActive={false}
      />,
    );
    await flushFrames(1);
    expect(mocks.webglInstances[0].dispose).not.toHaveBeenCalled();

    // … and released once the pane has stayed hidden long enough (60 s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.webglInstances[0].dispose).toHaveBeenCalled();
  });

  it('keeps the live WebGL renderer across a quick hide/show (issue #134)', async () => {
    // Releasing on every hide cost ~1.2 s per tab switch: a dispose on the
    // outgoing pane and a full renderer rebuild + first paint on the
    // incoming one. A pane shown again before the grace period must reuse
    // its renderer — no dispose, no second WebglAddon.
    const view = render(
      <PtyTerminal
        connectionId="quick-1"
        connectionName="Quick"
        host="127.0.0.1"
        username="root"
        isActive
      />,
    );
    await flushFrames(2);
    expect(mocks.webglInstances).toHaveLength(1);

    view.rerender(
      <PtyTerminal
        connectionId="quick-1"
        connectionName="Quick"
        host="127.0.0.1"
        username="root"
        isActive={false}
      />,
    );
    await flushFrames(1);
    // Well inside the grace period.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    const terminal = mocks.terminals[0];
    terminal.refresh.mockClear();
    terminal.focus.mockClear();
    view.rerender(
      <PtyTerminal
        connectionId="quick-1"
        connectionName="Quick"
        host="127.0.0.1"
        username="root"
        isActive
      />,
    );
    await flushFrames(3);

    expect(mocks.webglInstances[0].dispose).not.toHaveBeenCalled();
    expect(mocks.webglInstances).toHaveLength(1);
    // Activation still repaints and focuses the pane.
    expect(terminal.refresh).toHaveBeenCalledWith(0, terminal.rows - 1);
    expect(terminal.focus).toHaveBeenCalled();

    // The cancelled release must not fire later either.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(mocks.webglInstances[0].dispose).not.toHaveBeenCalled();
  });

  it('loads WebGL at mount for a terminal that mounts active', async () => {
    render(
      <PtyTerminal
        connectionId="visible-1"
        connectionName="Visible"
        host="127.0.0.1"
        username="root"
        isActive
      />,
    );
    await flushFrames(2);
    expect(mocks.webglInstances).toHaveLength(1);
  });

  it('repaints through a fallback renderer after WebGL context loss', async () => {
    const view = render(
      <PtyTerminal
        connectionId="ctxloss-1"
        connectionName="CtxLoss"
        host="127.0.0.1"
        username="root"
        isActive={false}
      />,
    );
    view.rerender(
      <PtyTerminal
        connectionId="ctxloss-1"
        connectionName="CtxLoss"
        host="127.0.0.1"
        username="root"
        isActive
      />,
    );
    await flushFrames(3);
    expect(mocks.webglInstances).toHaveLength(1);

    const terminal = mocks.terminals[0];
    const fitAddonInstance = mocks.terminals[0].loadAddon.mock.calls[0][0];
    terminal.refresh.mockClear();

    // Fire the context-loss handler captured by onContextLoss.
    const onContextLoss = mocks.webglInstances[0].onContextLoss.mock.calls[0][0] as () => void;
    onContextLoss();

    expect(mocks.webglInstances[0].dispose).toHaveBeenCalled();
    expect(fitAddonInstance.fit).toHaveBeenCalled();
    expect(terminal.refresh).toHaveBeenCalledWith(0, terminal.rows - 1);
  });

  it('keeps retrying activation until the container becomes visible (0×0 → sized)', async () => {
    containerSize = 0;
    render(
      <PtyTerminal
        connectionId="slowwake-1"
        connectionName="SlowWake"
        host="127.0.0.1"
        username="root"
        isActive
      />,
    );

    // Still zero-sized after several frames — activation must not be
    // consumed and no repaint may happen yet. (focus was called exactly once
    // by the mount path for initially-active terminals; WebGL loads at mount
    // for active panes — the context budget is bounded by visible panes.)
    await flushFrames(5);
    const terminal = mocks.terminals[0];
    expect(terminal.focus).toHaveBeenCalledTimes(1);
    expect(terminal.refresh).not.toHaveBeenCalled();

    // The container finally becomes visible (e.g. wake from display sleep).
    containerSize = 800;
    await flushFrames(3);

    expect(terminal.refresh).toHaveBeenCalledWith(0, terminal.rows - 1);
    expect(terminal.focus).toHaveBeenCalledTimes(2);
    expect(mocks.webglInstances).toHaveLength(1);
  });

  it('completes a pending activation via ResizeObserver even below the fit threshold', async () => {
    // Regression: activation completion was gated behind debouncedFit's
    // ">100px" check. A pane that stayed 0×0 past the rAF retry budget and
    // then became visible at a small (sub-100px) size would never activate.
    containerSize = 0;
    render(
      <PtyTerminal
        connectionId="smallsplit-1"
        connectionName="SmallSplit"
        host="127.0.0.1"
        username="root"
        isActive
      />,
    );

    // Exhaust the rAF retry budget (~120 frames) while still 0×0.
    await flushFrames(130);
    const terminal = mocks.terminals[0];
    expect(terminal.refresh).not.toHaveBeenCalled();

    // The pane appears at 30px — too small for debouncedFit, but a valid
    // non-zero size that must complete the activation.
    containerSize = 30;
    const observer = mocks.resizeObservers[0];
    expect(observer).toBeDefined();
    act(() => {
      observer.callback([{ contentRect: { width: 30, height: 30 } }]);
    });

    expect(terminal.refresh).toHaveBeenCalledWith(0, terminal.rows - 1);
    expect(terminal.focus).toHaveBeenCalledTimes(2);
  });
});
