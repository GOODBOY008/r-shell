import React from 'react';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntegratedFileBrowser } from '../components/integrated-file-browser';
import { formatKeyboardShortcut } from '../lib/keyboard-shortcut-model';

// These integration tests perform several renders and async waits. Keep the
// total test budget above the per-wait budget: CI can finish an individual
// wait within 5 s but still exceed Vitest's default 5 s for the whole test.
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 15000 });

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  open: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  events: new Map<string, (event: {payload: unknown}) => void>(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async (name: string, handler: (event: {payload: unknown}) => void) => { mocks.events.set(name,handler); return () => mocks.events.delete(name); }),
}));

vi.mock('@tauri-apps/api/core', async () => ({
  invoke: mocks.invoke,
  Channel: (await import('./helpers/tauri-channel-stub')).ChannelStub,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: mocks.open,
  save: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: {
    error: mocks.error,
    info: vi.fn(),
    success: vi.fn(),
    warning: mocks.warning,
  },
}));

vi.mock('../lib/async-retry', () => ({
  CancelledError: class CancelledError extends Error {},
  withRetry: (operation: () => Promise<unknown>) => operation(),
}));

vi.mock('../lib/use-webview-file-drop', () => ({
  useWebviewFileDrop: () => ({ isDragOver: false, clearDragOver: () => {} }),
}));

vi.mock('../components/transfer-queue', () => ({
  TransferQueue: () => null,
}));

vi.mock('../components/directory-transfer-dialog', () => ({
  DirectoryTransferDialog: ({
    sourcePath,
    destPath,
    destinationDirectoryName,
  }: {
    sourcePath: string;
    destPath: string;
    destinationDirectoryName?: string;
  }) => <div data-testid="directory-transfer">{sourcePath} → {destPath}/{destinationDirectoryName}</div>,
}));

