import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { ConnectionManager } from '../components/connection-manager';
import { MenuBar } from '../components/menu-bar';
import { WelcomeScreen } from '../components/welcome-screen';
import { quickConnectConnection } from '../lib/app-events';
import { ConnectionStorageManager } from '../lib/connection-storage';
import { notify } from '../lib/notifications';
import { webConnectionFields } from '../lib/web-connection';

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));
vi.mock('@/lib/notifications', () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/layout-context', () => ({
  useLayout: () => ({ layout: { leftSidebarVisible: true }, toggleLeftSidebar: vi.fn() }),
}));
vi.mock('@/lib/app-events', () => ({ quickConnectConnection: vi.fn() }));

const origin = 'https://pve1.lan:8006';
const site = {
  id: 'pve', name: 'Proxmox', folder: 'All Connections', tags: ['cluster'], favorite: true,
  createdAt: '2026-01-01T00:00:00Z', lastConnected: '2026-01-02T00:00:00Z',
  ...webConnectionFields(`${origin}/nodes?tab=summary#vm`),
};

function renderTree() {
  const onConnectionSelect = vi.fn();
  const onConnectionConnect = vi.fn();
  const onQuickConnect = vi.fn();
  render(<ConnectionManager
    selectedConnectionId={site.id}
    activeConnections={new Set()}
    onConnectionSelect={onConnectionSelect}
    onConnectionConnect={onConnectionConnect}
    recentConnections={[{ ...site, webOrigin: origin }]}
    onQuickConnect={onQuickConnect}
  />);
  return {
    row: screen.getByRole('button', { name: site.name }),
    onConnectionSelect, onConnectionConnect, onQuickConnect,
  };
}

