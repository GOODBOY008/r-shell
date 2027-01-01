/**
 * The connection manager must reopen with the folders in the state the user
 * left them: collapsing a folder is persisted immediately and honoured by a
 * fresh mount (which is what an app restart is, as far as the tree knows).
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectionManager } from '../components/connection-manager';
import { ConnectionStorageManager } from '../lib/connection-storage';
import { COLLAPSED_FOLDERS_STORAGE_KEY } from '../lib/folder-expansion';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const workId = crypto.randomUUID();
const prodId = crypto.randomUUID();
const personalId = crypto.randomUUID();
const prodBoxId = crypto.randomUUID();
const homeBoxId = crypto.randomUUID();

function seedStorage() {
  localStorage.clear();
  const now = new Date().toISOString();
  localStorage.setItem(
    'r-shell-connection-folders',
    JSON.stringify([
      { id: workId, name: 'Work', path: 'Work', parentPath: undefined, createdAt: now },
      { id: prodId, name: 'Prod', path: 'Work/Prod', parentPath: 'Work', createdAt: now },
      { id: personalId, name: 'Personal', path: 'Personal', parentPath: undefined, createdAt: now },
    ]),
  );
  localStorage.setItem(
    'r-shell-connections',
    JSON.stringify([
      { id: prodBoxId, name: 'Prod box', host: 'prod.internal', port: 22, username: 'u', protocol: 'SSH', folder: 'Work/Prod', createdAt: now },
      { id: homeBoxId, name: 'Home box', host: 'home.internal', port: 22, username: 'u', protocol: 'SSH', folder: 'Personal', createdAt: now },
    ]),
  );
  ConnectionStorageManager.initialize();
}

function mount() {
  return render(
    <ConnectionManager onConnectionSelect={vi.fn()} selectedConnectionId={null} activeConnections={new Set()} />,
  );
}

function chevronOf(container: HTMLElement, folderId: string): HTMLButtonElement {
  const row = container.querySelector(`[data-conn-node-id="${folderId}"]`);
  const button = row?.querySelector('button');
  if (!button) throw new Error(`no chevron for folder ${folderId}`);
  return button;
}

describe('ConnectionManager folder expansion persistence', () => {
  beforeEach(seedStorage);
  afterEach(cleanup);

  it('starts fully expanded when nothing was stored', () => {
    mount();
    expect(screen.getByText('Prod box')).toBeTruthy();
    expect(screen.getByText('Home box')).toBeTruthy();
  });

  it('stores a collapse immediately and restores it on a fresh mount', () => {
    const first = mount();
    fireEvent.click(chevronOf(first.container, prodId));
    expect(screen.queryByText('Prod box')).toBeNull();
    expect(JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_STORAGE_KEY) ?? '[]')).toEqual([prodId]);
    first.unmount();

    const second = mount();
    expect(screen.queryByText('Prod box')).toBeNull(); // Work/Prod still collapsed
    expect(screen.getByText('Prod')).toBeTruthy(); // ...but its parent is open
    expect(screen.getByText('Home box')).toBeTruthy(); // Personal untouched

    fireEvent.click(chevronOf(second.container, prodId));
    expect(screen.getByText('Prod box')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_STORAGE_KEY) ?? '[]')).toEqual([]);
  });

  it('keeps a collapsed parent collapsed across a restart and remembers nested state inside it', () => {
    const first = mount();
    fireEvent.click(chevronOf(first.container, prodId));
    fireEvent.click(chevronOf(first.container, workId));
    expect(screen.queryByText('Prod')).toBeNull();
    first.unmount();

    const second = mount();
    expect(screen.queryByText('Prod')).toBeNull();
    fireEvent.click(chevronOf(second.container, workId));
    expect(screen.getByText('Prod')).toBeTruthy();
    expect(screen.queryByText('Prod box')).toBeNull(); // nested collapse remembered too
  });

  it('drops ids of folders that no longer exist when the state is next saved', () => {
    localStorage.setItem(COLLAPSED_FOLDERS_STORAGE_KEY, JSON.stringify(['deleted-folder', personalId]));
    const { container } = mount();
    expect(screen.queryByText('Home box')).toBeNull();

    fireEvent.click(chevronOf(container, workId));
    const saved: string[] = JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_STORAGE_KEY) ?? '[]');
    expect(saved.sort()).toEqual([personalId, workId].sort()); // 'deleted-folder' is gone
  });

  it('survives unreadable stored state', () => {
    localStorage.setItem(COLLAPSED_FOLDERS_STORAGE_KEY, '{oops');
    mount();
    expect(screen.getByText('Prod box')).toBeTruthy();
  });

  it('combines favorite, tag and search filters without changing saved folder state', () => {
    ConnectionStorageManager.updateConnection(prodBoxId, { favorite: true, tags: ['operations'] });
    ConnectionStorageManager.updateConnection(homeBoxId, { tags: ['operations'] });
    localStorage.setItem(COLLAPSED_FOLDERS_STORAGE_KEY, JSON.stringify([workId]));
    mount();
    fireEvent.change(screen.getByLabelText('All tags'), { target: { value: 'operations' } });
    expect(screen.getByText('Home box')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Favorites' }));
    expect(screen.queryByText('Home box')).toBeNull();
    expect(screen.getByText('Prod box')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'other' } });
    expect(screen.queryByText('Prod box')).toBeNull();
    expect(JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_STORAGE_KEY)!)).toEqual([workId]);
  });

  it('finds a connection inside collapsed folders without changing their saved state', () => {
    localStorage.setItem(COLLAPSED_FOLDERS_STORAGE_KEY, JSON.stringify([workId, prodId]));
    mount();
    const search = screen.getByRole('searchbox');
    expect(screen.queryByText('Prod box')).toBeNull();

    fireEvent.change(search, { target: { value: 'PROD BOX' } });
    expect(screen.getByText('Prod box')).toBeTruthy();
    expect(screen.queryByText('Home box')).toBeNull();
    expect(JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_STORAGE_KEY)!)).toEqual([workId, prodId]);

    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.queryByText('Prod box')).toBeNull();
    expect(screen.getByText('Home box')).toBeTruthy();
  });

  it('searches host and username, and lets users clear an empty result', () => {
    mount();
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'home.internal' } });
    expect(screen.getByText('Home box')).toBeTruthy();
    expect(screen.queryByText('Prod box')).toBeNull();
    fireEvent.change(search, { target: { value: 'u' } });
    expect(screen.getByText('Prod box')).toBeTruthy();
    expect(screen.getByText('Home box')).toBeTruthy();
    fireEvent.change(search, { target: { value: 'missing-server' } });
    expect(screen.getByRole('status').textContent).toContain('No matching connections');
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByText('Prod box')).toBeTruthy();
    expect(screen.getByText('Home box')).toBeTruthy();
  });

  it('opens a connection from its explicit action or the Enter key', () => {
    const onConnect = vi.fn();
    const onSelect = vi.fn();
    render(<ConnectionManager onConnectionSelect={onSelect} onConnectionConnect={onConnect} selectedConnectionId={null} activeConnections={new Set()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect to Prod box' }));
    fireEvent.click(screen.getByRole('button', { name: 'Connect to Prod box' }), { detail: 2 });
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(onConnect).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Prod box' }));
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Home box' }), { key: 'Enter' });
    expect(onConnect).toHaveBeenCalledTimes(2);
    expect(onConnect).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Home box' }));
  });

  it.each(['rshell-connections-changed', 'storage'])('refreshes synchronized records on %s without changing active sessions or collapsed folders', event => {
    const onConnect = vi.fn(); const onSelect = vi.fn();
    const activeConnections = new Set<string>();
    const mounted = render(<ConnectionManager onConnectionSelect={onSelect} onConnectionConnect={onConnect} selectedConnectionId={null} activeConnections={activeConnections} />);
    fireEvent.click(chevronOf(mounted.container, workId));
    const folders = ConnectionStorageManager.getFolders().map(folder => folder.id === personalId
      ? { ...folder, name: 'Synced personal', path: 'Synced personal' } : folder);
    const connections = ConnectionStorageManager.getConnections().map(connection => connection.folder === 'Personal'
      ? { ...connection, name: 'Synced home', folder: 'Synced personal' } : connection);
    folders.push({ id: 'cloud-folder', name: 'Cloud folder', path: 'Cloud folder', createdAt: '2026-01-01' });
    connections.push({ id: 'cloud-connection', name: 'Cloud server', host: 'cloud.test', port: 22, username: 'user', protocol: 'SSH', folder: 'Cloud folder', createdAt: '2026-01-01' });
    localStorage.setItem('r-shell-connection-folders', JSON.stringify(folders));
    localStorage.setItem('r-shell-connections', JSON.stringify(connections));
    fireEvent(window, new Event(event));
    expect(screen.queryByText('Home box')).toBeNull();
    expect(screen.getByText('Synced home')).toBeTruthy();
    expect(screen.getByText('Synced personal')).toBeTruthy();
    expect(screen.getByText('Cloud server')).toBeTruthy();
    expect(screen.queryByText('Prod')).toBeNull();

    localStorage.setItem('r-shell-connection-folders', JSON.stringify(folders.filter(folder => folder.id !== personalId)));
    localStorage.setItem('r-shell-connections', JSON.stringify(connections.filter(connection => connection.folder !== 'Synced personal')));
    fireEvent(window, new Event(event));
    expect(screen.queryByText('Synced home')).toBeNull();
    expect(screen.queryByText('Synced personal')).toBeNull();
    expect(screen.getByText('Cloud server')).toBeTruthy();
    expect(onConnect).not.toHaveBeenCalled(); expect(onSelect).not.toHaveBeenCalled();

    const build = vi.spyOn(ConnectionStorageManager, 'buildConnectionTree');
    mounted.unmount(); fireEvent(window, new Event(event));
    expect(build).not.toHaveBeenCalled(); build.mockRestore();
  });
});

describe('ConnectionManager current session', () => {
  beforeEach(seedStorage);
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  const prodSession = { connectionId: 'session-1', savedConnectionId: prodBoxId };
  const homeSession = { connectionId: homeBoxId };
  const current = () => screen.queryByRole('button', { current: true });

  it('marks just the current saved connection independently of selection, details, and open tabs', () => {
    const props = {
      selectedConnectionId: homeBoxId, onConnectionSelect: vi.fn(), onConnectionConnect: vi.fn(),
      activeConnections: new Set([prodSession.connectionId, homeBoxId]),
    };
    const view = render(<ConnectionManager {...props} currentSession={prodSession} />);
    const prod = screen.getByRole('button', { name: 'Prod box', pressed: false });
    const home = screen.getByRole('button', { name: 'Home box', pressed: true });
    expect(current()).toBe(prod);
    expect(screen.getAllByText('home.internal')).toHaveLength(2); // tree and details

    view.rerender(<ConnectionManager {...props} currentSession={homeSession} />);
    expect(current()).toBe(home);
    expect(home.getAttribute('aria-pressed')).toBe('true');
    expect(prod.hasAttribute('aria-current')).toBe(false);

    view.rerender(<ConnectionManager {...props} currentSession={{ connectionId: 'unsaved' }} />);
    expect(current()).toBeNull();
    expect(home.getAttribute('aria-pressed')).toBe('true');
    expect(props.onConnectionSelect).not.toHaveBeenCalled();
    expect(props.onConnectionConnect).not.toHaveBeenCalled();
  });

  it('temporarily opens only the ancestor path and honors manual folding until the next session', () => {
    const saved = JSON.stringify([workId, prodId, personalId]);
    localStorage.setItem(COLLAPSED_FOLDERS_STORAGE_KEY, saved);
    const props = { selectedConnectionId: null, onConnectionSelect: vi.fn() };
    const { container, rerender } = render(<ConnectionManager {...props} currentSession={prodSession} />);
    expect(current()?.textContent).toContain('Prod box');
    expect(screen.queryByText('Home box')).toBeNull();
    expect(localStorage.getItem(COLLAPSED_FOLDERS_STORAGE_KEY)).toBe(saved);

    // Saving an unrelated toggle must not commit the automatically opened folders.
    fireEvent.click(chevronOf(container, personalId));
    expect(JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_STORAGE_KEY)!)).toEqual([workId, prodId]);
    fireEvent.click(chevronOf(container, prodId));
    expect(chevronOf(container, prodId).getAttribute('aria-expanded')).toBe('false');
    rerender(<ConnectionManager {...props} currentSession={{ ...prodSession }} activeConnections={new Set()} />);
    expect(screen.queryByText('Prod box')).toBeNull();
    expect(chevronOf(container, workId).getAttribute('aria-expanded')).toBe('true');

    rerender(<ConnectionManager {...props} currentSession={{ ...prodSession, connectionId: 'session-2' }} />);
    expect(current()?.textContent).toContain('Prod box');
    rerender(<ConnectionManager {...props} currentSession={null} />);
    expect(current()).toBeNull();
    expect(screen.queryByText('Prod')).toBeNull();
    expect(screen.getByText('Home box')).toBeTruthy();
    expect(props.onConnectionSelect).not.toHaveBeenCalled();
  });

  it('never connects to a different row if the tree moves between the two clicks', () => {
    const onConnectionSelect = vi.fn();
    const onConnectionConnect = vi.fn();
    render(<ConnectionManager
      selectedConnectionId={null} onConnectionSelect={onConnectionSelect}
      currentSession={prodSession} onConnectionConnect={onConnectionConnect}
    />);
    const prod = screen.getByRole('button', { name: 'Prod box' });
    const home = screen.getByRole('button', { name: 'Home box' });
    fireEvent.click(prod, { detail: 1 });
    fireEvent.click(home, { detail: 2 });
    fireEvent.doubleClick(home, { detail: 2 });
    expect(onConnectionSelect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: prodBoxId }));
    expect(onConnectionConnect).not.toHaveBeenCalled();

    fireEvent.click(home, { detail: 1 });
    fireEvent.click(home, { detail: 2 });
    fireEvent.doubleClick(home, { detail: 2 });
    expect(onConnectionConnect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: homeBoxId }));
  });

  it('keeps search results intact and follows the latest session after clearing or syncing', () => {
    localStorage.setItem(COLLAPSED_FOLDERS_STORAGE_KEY, JSON.stringify([workId, prodId]));
    const props = { selectedConnectionId: null, onConnectionSelect: vi.fn() };
    const { rerender } = render(<ConnectionManager {...props} currentSession={homeSession} />);
    const search = screen.getByRole<HTMLInputElement>('searchbox');
    fireEvent.change(search, { target: { value: 'home' } });
    expect(current()?.textContent).toContain('Home box');
    rerender(<ConnectionManager {...props} currentSession={prodSession} />);
    expect(search.value).toBe('home');
    expect(current()).toBeNull();
    expect(screen.queryByText('Prod box')).toBeNull();
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(current()?.textContent).toContain('Prod box');

    const savedConnections = ConnectionStorageManager.getConnections();
    localStorage.setItem('r-shell-connections', JSON.stringify(savedConnections.filter(c => c.id !== prodBoxId)));
    fireEvent(window, new Event('rshell-connections-changed'));
    expect(current()).toBeNull();
    expect(screen.queryByText('Prod')).toBeNull();
    localStorage.setItem('r-shell-connections', JSON.stringify(savedConnections));
    fireEvent(window, new Event('rshell-connections-changed'));
    expect(current()?.textContent).toContain('Prod box');
  });

  it('scrolls only as far as necessary on a session change without taking focus or chasing refreshes', () => {
    const props = { selectedConnectionId: null, onConnectionSelect: vi.fn() };
    const { container, rerender } = render(<ConnectionManager {...props} />);
    const tree = container.querySelector<HTMLElement>('[data-conn-tree-container]')!;
    const prod = screen.getByRole('button', { name: 'Prod box' }).closest('[data-conn-node-id]')!;
    const home = screen.getByRole('button', { name: 'Home box' }).closest('[data-conn-node-id]')!;
    Object.defineProperty(tree, 'clientHeight', { value: 100 });
    tree.getBoundingClientRect = () => new DOMRect(0, 10, 200, 100);
    prod.getBoundingClientRect = () => new DOMRect(0, 120, 200, 30);
    home.getBoundingClientRect = () => new DOMRect(0, 0, 200, 30);
    const search = screen.getByRole('searchbox');
    search.focus();
    rerender(<ConnectionManager {...props} currentSession={prodSession} />);
    expect(tree.scrollTop).toBe(40);
    tree.scrollTop = 20;
    rerender(<ConnectionManager {...props} currentSession={{ ...prodSession }} refreshTrigger={1} />);
    expect(tree.scrollTop).toBe(20);
    rerender(<ConnectionManager {...props} currentSession={homeSession} />);
    expect(tree.scrollTop).toBe(10);
    prod.getBoundingClientRect = () => new DOMRect(0, 30, 200, 30);
    rerender(<ConnectionManager {...props} currentSession={prodSession} />);
    expect(tree.scrollTop).toBe(10);

    // A broad search still matches both rows. Only clearing it should reveal
    // the current connection again after the user scrolled away.
    prod.getBoundingClientRect = () => new DOMRect(0, 120, 200, 30);
    fireEvent.change(search, { target: { value: 'u' } });
    expect(tree.scrollTop).toBe(10);
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(tree.scrollTop).toBe(50);
    expect(document.activeElement).toBe(search);
  });

  it('keeps visible rows above expanding details without pulling back a session scrolled out of view', () => {
    let resize: () => void;
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(element: Element) {
        if (element.hasAttribute('data-conn-tree-container')) resize = this.callback;
      }
      disconnect() {}
    });
    const props = { selectedConnectionId: null, onConnectionSelect: vi.fn() };
    const { container, rerender } = render(<ConnectionManager {...props} />);
    const tree = container.querySelector<HTMLElement>('[data-conn-tree-container]')!;
    const prod = container.querySelector(`[data-conn-node-id="${prodBoxId}"]`)!;
    const home = container.querySelector(`[data-conn-node-id="${homeBoxId}"]`)!;
    let height = 160;
    Object.defineProperty(tree, 'clientHeight', { get: () => height });
    prod.getBoundingClientRect = () => new DOMRect(0, 90 - tree.scrollTop, 200, 30);
    home.getBoundingClientRect = () => new DOMRect(0, 120 - tree.scrollTop, 200, 30);
    rerender(<ConnectionManager {...props} currentSession={prodSession} />);
    rerender(<ConnectionManager {...props} currentSession={prodSession} selectedConnectionId={homeBoxId} />);
    height = 90;
    resize!();
    expect(tree.scrollTop).toBe(60);

    tree.scrollTop = 160;
    height = 75;
    resize!();
    expect(tree.scrollTop).toBe(160);
  });
});

describe('ConnectionManager folder forms', () => {
  beforeEach(seedStorage);
  afterEach(cleanup);

  it.each(['create', 'rename'] as const)('waits for explicit submission when composing a folder name to %s', async (action) => {
    mount();
    if (action === 'create') {
      fireEvent.click(screen.getByRole('button', { name: 'New Folder' }));
    } else {
      fireEvent.contextMenu(screen.getByRole('button', { name: 'Personal' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename Folder' }));
    }
    const dialog = within(await screen.findByRole('dialog'));
    const input = dialog.getByRole('textbox', { name: 'Folder Name' });
    fireEvent.change(input, { target: { value: '项目' } });

    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13, isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229, isComposing: false });
    expect(ConnectionStorageManager.getFolders().some(({ name }) => name === '项目')).toBe(false);
    expect(dialog.getByRole('textbox', { name: 'Folder Name' })).toBe(input);

    fireEvent.click(dialog.getByRole('button', { name: action === 'create' ? 'Create' : 'Rename' }));
    expect(ConnectionStorageManager.getFolders().some(({ name }) => name === '项目')).toBe(true);
    expect(ConnectionStorageManager.getFolders().some(({ name }) => name === 'Personal')).toBe(action === 'create');
  });
});