vi.mock('../components/ui/resizable', () => ({
  ResizableHandle: () => <div data-testid="resize-handle" />,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

// Most tests exercise keyboard/file behavior from the login directory. Keep
// the resolved home stable unless a test opts into the raw invoke mock.
function mockInvoke(impl: (command: string, args: any) => unknown) {
  mocks.invoke.mockImplementation((command: string, args: any) =>
    command === 'get_remote_home_dir' ? Promise.resolve('/home') : impl(command, args));
}

beforeEach(() => {
  localStorage.clear();
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string) =>
    command === 'get_remote_home_dir' ? '/home' : []);
  mocks.open.mockReset();
  mocks.error.mockReset();
  mocks.warning.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('IntegratedFileBrowser narrow pane', () => {
  it('overlays the tree, restores focus and leaves the wide tree preference untouched', async () => {
    let measure!: () => void;
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(el: HTMLElement) { if (el.matches('.ssh-files')) measure = this.callback; }
      disconnect() {}
    });
    try {
      localStorage.setItem('rshell-file-tree', 'true');
      const { container } = render(<IntegratedFileBrowser connectionId="compact-navigation" isConnected onClose={vi.fn()} />);
      const pane = container.querySelector<HTMLElement>('.ssh-files')!;
      let width = 220;
      Object.defineProperty(pane, 'clientWidth', { get: () => width });
      await act(async () => measure());
      expect(screen.queryByRole('tree')).toBeNull();
      const toggle = screen.getByTitle('Directory tree');
      fireEvent.click(toggle);
      const tree = screen.getByRole('tree');
      expect(document.activeElement).toBe(tree);
      expect(pane.querySelector('[inert] [data-file-list-scroll]')).toBeTruthy();
      fireEvent.keyDown(tree, { key: 'Escape' });
      expect(document.activeElement).toBe(toggle);
      expect(screen.queryByRole('tree')).toBeNull();
      expect(localStorage.getItem('rshell-file-tree')).toBe('true');
      width = 720;
      await act(async () => measure());
      expect(screen.getByRole('tree')).toBeTruthy();
      expect(pane.querySelector('[inert]')).toBeNull();
      expect(screen.getByRole('textbox', { name: /search files/i })).toBeTruthy();
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('IntegratedFileBrowser loading cleanup', () => {
  it.each([false, true])('leaves no overlay timer after unmount (load completed: %s)', async completed => {
    vi.useFakeTimers();
    let finish!: (entries: unknown[]) => void;
    mockInvoke(command => command === 'list_files' ? new Promise(resolve => { finish = resolve; }) : Promise.resolve([]));
    const view = render(<IntegratedFileBrowser connectionId={`cleanup-${completed}`} isConnected onClose={vi.fn()} />);
    if (completed) await act(async () => { finish([]); });
    view.unmount();
    if (!completed) await act(async () => { finish([]); });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('IntegratedFileBrowser remote home and session restore', () => {
  it('restores the directory of the selected host when switching back to a cached tab', async () => {
    mockInvoke(async (command, { connectionId, path }) => {
      if (command === 'get_remote_home_dir') return '/home';
      if (command !== 'list_files') return [];
      const name = connectionId + path.split('/').join('-') + '.txt';
      return [{ name, file_type: 'File', size: 1 }];
    });
    const panel = (id: string) => <IntegratedFileBrowser connectionId={id} isConnected onClose={vi.fn()} />;
    const visit = (path: string) => {
      fireEvent.click(screen.getByTitle('Edit path'));
      const input = screen.getByRole('textbox', { name: 'Edit path' });
      fireEvent.change(input, { target: { value: path } });
      fireEvent.keyDown(input, { key: 'Enter' });
    };

    const view = render(panel('cache-a'));
    await screen.findByTitle('cache-a-home.txt');
    visit('/srv/first');
    await screen.findByTitle('cache-a-srv-first.txt');
    view.rerender(panel('cache-b'));
    await screen.findByTitle('cache-b-home.txt');
    visit('/opt/second');
    await screen.findByTitle('cache-b-opt-second.txt');

    mocks.invoke.mockClear();
    view.rerender(panel('cache-a'));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('list_files', {
      connectionId: 'cache-a', path: '/srv/first',
    }));
    expect(screen.getByTitle('/srv/first')).toBeTruthy();
    expect(screen.getByTitle('cache-a-srv-first.txt')).toBeTruthy();
    expect(mocks.invoke).not.toHaveBeenCalledWith('list_files', { connectionId: 'cache-a', path: '/opt/second' });
  });

  it('resolves the initial home again after the panel closes during lookup', async () => {
    let resolveFirstLookup!: (home: string) => void;
    const firstLookup = new Promise<string>(resolve => { resolveFirstLookup = resolve; });
    const getHome = vi.fn().mockReturnValueOnce(firstLookup).mockResolvedValue('/Users/remote');
    mocks.invoke.mockImplementation(async command => command === 'get_remote_home_dir' ? getHome() : []);
    const panel = <IntegratedFileBrowser connectionId="pending-lookup" isConnected onClose={vi.fn()} />;

    const first = render(panel);
    expect(getHome).toHaveBeenCalledTimes(1);
    first.unmount();
    render(panel);
    await screen.findByTitle('/Users/remote');
    await act(async () => resolveFirstLookup('/Users/stale'));

    expect(mocks.invoke).toHaveBeenCalledWith('list_files', { connectionId: 'pending-lookup', path: '/Users/remote' });
    expect(mocks.invoke).not.toHaveBeenCalledWith('list_files', { connectionId: 'pending-lookup', path: '/home' });
    expect(screen.queryByTitle('/Users/stale')).toBeNull();
  });
});

describe('IntegratedFileBrowser keyboard shortcuts', () => {
  it('does not intercept document shortcuts from editable targets', () => {
    render(
      <IntegratedFileBrowser
        connectionId="conn-1"
        isConnected={false}
        onClose={() => {}}
      />,
    );

    const input = document.createElement('input');
    document.body.appendChild(input);

    const event = new KeyboardEvent('keydown', {
      key: 'a',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    const preventDefault = vi.spyOn(event, 'preventDefault');

    input.dispatchEvent(event);

    expect(preventDefault).not.toHaveBeenCalled();

    input.remove();
  });
});

describe('IntegratedFileBrowser terminal directory following', () => {
  it('loads the active terminal directory and decodes spaces and Unicode', async () => {
    const terminalWorkingDirectory = {
      path: '/srv/My Project/测试',
      sequence: 1,
    };

    render(
      <IntegratedFileBrowser
        connectionId="conn-1"
        isConnected
        onClose={() => {}}
        terminalWorkingDirectory={terminalWorkingDirectory}
      />,
    );

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('list_files', {
        connectionId: 'conn-1',
        path: terminalWorkingDirectory.path,
      });
    });
    expect(await screen.findByTitle(terminalWorkingDirectory.path)).toBeTruthy();
  });

  it('can pause terminal directory following', async () => {
    const { rerender } = render(
      <IntegratedFileBrowser
        connectionId="conn-1"
        isConnected
        onClose={() => {}}
        terminalWorkingDirectory={{ path: '/srv/first', sequence: 1 }}
      />,
    );

    const followToggle = await screen.findByTitle('Follow terminal directory');
    expect(followToggle.getAttribute('aria-pressed')).toBe('true');
    expect(followToggle.getAttribute('data-state')).toBe('on');

    fireEvent.click(followToggle);

    expect(followToggle.getAttribute('aria-pressed')).toBe('false');
    expect(followToggle.getAttribute('data-state')).toBe('off');
    expect(localStorage.getItem('rshell-follow-terminal-directory')).toBe('false');
    mocks.invoke.mockClear();

    rerender(
      <IntegratedFileBrowser
        connectionId="conn-1"
        isConnected
        onClose={() => {}}
        terminalWorkingDirectory={{ path: '/srv/second', sequence: 2 }}
      />,
    );

    await waitFor(() => {
      expect(mocks.invoke).not.toHaveBeenCalledWith('list_files', {
        connectionId: 'conn-1',
        path: '/srv/second',
      });
    });
  });

  it('pauses follow after manual navigation until the user resumes it', async () => {
    const { rerender } = render(
      <IntegratedFileBrowser
        connectionId="conn-manual"
        isConnected
        onClose={() => {}}
        terminalWorkingDirectory={{ path: '/srv/app', sequence: 1 }}
      />,
    );

    await waitFor(() => {
      expect(
        mocks.invoke.mock.calls.filter(([, args]) => args.path === '/srv/app'),
      ).toHaveLength(1);
    });
    // Wait for the follow navigation to FULLY commit (breadcrumb renders
    // '/srv/app') before clicking Home. Otherwise navigateTo('/home') can no-op
    // while currentPath is still the initial '/home', and the pending follow
    // load then lands on /srv/app — making the findByTitle('/home') below time
    // out under CI timing jitter (pre-existing flake, seen on Windows + macOS).
    await screen.findByTitle('/srv/app');
    fireEvent.click(screen.getByTitle('Home'));
    // Expect both the initial listing and the Home click's navigation request.
    await waitFor(() => {
      expect(
        mocks.invoke.mock.calls.filter(([, args]) => args.path === '/home'),
      ).toHaveLength(2);
    });
    // Wait for the Home navigation to fully commit (breadcrumb renders '/home')
    // before bumping the terminal sequence. Otherwise the follow effect can still
    // see committedPathRef === '/srv/app' and skip reloading, making this test
    // order-dependent on async timing. Generous timeout: slow CI runners
    // (Windows) occasionally exceed the default 1000 ms commit window.
    await screen.findByTitle('/home', undefined, { timeout: 5000 });

    rerender(
      <IntegratedFileBrowser
        connectionId="conn-manual"
        isConnected
        onClose={() => {}}
        terminalWorkingDirectory={{ path: '/srv/app', sequence: 2 }}
      />,
    );

    expect(screen.getByTitle('/home')).toBeTruthy();
    expect(mocks.invoke.mock.calls.filter(([, args]) => args.path === '/srv/app')).toHaveLength(1);
    expect(localStorage.getItem('rshell-follow-terminal-directory')).toBeNull();
    const toggle = screen.getByTitle('Follow terminal directory');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    await screen.findByTitle('/srv/app');
    await waitFor(() => {
      expect(
        mocks.invoke.mock.calls.filter(([, args]) => args.path === '/srv/app'),
      ).toHaveLength(2);
    });
  });

  it('keeps the last good directory and warns once when a terminal path is inaccessible', async () => {
    mockInvoke(async (_command: string, args: { path: string }) => {
      if (args.path === '/root/private') throw new Error('permission denied');
      return [];
    });
    const { rerender } = render(
      <IntegratedFileBrowser
        connectionId="conn-preserve"
        isConnected
        onClose={() => {}}
        terminalWorkingDirectory={{ path: '/root/private', sequence: 1 }}
      />,
    );

    await waitFor(() => expect(mocks.warning).toHaveBeenCalledOnce());
    expect(await screen.findByTitle('/home', undefined, { timeout: 5000 })).toBeTruthy();

    rerender(
      <IntegratedFileBrowser
        connectionId="conn-preserve"
        isConnected
        onClose={() => {}}
        terminalWorkingDirectory={{ path: '/root/private', sequence: 2 }}
      />,
    );

    await waitFor(() => {
      expect(
        mocks.invoke.mock.calls.filter(([, args]) => args.path === '/root/private'),
      ).toHaveLength(2);
    });
    expect(mocks.warning).toHaveBeenCalledOnce();
    expect(await screen.findByTitle('/home', undefined, { timeout: 5000 })).toBeTruthy();
  });
});

describe('IntegratedFileBrowser directory download', () => {
  it('opens the recursive transfer dialog for a remote directory', async () => {
    mockInvoke(async (command: string) => {
      if (command === 'list_files') {
        return [{
          name: 'release files',
          size: 0,
          modified: null,
          permissions: 'drwxr-xr-x',
          file_type: 'Directory',
        }];
      }
      return undefined;
    });
    mocks.open.mockResolvedValue('C:/Downloads');

    render(
      <IntegratedFileBrowser
        connectionId="conn-download"
        isConnected
        onClose={() => {}}
      />,
    );

    fireEvent.contextMenu(await within(screen.getByRole('region', { name: 'Remote files' })).findByText('release files'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Download directory' }));

    expect(mocks.open).toHaveBeenCalledWith({ directory: true });
    expect((await screen.findByTestId('directory-transfer')).textContent).toBe(
      '/home/release files → C:/Downloads/release files',
    );
  });
});

describe('IntegratedFileBrowser folder upload', () => {
  it('refreshes the visible destination after a queued folder finishes', async () => {
    const parent = '/home/work';
    let uploaded = false;
    mockInvoke(async (cmd, args) => {
      if (cmd === 'transfer_directory') {
        uploaded = true;
        return { success: true };
      }
      if (cmd === 'list_files' && args.path === parent && uploaded) {
        return [{ name: '发布', file_type: 'Directory', size: 0 }];
      }
      return [];
    });
    mocks.open.mockResolvedValue(['/local/发布']);
    render(<IntegratedFileBrowser connectionId="ssh-upload" isConnected onClose={vi.fn()}
      terminalWorkingDirectory={{ path: parent, sequence: 1 }} />);
    await screen.findByTitle(parent);
    fireEvent.click(screen.getByTitle('Upload folder'));
    expect(await within(screen.getByRole('region', { name: 'Remote files' })).findByText('发布')).toBeTruthy();
    expect(mocks.invoke).toHaveBeenCalledWith('transfer_directory', expect.objectContaining({
      connectionId: 'ssh-upload', upload: true, localPath: '/local/发布', remotePath: '/home/work/发布',
    }));
  });
});

describe('IntegratedFileBrowser copy and paste menus', () => {
  const source = { name: 'release.txt', file_type: 'File', size: 10 };
  const dist = { name: 'dist', file_type: 'Directory', size: 0 };

  beforeEach(() => {
    mockInvoke(async (command: string, { path }: { path?: string }) => {
      if (command !== 'list_files') return true;
      if (path === '/') return [{ name: 'home', file_type: 'Directory', size: 0 }];
      if (path === '/home') return [source, dist];
      return [];
    });
  });

  async function chooseMenuItem(target: HTMLElement, name: string) {
    fireEvent.contextMenu(target);
    const menu = await screen.findByRole('menu');
    fireEvent.click(within(menu).getByRole('menuitem', { name }));
  }

  it('labels file actions with their keys and distinguishes paste here from paste into a folder', async () => {
    render(<IntegratedFileBrowser connectionId="file-menu-keys" isConnected onClose={() => {}} />);
    const list = within(screen.getByRole('region', { name: 'Remote files' }));
    fireEvent.contextMenu(await list.findByText('release.txt'));
    const menu = within(await screen.findByRole('menu'));
    const shortcut = (name: string) => menu.getByRole('menuitem', { name })
      .querySelector('[data-slot="context-menu-shortcut"]')?.textContent;
    expect(shortcut('Edit')).toBe('Enter');
    expect(shortcut('Copy')).toBe(formatKeyboardShortcut('Mod+C'));
    expect(shortcut('Cut')).toBe(formatKeyboardShortcut('Mod+X'));
    expect(shortcut('Rename')).toBe('F2');
    expect(shortcut('Delete')).toBe('Delete');
    fireEvent.click(menu.getByRole('menuitem', { name: 'Copy' }));
    fireEvent.contextMenu(list.getByText('dist'));
    const folder = within(await screen.findByRole('menu'));
    expect(folder.getByRole('menuitem', { name: 'Open Folder' }).textContent).toContain('Enter');
    expect(folder.getByRole('menuitem', { name: 'Paste into Folder' }).textContent).not.toContain(formatKeyboardShortcut('Mod+V'));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.doubleClick(list.getByText('dist'));
    await list.findByText('This folder is empty');
    fireEvent.contextMenu(screen.getByRole('region', { name: 'Remote files' }));
    expect((await screen.findByRole('menuitem', { name: 'Paste 1 item' })).textContent).toContain(formatKeyboardShortcut('Mod+V'));
  });

  it('keeps the PDF extension, avoids an existing copy, and shows the server error', async () => {
    const connectionId = 'duplicate-pdf';
    const name = "O'Brien  采购.pdf";
    const diagnostic = 'cp: Permission denied';
    mockInvoke(async (command: string, { path }: { path?: string }) => {
      if (command === 'copy_file') throw diagnostic;
      return command === 'list_files' && path === '/home'
        ? [{ ...source, name }, { ...source, name: "O'Brien  采购_copy.pdf" }]
        : [];
    });
    render(<IntegratedFileBrowser connectionId={connectionId} isConnected onClose={() => {}} />);
    const list = within(screen.getByRole('region', { name: 'Remote files' }));
    await chooseMenuItem(await list.findByText(name, { normalizer: text => text }), 'Duplicate Here');

    expect(mocks.invoke).toHaveBeenCalledWith('copy_file', {
      connectionId, sourcePath: `/home/${name}`, destPath: "/home/O'Brien  采购_copy_2.pdf",
    });
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('Failed to Duplicate File', { description: diagnostic }));
  });

  it('pastes from blank space in an empty directory and keeps the copy available', async () => {
    const connectionId = 'paste-blank';
    render(<IntegratedFileBrowser connectionId={connectionId} isConnected onClose={() => {}} />);
    const list = within(screen.getByRole('region', { name: 'Remote files' }));
    await chooseMenuItem(await list.findByText('release.txt'), 'Copy');
    expect(screen.getByRole('button', { name: 'Paste 1 item' })).toHaveProperty('disabled', true);

    fireEvent.doubleClick(list.getByText('dist'));
    await list.findByText('This folder is empty');
    await chooseMenuItem(screen.getByRole('region', { name: 'Remote files' }), 'Paste 1 item');
    const args = { connectionId, sourcePath: '/home/release.txt', destPath: '/home/dist/release.txt' };
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('copy_file', args));

    const toolbarPaste = await screen.findByRole('button', { name: 'Paste 1 item' });
    await waitFor(() => expect(toolbarPaste).toHaveProperty('disabled', false));
    fireEvent.click(toolbarPaste);
    await waitFor(() => expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'copy_file')).toEqual([
      ['copy_file', args], ['copy_file', args],
    ]));
  });

  it.each(['row', 'tree'])('pastes directly into a folder in the %s without navigating', async target => {
    const connectionId = `paste-${target}`;
    render(<IntegratedFileBrowser connectionId={connectionId} isConnected onClose={() => {}} />);
    const list = within(screen.getByRole('region', { name: 'Remote files' }));
    await chooseMenuItem(await list.findByText('release.txt'), 'Copy');
    let folder = list.getByText('dist');
    if (target === 'tree') {
      fireEvent.click(await screen.findByRole('button', { name: 'Expand home' }));
      folder = await screen.findByRole('button', { name: 'Navigate to /home/dist' });
    }

    await chooseMenuItem(folder, 'Paste into Folder');
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('copy_file', {
      connectionId, sourcePath: '/home/release.txt', destPath: '/home/dist/release.txt',
    }));
    expect(list.getByText('release.txt')).toBeTruthy();
  });

  it('refreshes the source and destination branches after moving a folder from the tree menu', async () => {
    const folder = { ...dist, name: 'release' };
    const existing = { ...dist, name: 'existing' };
    let moved = false;
    mockInvoke(async (command: string, { path }: { path?: string }) => {
      if (command === 'rename_file') {
        moved = true;
        return true;
      }
      if (path === '/') return [{ ...dist, name: 'home' }];
      if (path === '/home') return moved ? [dist] : [dist, folder];
      if (path === '/home/dist') return moved ? [existing, folder] : [existing];
      return [];
    });
    render(<IntegratedFileBrowser connectionId="tree-move-folder" isConnected onClose={() => {}} />);
    const list = within(screen.getByRole('region', { name: 'Remote files' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Expand home' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Expand dist' }));
    expect(await screen.findByRole('button', { name: 'Navigate to /home/dist/existing' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Navigate to /home/release' })).toBeTruthy();

    await chooseMenuItem(await list.findByText('release'), 'Cut');
    await chooseMenuItem(screen.getByRole('button', { name: 'Navigate to /home/dist' }), 'Paste into Folder');

    expect(await screen.findByRole('button', { name: 'Navigate to /home/dist/release' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Navigate to /home/release' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Navigate to /home/dist/existing' })).toBeTruthy();
  });

  it.each(['/home/dist', '/home//dist/'])('refreshes %s when it is opened before a paste completes', async destination => {
    let completeCopy!: () => void;
    let copied = false;
    mockInvoke(async (command: string, { path }: { path?: string }) => {
      if (command === 'copy_file') {
        return new Promise<boolean>(resolve => {
          completeCopy = () => { copied = true; resolve(true); };
        });
      }
      if (command === 'list_files' && path === '/home') return [source, dist];
      return command === 'list_files' && path === destination && copied ? [source] : [];
    });
    render(<IntegratedFileBrowser connectionId={`paste-while-navigating:${destination}`} isConnected onClose={() => {}} />);
    const list = within(screen.getByRole('region', { name: 'Remote files' }));
    await chooseMenuItem(await list.findByText('release.txt'), 'Copy');
    await chooseMenuItem(list.getByText('dist'), 'Paste into Folder');
    fireEvent.click(screen.getByRole('button', { name: 'Edit path' }));
    const path = screen.getByRole('textbox', { name: 'Edit path' });
    fireEvent.change(path, { target: { value: destination } });
    fireEvent.keyDown(path, { key: 'Enter' });
    await list.findByText('This folder is empty');

    await act(async () => { completeCopy(); });
    expect(await list.findByText('release.txt')).toBeTruthy();
  });

  it('skips occupied destinations and keeps only unsuccessful moves in the clipboard', async () => {
    const moved = { ...source, name: 'ready.txt' };
    mockInvoke(async (command, { path, oldPath }) => {
      if (command === 'rename_file') {
        if (oldPath.endsWith('/release.txt')) throw new Error('Destination already exists');
        return true;
      }
      if (path === '/') return [{ ...dist, name: 'home' }];
      return path === '/home' ? [source, moved, dist] : [];
    });
    render(<IntegratedFileBrowser connectionId="paste-partial" isConnected onClose={vi.fn()} />);
    const list = within(screen.getByRole('region', { name: 'Remote files' }));
    fireEvent.click(await list.findByText('release.txt'));
    fireEvent.click(list.getByText('ready.txt'), { ctrlKey: true });
    fireEvent.keyDown(list.getByText('ready.txt'), { key: 'x', ctrlKey: true });
    await chooseMenuItem(list.getByText('dist'), 'Paste into Folder');
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('Failed to Paste Files',
      { description: expect.stringContaining('release.txt — Destination already exists') }));
    expect(mocks.invoke).toHaveBeenCalledWith('rename_file', expect.objectContaining({ oldPath: '/home/ready.txt' }));
    expect(await screen.findByRole('button', { name: 'Paste 1 item' })).toBeTruthy();
  });

  it('keeps a cut scoped to its SSH session and consumes it after a successful paste', async () => {
    const view = render(<IntegratedFileBrowser connectionId="paste-source" isConnected onClose={() => {}} />);
    const list = within(screen.getByRole('region', { name: 'Remote files' }));
    await chooseMenuItem(await list.findByText('release.txt'), 'Cut');
    view.rerender(<IntegratedFileBrowser connectionId="paste-other-host" isConnected onClose={() => {}} />);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('list_files', { connectionId: 'paste-other-host', path: '/home' }));
    fireEvent.contextMenu(await list.findByText('dist'));
    expect((await screen.findByRole('menuitem', { name: 'Paste into Folder' })).getAttribute('aria-disabled')).toBe('true');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    view.rerender(<IntegratedFileBrowser connectionId="paste-source" isConnected onClose={() => {}} />);
    await chooseMenuItem(await list.findByText('dist'), 'Paste into Folder');
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('rename_file', {
      connectionId: 'paste-source', oldPath: '/home/release.txt', newPath: '/home/dist/release.txt',
    }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Paste' })).toHaveProperty('disabled', true));
  });
});

describe('IntegratedFileBrowser multi-select and batch delete', () => {
  const listFilesResponse = [
    { name: 'a.txt', size: 10, modified: '2024-01-01 00:00', permissions: '-rw-r--r--', file_type: 'File', owner: 'u', group: 'g' },
    { name: 'b.txt', size: 20, modified: '2024-01-02 00:00', permissions: '-rw-r--r--', file_type: 'File', owner: 'u', group: 'g' },
    { name: 'c.txt', size: 30, modified: '2024-01-03 00:00', permissions: '-rw-r--r--', file_type: 'File', owner: 'u', group: 'g' },
  ];

  beforeEach(() => {
    mockInvoke(async (command: string) => {
      if (command === 'list_files') return listFilesResponse;
      if (command === 'delete_file') return true;
      return undefined;
    });
  });

  it('plain click selects a single row and Ctrl+Click toggles multi-selection', async () => {
    render(
      <IntegratedFileBrowser
        connectionId="conn-multi"
        isConnected
        onClose={() => {}}
      />,
    );

    await screen.findByText('a.txt');
    fireEvent.click(screen.getByText('a.txt'));
    expect(await screen.findByText('1 selected')).toBeTruthy();

    fireEvent.click(screen.getByText('b.txt'), { ctrlKey: true });
    expect(await screen.findByText('2 selected')).toBeTruthy();
  });

  it('Shift+Click selects the contiguous range from the anchor', async () => {
    render(
      <IntegratedFileBrowser
        connectionId="conn-range"
        isConnected
        onClose={() => {}}
      />,
    );

    await screen.findByText('a.txt');
    fireEvent.click(screen.getByText('a.txt'));
    expect(await screen.findByText('1 selected')).toBeTruthy();

    fireEvent.click(screen.getByText('c.txt'), { shiftKey: true });
    // Covered by the file-wide asyncUtilTimeout configured at the top of this
    // file: this assertion failed at 1224 ms (ubuntu) and 1276 ms (macOS) in
    // PR #197's own CI.
    expect(await screen.findByText('3 selected')).toBeTruthy();
  });

  it('keeps an anchor selected as soon as the loaded rows commit', async () => {
    let clicked = false;
    render(
      <React.Profiler id="file-list" onRender={() => {
        const first = screen.queryByText('a.txt');
        if (first && !clicked) {
          clicked = true;
          // Deliver the first click after the DOM commit, before passive
          // effects. A delayed list-reset effect must not erase this anchor.
          queueMicrotask(() => fireEvent.click(first));
        }
      }}>
        <IntegratedFileBrowser
          connectionId="conn-range-commit"
          isConnected
          onClose={() => {}}
        />
      </React.Profiler>,
    );

    expect(await screen.findByText('1 selected')).toBeTruthy();
    fireEvent.click(screen.getByText('c.txt'), { shiftKey: true });
    expect(screen.getByText('3 selected')).toBeTruthy();
  });

  it('Delete key with multiple selections opens batch confirm and deletes all', async () => {
    render(
      <IntegratedFileBrowser
        connectionId="conn-del"
        isConnected
        onClose={() => {}}
      />,
    );

    await screen.findByText('a.txt');
    fireEvent.click(screen.getByText('a.txt'));
    fireEvent.click(screen.getByText('b.txt'), { ctrlKey: true });
    expect(await screen.findByText('2 selected')).toBeTruthy();

    fireEvent.keyDown(document.querySelector('[data-shortcut-scope="files"]')!, { key: 'Delete' });

    expect(await screen.findByText('Delete 2 Items?')).toBeTruthy();
    const confirmButton = screen.getByRole('button', { name: 'Delete' });
    fireEvent.click(confirmButton);

    await waitFor(() => {
      const deleteCalls = mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'delete_file');
      expect(deleteCalls).toHaveLength(2);
      expect(deleteCalls[0][1]).toMatchObject({ path: '/home/a.txt' });
      expect(deleteCalls[1][1]).toMatchObject({ path: '/home/b.txt' });
    });
  });

  it('right-click on a selected row offers batch delete for the whole selection', async () => {
    render(
      <IntegratedFileBrowser
        connectionId="conn-ctxdel"
        isConnected
        onClose={() => {}}
      />,
    );

    await screen.findByText('a.txt');
    fireEvent.click(screen.getByText('a.txt'));
    fireEvent.click(screen.getByText('b.txt'), { ctrlKey: true });
    expect(await screen.findByText('2 selected')).toBeTruthy();

    fireEvent.contextMenu(screen.getByText('a.txt'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));

    expect(await screen.findByText('Delete 2 Items?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      const deleteCalls = mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'delete_file');
      expect(deleteCalls).toHaveLength(2);
    });
  });

  it('Ctrl+A selects all real entries but never the ".." parent row', async () => {
    // list_files returns 3 real entries; the component prepends a ".." row,
    // which sits at the top of the sorted list (index 0). Ctrl+A must exclude
    // it (the only path where the exclusion is actually exercised).
    // Flush the resolved directory request and its passive keyboard-listener
    // effect before dispatching a native document event. A visible row alone
    // does not guarantee that the listener has the loaded files on slow CI.
    await act(async () => {
      render(
        <IntegratedFileBrowser
          connectionId="conn-paren"
          isConnected
          onClose={() => {}}
        />,
      );
    });

    await screen.findByText('a.txt');
    fireEvent.keyDown(document.querySelector('[data-shortcut-scope="files"]')!, { key: 'a', ctrlKey: true });
    expect(await screen.findByText('3 selected')).toBeTruthy();

    // Delete via the selection: only a/b/c are deleted, never "..".
    fireEvent.keyDown(document.querySelector('[data-shortcut-scope="files"]')!, { key: 'Delete' });
    expect(await screen.findByText('Delete 3 Items?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      const deleteCalls = mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'delete_file');
      expect(deleteCalls).toHaveLength(3);
      const paths = deleteCalls.map(([, args]) => args.path);
      expect(paths).toEqual(['/home/a.txt', '/home/b.txt', '/home/c.txt']);
      expect(paths).not.toContain('/home/..');
    });
  });
});


describe('file list to editor workflow', () => {
  const entry = {name:'app.conf',size:12,modified:'2026-11-04 10:00',permissions:'-rw-r--r--',file_type:'File',owner:'app',group:'app'};
  it('opens from the row action and Enter, and prevents duplicate pending requests', async () => {
    mockInvoke(async command => command === 'list_files' ? [entry] : []);
    let finish!: () => void;
    const open = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const {container} = render(<IntegratedFileBrowser connectionId="flow-entry" isConnected onClose={() => {}} onOpenInEditor={open} />);
    fireEvent.click(await screen.findByRole('button',{name:'Edit: app.conf'}));
    const row = container.querySelector('[data-file-path="/home/app.conf"]')!;
    fireEvent.doubleClick(row);
    expect(open).toHaveBeenCalledTimes(1);
    expect(row.getAttribute('aria-busy')).toBe('true');
    await act(async () => { finish(); });
    fireEvent.keyDown(row,{key:'Enter'});
    expect(open).toHaveBeenCalledTimes(2);
    await act(async () => { finish(); });
    expect(open).toHaveBeenLastCalledWith('/home/app.conf','app.conf');
  });
  it('shows editor changes and refreshes saved metadata for the matching session', async () => {
    mockInvoke(async command => command === 'list_files' ? [entry] : []);
    render(<IntegratedFileBrowser connectionId="flow-save" isConnected onClose={() => {}} />);
    await screen.findByRole('button',{name:'Edit: app.conf'});
    await act(async () => { mocks.events.get('editor-file-state')!({payload:{connectionId:'flow-save',filePath:'/home/app.conf',state:'modified'}}); });
    expect(screen.getByLabelText('Unsaved changes')).toBeDefined();
    mocks.invoke.mockClear();
    await act(async () => { mocks.events.get('editor-file-saved')!({payload:{connectionId:'other',filePath:'/home/app.conf',fileName:'app.conf'}}); });
    expect(mocks.invoke).not.toHaveBeenCalledWith('list_files',expect.anything());
    await act(async () => { mocks.events.get('editor-file-saved')!({payload:{connectionId:'flow-save',filePath:'/home/app.conf',fileName:'app.conf'}}); });
    expect(mocks.invoke).toHaveBeenCalledWith('list_files',{connectionId:'flow-save',path:'/home'});
    expect(screen.getByText('Saved to server: app.conf')).toBeDefined();
  });
  it('keeps the directory and selection when metadata refresh fails after a save', async () => {
    mockInvoke(async command => command === 'list_files' ? [entry] : []);
    const {container} = render(<IntegratedFileBrowser connectionId="flow-refresh-error" isConnected onClose={() => {}} terminalWorkingDirectory={{path:'/etc/app',sequence:1}} />);
    await screen.findByRole('button',{name:'Edit: app.conf'});
    const row = container.querySelector('[data-file-path="/etc/app/app.conf"]')!;
    fireEvent.click(row);
    mockInvoke(async command => { if (command === 'list_files') throw new Error('temporarily unavailable'); return []; });
    await act(async () => { mocks.events.get('editor-file-saved')!({payload:{connectionId:'flow-refresh-error',filePath:'/etc/app/app.conf',fileName:'app.conf'}}); });
    expect(container.querySelector('[data-file-path="/etc/app/app.conf"]')).toBe(row);
    expect(row.className).toContain('bg-accent/80');
    expect(screen.getByTitle('/etc/app')).toBeDefined();
    expect(mocks.warning).toHaveBeenCalled();
  });

  it('does not delete a directory containing an open editor buffer', async () => {
    mockInvoke(async command => command === 'list_files' ? [{...entry, name:'config', file_type:'Directory'}] : []);
    render(<IntegratedFileBrowser connectionId="flow-protect" isConnected onClose={() => {}} />);
    fireEvent.click(await within(screen.getByRole('region', { name: 'Remote files' })).findByText('config'));
    await act(async () => { mocks.events.get('editor-file-state')!({payload:{connectionId:'flow-protect',filePath:'/home/config/app.conf',state:'modified'}}); });
    fireEvent.keyDown(document.querySelector('[data-shortcut-scope="files"]')!, {key:'Delete'});
    fireEvent.click(screen.getByRole('button', { name: 'Delete', exact: true }));
    expect(mocks.invoke).not.toHaveBeenCalledWith('delete_file', expect.anything());
    expect(mocks.warning).toHaveBeenCalledWith('Close the editor tab for this file before renaming or deleting it.');
  });

});


describe('SSH file panel navigation', () => {
  const folder = (name: string) => ({ name, file_type: 'Directory', size: 0 });
  const panel = (id: string, onToggleHeight = vi.fn()) => (
    <IntegratedFileBrowser connectionId={id} host={id} isConnected onClose={vi.fn()} onToggleHeight={onToggleHeight} />
  );

  it('preserves the panel and restores filters, selection, scroll and history across hosts', async () => {
    mockInvoke(async (cmd, { path }) => cmd === 'list_files' && path === '/home'
      ? [folder('applications'), folder('other')] : [folder('deeper')]);
    const raised = vi.fn();
    const view = render(panel('ssh-a', raised));
    const filter = () => screen.getByRole('textbox', { name: /search files/i });
    const list = () => screen.getByRole('region', { name: 'Remote files' });
    const scroll = () => list().closest<HTMLElement>('[data-file-list-scroll]')!;
    await screen.findByTitle('applications');
    fireEvent.change(filter(), { target: { value: 'app' } });
    fireEvent.click(screen.getByTitle('applications'));
    scroll().scrollTop = 218;
    fireEvent.scroll(scroll());
    fireEvent.doubleClick(screen.getByTitle('applications'));
    await screen.findByTitle('/home/applications');
    expect(filter()).toHaveProperty('value', '');
    expect(scroll().scrollTop).toBe(0);
    fireEvent.keyDown(screen.getByTitle('deeper').closest('[data-file-path]')!, { key: 'Enter' });
    await screen.findByTitle('/home/applications/deeper');
    view.rerender(panel('ssh-b', raised));
    await screen.findByTitle('other');
    expect(screen.getByTitle('Back')).toHaveProperty('disabled', true);
    view.rerender(panel('ssh-a', raised));
    await screen.findByTitle('/home/applications/deeper');
    fireEvent.keyDown(list(), { key: 'ArrowLeft', altKey: true });
    await waitFor(() => expect(screen.queryByTitle('/home/applications/deeper')).toBeNull());
    fireEvent.keyDown(list(), { key: 'ArrowLeft', altKey: true });
    expect(await screen.findByTitle('applications')).toBeTruthy();
    expect(filter()).toHaveProperty('value', 'app');
    expect(screen.queryByTitle('other')).toBeNull();
    expect(scroll().scrollTop).toBe(218);
    expect(screen.getByTitle('applications').closest('[data-selected]')?.getAttribute('data-selected')).toBe('true');
    fireEvent.keyDown(list(), { key: 'ArrowRight', altKey: true });
    await screen.findByTitle('/home/applications');
    expect(raised).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTitle('Raise panel'));
    expect(raised).toHaveBeenCalledOnce();
  });

  it('reveals an editor source after browsing elsewhere, preserving its filter and focus', async () => {
    const revealFileRef = React.createRef<((path: string) => void) | null>();
    mockInvoke(async (cmd, { path }) => cmd === 'list_files' && path === '/home'
      ? [{ name: 'site.ini', file_type: 'File', size: 1 }, folder('other')] : [folder('data')]);
    render(<IntegratedFileBrowser connectionId="editor-reveal" isConnected onClose={vi.fn()} revealFileRef={revealFileRef} />);
    const list = screen.getByRole('region', { name: 'Remote files' });
    const filter = screen.getByRole('textbox', { name: /search files/i });
    await screen.findByTitle('site.ini');
    fireEvent.change(filter, { target: { value: 'site' } });
    fireEvent.click(screen.getByTitle('site.ini'));
    fireEvent.click(screen.getByTitle('Edit path'));
    const path = screen.getByRole('textbox', { name: 'Edit path' });
    fireEvent.change(path, { target: { value: '/home/other' } });
    fireEvent.keyDown(path, { key: 'Enter' });
    await screen.findByTitle('/home/other');
    await act(async () => revealFileRef.current?.('/home/site.ini'));
    expect(screen.getByTitle('/home')).toBeTruthy();
    expect(filter).toHaveProperty('value', 'site');
    expect(screen.getByTitle('site.ini').closest('[data-selected]')?.getAttribute('data-selected')).toBe('true');
    expect(document.activeElement).toBe(list);
    fireEvent.change(filter, { target: { value: 'other' } });
    act(() => revealFileRef.current?.('/home/site.ini'));
    expect(filter).toHaveProperty('value', '');
    expect(screen.getByTitle('site.ini').closest('[data-selected]')?.getAttribute('data-selected')).toBe('true');
  });

  it('restores multiple selections on Back without replacing them with the child folder', async () => {
    mockInvoke(async (cmd, { path }) => cmd === 'list_files' && path === '/home'
      ? [folder('projects'), folder('reports'), folder('data')] : []);
    render(panel('ssh-selection'));
    fireEvent.click(await screen.findByTitle('projects'));
    fireEvent.click(screen.getByTitle('reports'), { ctrlKey: true });
    fireEvent.click(screen.getByTitle('Edit path'));
    const address = screen.getByRole('textbox', { name: 'Edit path' });
    fireEvent.change(address, { target: { value: '/home/data' } });
    fireEvent.keyDown(address, { key: 'Enter' });
    await screen.findByTitle('/home/data');
    fireEvent.click(screen.getByTitle('Back'));
    await screen.findByText('2 selected');
    for (const name of ['projects', 'reports']) {
      expect(screen.getByTitle(name).closest('[data-selected]')?.getAttribute('data-selected')).toBe('true');
    }
  });

  it('does not move to another directory or lose selection when the request fails', async () => {
    mockInvoke(async (cmd, { path }) => {
      if (path === '/missing') throw new Error('No such directory');
      if (cmd === 'list_files') return path === '/home' ? [folder('project')] : [folder('dir')];
      return [];
    });
    render(panel('ssh-bad-path'));
    fireEvent.doubleClick(await screen.findByTitle('project'));
    fireEvent.click(await screen.findByTitle('dir'));
    fireEvent.click(screen.getByTitle('Edit path'));
    const input = screen.getByRole('textbox', { name: 'Edit path' });
    fireEvent.change(input, { target: { value: '/missing' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect((await screen.findByRole('alert')).textContent).toContain('No such directory');
    expect(screen.getByText('1 selected')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getByTitle('/home/project')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByTitle('Back'));
    await screen.findByTitle('project');
    expect(screen.getByTitle('Back')).toHaveProperty('disabled', true);
  });

  it('windows long listings without losing a distant selection when filtering', async () => {
    const entries = Array.from({ length: 2500 }, (_, i) => folder('dir-' + String(i).padStart(4, '0')));
    mockInvoke(async (cmd, { path }) => cmd === 'list_files' ? (path === '/' ? [folder('home')] : entries) : []);
    render(panel('long-list'));
    await screen.findByTitle('dir-0000');
    const list = screen.getByRole('region', { name: 'Remote files' });
    const scroller = list.closest<HTMLElement>('[data-file-list-scroll]')!;
    expect(list.querySelectorAll('[data-file-path]').length).toBeLessThan(100);
    // The full extent must survive an unmount of every visible row. WebKit
    // otherwise clamps a scrollbar thumb jump to the previous window's end.
    expect(list.style.minHeight).toBe((entries.length + 1) * 28 + 'px');
    scroller.scrollTop = 28 * 2000;
    fireEvent.scroll(scroller);
    fireEvent.click(await screen.findByTitle('dir-2000'));
    expect(list.style.minHeight).toBe((entries.length + 1) * 28 + 'px');
    fireEvent.change(screen.getByRole('textbox', { name: /search files/i }), { target: { value: 'dir-2000' } });
    expect(screen.getByTitle('dir-2000').closest('[data-selected]')?.getAttribute('data-selected')).toBe('true');
    expect(scroller.scrollTop).toBe(0);
    expect(list.style.minHeight).toBe('');
  });

  it('ignores a late rename after switching runtime sessions', async () => {
    let finish!: (ok: boolean) => void;
    mockInvoke(async (cmd, { connectionId, path }) => cmd === 'rename_file' ?
      new Promise(resolve => { finish = resolve; }) : path === '/' ? [folder('home')] : [folder(connectionId)]);
    const view = render(panel('rename-a'));
    // The host chip and the directory can legitimately have the same label.
    const list = () => within(screen.getByRole('region', { name: 'Remote files' }));
    fireEvent.click(await list().findByTitle('rename-a'));
    await screen.findByText('1 selected');
    fireEvent.keyDown(document.querySelector('[data-shortcut-scope="files"]')!, { key: 'F2' });
    const input = screen.getByDisplayValue('rename-a');
    fireEvent.change(input, { target: { value: 'changed' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    view.rerender(panel('rename-b'));
    fireEvent.click(await list().findByTitle('rename-b'));
    await act(async () => finish(true));
    expect(list().queryByTitle('rename-a')).toBeNull();
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('discards stale listings after a switch or a canceled path edit', async () => {
    let complete!: (files: unknown[]) => void;
    mockInvoke(async (_, { path }) => path === '/slow' ? new Promise(resolve => { complete = resolve; }) : [folder('safe')]);
    const view = render(panel('ssh-cancel'));
    await screen.findByTitle('safe');
    for (const action of ['escape', 'switch']) {
      fireEvent.click(screen.getByTitle('Edit path'));
      const input = screen.getByRole('textbox', { name: 'Edit path' });
      fireEvent.change(input, { target: { value: '/slow' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      if (action === 'escape') fireEvent.keyDown(input, { key: 'Escape' });
      else view.rerender(panel('ssh-second'));
      await act(async () => complete([folder('stale')]));
      expect(screen.queryByTitle('stale')).toBeNull();
      expect(screen.getByTitle('safe')).toBeTruthy();
    }
  });
});