describe('Web connection navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    localStorage.setItem('r-shell-connections', JSON.stringify([site]));
    ConnectionStorageManager.initialize();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('shows and searches by site and tags without exposing the full address', () => {
    const { row } = renderTree();
    expect(row.title).toBe(`Proxmox · ${origin}`);
    expect(within(row).getByText(origin)).toBeTruthy();
    expect(row.querySelector('.lucide-globe')).toBeTruthy();
    expect(row.querySelector('.lucide-star')).toBeTruthy();
    expect(screen.getByText('Last opened')).toBeTruthy();
    expect(screen.getByText('Direct (system browser)')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/@pve1|nodes|tab=summary|#vm/);

    const search = screen.getByRole('searchbox');
    for (const query of ['CLUSTER', 'pve1.lan:8006', 'web']) {
      fireEvent.change(search, { target: { value: query } });
      expect(screen.getByRole('button', { name: site.name })).toBeTruthy();
    }
    fireEvent.change(search, { target: { value: 'tab=summary' } });
    expect(screen.queryByRole('button', { name: site.name })).toBeNull();
  });

  it('selects passively and dispatches each explicit open just once', () => {
    const { row, onConnectionSelect, onConnectionConnect } = renderTree();
    fireEvent.click(row);
    expect(onConnectionSelect).toHaveBeenCalledOnce();
    expect(onConnectionConnect).not.toHaveBeenCalled();
    fireEvent.doubleClick(row);
    expect(onConnectionConnect).toHaveBeenCalledOnce();
    fireEvent.keyDown(row, { key: 'Enter' });
    fireEvent.keyDown(row, { key: 'Enter', repeat: true });
    expect(onConnectionConnect).toHaveBeenCalledTimes(2);
    const open = screen.getByRole('button', { name: 'Open Proxmox in browser' });
    fireEvent.click(open, { detail: 1 });
    fireEvent.click(open, { detail: 2 });
    fireEvent.doubleClick(open);
    expect(onConnectionConnect).toHaveBeenCalledTimes(3);
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByText('Open in browser'));
    expect(onConnectionConnect).toHaveBeenCalledTimes(4);
    expect(onConnectionConnect).toHaveBeenCalledWith(expect.objectContaining({ id: site.id }));
    expect(onConnectionConnect.mock.calls[0][0]).not.toHaveProperty('web');
  });

  it('copies the latest full URL on request and refuses to copy deleted entries', async () => {
    const { row, onConnectionConnect } = renderTree();
    fireEvent.contextMenu(row);
    const updated = 'https://[::1]:8006/new?view=nodes#vm';
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...site, ...webConnectionFields(updated) }]));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy URL' }));
    expect(writeText).toHaveBeenCalledWith(updated);
    await waitFor(() => expect(notify.success).toHaveBeenCalledWith('URL copied to clipboard'));
    localStorage.removeItem('r-shell-connections');
    fireEvent.click(screen.getByRole('button', { name: 'Copy URL' }));
    expect(notify.error).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledOnce();
    expect(onConnectionConnect).not.toHaveBeenCalled();
  });

  it('does not copy a destination that contains unsupported route options', () => {
    renderTree();
    const web = { ...site.web, route: { kind: 'direct', via: 'unknown' } };
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...site, web }]));
    fireEvent.click(screen.getByRole('button', { name: 'Copy URL' }));
    expect(writeText).not.toHaveBeenCalled();
    expect(notify.error).toHaveBeenCalledOnce();
  });

  it('keeps clipboard failures free of URL details', async () => {
    vi.mocked(writeText).mockRejectedValueOnce(new Error(site.web.url));
    renderTree();
    fireEvent.click(screen.getByRole('button', { name: 'Copy URL' }));
    await waitFor(() => expect(notify.error).toHaveBeenCalledWith('Could not copy URL'));
    expect(notify.success).not.toHaveBeenCalled();
  });

  it('duplicates the website, leaving its open history behind', () => {
    const { row } = renderTree();
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByText('Duplicate Connection'));
    const copy = ConnectionStorageManager.getConnections().find(c => c.id !== site.id);
    expect(copy).toMatchObject({ name: 'Proxmox (Copy)', web: site.web, favorite: true, tags: site.tags });
    expect(copy?.lastConnected).toBeUndefined();
  });

  it('shows a site in Quick Connect and dispatches by ID', () => {
    const { onQuickConnect } = renderTree();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Quick Connect' }), { button: 0, ctrlKey: false });
    const item = screen.getByRole('menuitem', { name: /Proxmox/ });
    expect(within(item).getByText(origin)).toBeTruthy();
    fireEvent.click(item);
    expect(onQuickConnect).toHaveBeenCalledWith(site.id);
  });

  it('dispatches one quick-connect event for a double click in welcome recents', () => {
    render(<WelcomeScreen onNewConnection={vi.fn()} onOpenSettings={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'Open Proxmox in browser' });
    expect(within(button).getByText(origin)).toBeTruthy();
    expect(button.textContent).not.toMatch(/@pve1|tab=summary/);
    expect(quickConnectConnection).not.toHaveBeenCalled();
    fireEvent.click(button, { detail: 1 });
    fireEvent.click(button, { detail: 2 });
    expect(quickConnectConnection).toHaveBeenCalledOnce();
    expect(quickConnectConnection).toHaveBeenCalledWith(site.id);
  });

  it('refreshes menu recents after a local change and passes only display fields', async () => {
    const onSelect = vi.fn();
    localStorage.removeItem('r-shell-connections');
    render(<MenuBar onRecentConnectionSelect={onSelect} />);
    localStorage.setItem('r-shell-connections', JSON.stringify([site]));
    fireEvent(window, new Event('rshell-connections-changed'));
    fireEvent.pointerDown(screen.getByRole('button', { name: 'File' }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole('menuitem', { name: /Recent Connections/ }));
    const item = await screen.findByRole('menuitem', { name: /Proxmox/ });
    expect(item.textContent).toContain(origin);
    expect(item.textContent).not.toMatch(/@pve1|tab=summary/);
    fireEvent.click(item);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: site.id, webOrigin: origin }));
    expect(onSelect.mock.calls[0][0]).not.toHaveProperty('web');
  });
});
