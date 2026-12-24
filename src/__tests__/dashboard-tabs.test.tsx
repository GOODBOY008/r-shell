import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DashboardSidebar } from '../components/dashboard-sidebar';
import { DashboardTabIcon } from '../components/dashboard-tab-status';
import { DashboardProvider } from '../lib/dashboard-context';
import { useDashboards } from '../lib/use-dashboards';
import { TerminalGroupProvider, useTerminalGroups } from '../lib/terminal-group-context';
import { dashboardTabId, loadDashboardStore, newDashboard, saveDashboard } from '../lib/dashboard-config';
import { createDefaultState, deserialize, loadState, saveState, serialize } from '../lib/terminal-group-serializer';
import { isSshTerminalTab } from '../lib/session-health';
import { DashboardRuntime } from '../lib/dashboard-runtime';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));
beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });
const wrapper = ({ children }: { children: React.ReactNode }) => <TerminalGroupProvider><DashboardProvider>{children}</DashboardProvider></TerminalGroupProvider>;
describe('dashboard workspace tabs', () => {
  it('previews icon edits locally and updates the sidebar and open tab only after saving', async () => {
    const board = newDashboard('Fleet');
    saveDashboard(board);
    const ui = <><DashboardSidebar /><div data-testid="tab-icon"><DashboardTabIcon id={board.id} /></div></>;
    const first = render(ui, { wrapper });
    fireEvent.click(screen.getByTitle('Fleet'));
    const chooseDatabase = async () => {
      fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Fleet' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Change icon' }));
      fireEvent.click(screen.getByRole('radio', { name: 'Database' }));
    };
    const checkIcons = (selector: string) => {
      expect(screen.getByTitle('Fleet').querySelector(selector)).toBeTruthy();
      expect(screen.getByTestId('tab-icon').querySelector(selector)).toBeTruthy();
    };
    await chooseDatabase();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(loadDashboardStore().dashboards).toEqual([board]);
    checkIcons('.lucide-layout-dashboard');
    await chooseDatabase();
    act(() => saveDashboard({ ...board, paused: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(loadDashboardStore().dashboards).toEqual([{ ...board, paused: true, icon: 'database' }]);
    checkIcons('.lucide-database');
    first.unmount();
    render(ui, { wrapper });
    checkIcons('.lucide-database');
  });

  it('falls back to the default icon without changing unknown icon IDs', () => {
    const board = { ...newDashboard('Future'), icon: 'constructor' };
    saveDashboard(board);
    const { container } = render(<DashboardTabIcon id={board.id} />, { wrapper });
    expect(container.querySelector('.lucide-layout-dashboard')).toBeTruthy();
    expect(loadDashboardStore().dashboards).toEqual([board]);
  });
  it('does not reconcile or rebroadcast dashboards when an unrelated terminal is renamed', () => {
    const configure = vi.spyOn(DashboardRuntime.prototype, 'configure');
    const board = newDashboard('Fleet'); saveDashboard(board);
    const { result } = renderHook(() => ({ ...useTerminalGroups(), dashboard: useDashboards() }), { wrapper });
    act(() => result.current.dashboard.openBoard(board));
    act(() => result.current.dispatch({ type: 'ADD_TAB', groupId: result.current.state.activeGroupId, tab: { id: 'other', name: 'Terminal', connectionStatus: 'disconnected', reconnectCount: 0 } }));
    configure.mockClear(); const context = result.current.dashboard;
    act(() => result.current.dispatch({ type: 'UPDATE_TAB_NAME', tabId: 'other', name: 'Renamed terminal' }));
    expect(configure).not.toHaveBeenCalled(); expect(result.current.dashboard).toBe(context);
  });
  it('removes foreground demand when the webview becomes hidden and restores it on return', () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const configure = vi.spyOn(DashboardRuntime.prototype, 'configure');
    const board = newDashboard('Fleet'); saveDashboard(board);
    const { result } = renderHook(() => useDashboards(), { wrapper });
    act(() => result.current.openBoard(board));
    expect(configure.mock.calls.at(-1)?.[3]).toEqual([board.id]);
    hidden.mockReturnValue(true); act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(configure.mock.calls.at(-1)?.[3]).toEqual([]); expect(result.current.foreground).toBe(false);
    hidden.mockReturnValue(false); act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(configure.mock.calls.at(-1)?.[3]).toEqual([board.id]);
  });
  it('deduplicates open requests, tracks renames, and never becomes an active terminal connection', () => {
    const board = newDashboard('Fleet'); saveDashboard(board);
    const { result } = renderHook(() => ({ ...useTerminalGroups(), dashboard: useDashboards() }), { wrapper });
    act(() => result.current.dashboard.openBoard(board));
    act(() => result.current.dashboard.openBoard(board));
    expect(Object.values(result.current.state.groups).flatMap(group => group.tabs)).toHaveLength(1);
    expect(result.current.activeTab?.id).toBe(dashboardTabId(board.id)); expect(result.current.activeConnection).toBeNull();
    expect(isSshTerminalTab(result.current.activeTab!)).toBe(false);
    act(() => saveDashboard({ ...board, name: 'Renamed' }));
    expect(result.current.activeTab?.name).toBe('Renamed');
  });
  it('restores dashboard references with v2 and keeps existing v1 layouts readable', () => {
    const state = createDefaultState(); const id = state.activeGroupId;
    state.groups[id].tabs = [{ id: 'dashboard:saved', dashboardId: 'saved', name: 'Fleet', tabType: 'dashboard', connectionStatus: 'disconnected', reconnectCount: 0 }];
    state.groups[id].activeTabId = 'dashboard:saved'; state.tabToGroupMap = { 'dashboard:saved': id };
    saveState(state); expect(loadState()?.groups[id].tabs[0].dashboardId).toBe('saved');
    expect(JSON.parse(serialize(state)).version).toBe(2);
    const legacy = { version: 1, data: createDefaultState() }; expect(deserialize(JSON.stringify(legacy))).not.toBeNull();
    state.groups[id].tabs[0].dashboardId = undefined;
    expect(deserialize(serialize(state))?.groups[id].tabs).toEqual([]);
  });
});
