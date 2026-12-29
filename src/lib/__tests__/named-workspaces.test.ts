import { afterEach, describe, expect, it } from 'vitest';
import {
  captureWorkspace, readWorkspaces, resolveWorkspace, saveWorkspaces,
  WORKSPACES_KEY, workspaceTabs, type NamedWorkspace,
} from '../named-workspaces';
import { createDefaultState, terminalGroupReducer } from '../terminal-group-reducer';
import type { TerminalGroupState, TerminalTab } from '../terminal-group-types';

const catalog = {
  connections: [
    { id: 'server', protocol: 'SSH', host: 'example.test', port: 22, username: 'alice', name: 'Build', password: 'v1:secret' },
    { id: 'files', protocol: 'SFTP', host: 'files.test', port: 22, username: 'bob', name: 'Transfer' },
    { id: 'desktop', protocol: 'RDP', host: 'rdp.test', port: 3389, username: 'dev', name: 'Desktop' },
  ],
  boards: [{ id: 'overview', name: 'Overview' }],
};

function tab(id: string, more: Partial<TerminalTab> = {}): TerminalTab {
  return { id, name: 'Transient', connectionStatus: 'connected', reconnectCount: 5, hasUnreadOutput: true, ...more };
}

function setup() {
  let state = createDefaultState();
  const add = (groupId: string, item: TerminalTab) => {
    state = terminalGroupReducer(state, { type: 'ADD_TAB', groupId, tab: item });
  };
  add('1', tab('server'));
  add('1', tab('unsaved'));
  add('1', tab('temporary-session', { originalConnectionId: 'server', protocol: 'SSH' }));
  state = terminalGroupReducer(state, { type: 'SPLIT_GROUP', groupId: '1', direction: 'down' });
  state = terminalGroupReducer(state, { type: 'UPDATE_GRID_SIZES', path: [], sizes: [40, 60] });
  add('2', tab('files', { tabType: 'file-browser', protocol: 'SFTP' }));
  add('2', tab('desktop', { tabType: 'desktop', protocol: 'RDP' }));
  add('2', tab('shell', { tabType: 'local-terminal' }));
  state = terminalGroupReducer(state, { type: 'SPLIT_GROUP', groupId: '2', direction: 'left' });
  add('3', tab('dashboard:overview', { tabType: 'dashboard', dashboardId: 'overview' }));
  add('3', tab('editor:secret', { tabType: 'editor', editorFilePath: '/private/file' }));
  return state;
}

function snapshot(state: TerminalGroupState): NamedWorkspace {
  return { id: 'ws', name: 'Release', layout: captureWorkspace(state, catalog)! };
}

afterEach(() => localStorage.clear());

describe('named workspace snapshots', () => {
  it('keeps only references, order, split geometry and focus across a restart', () => {
    const workspace = snapshot(setup());
    saveWorkspaces([workspace]);
    const data = localStorage.getItem(WORKSPACES_KEY)!;
    expect(data).not.toMatch(/Transient|temporary-session|\.test|alice|secret|password|host|unsaved|private|hasUnreadOutput/i);
    expect(readWorkspaces()).toEqual([workspace]);
    expect(workspace.layout).toMatchObject({
      direction: 'vertical', sizes: [40, 60],
      children: [
        { active: 1, tabs: [{ id: 'server' }, { id: 'server' }] },
        { direction: 'horizontal', children: [
          { focused: true, active: 0, tabs: [{ kind: 'dashboard', id: 'overview' }] },
          { active: 2, tabs: [{ id: 'files' }, { id: 'desktop' }, { kind: 'local' }] },
        ] },
      ],
    });
  });

  it('rebuilds fresh runtime tabs with current profile settings, respecting dashboard singletons', () => {
    const state = createDefaultState();
    const workspace = snapshot(setup());
    const updated = { ...catalog, connections: catalog.connections.map(item => ({ ...item, host: 'current.test', name: 'Current' })) };
    const { layout, skipped } = resolveWorkspace(workspace, updated, state);
    expect(skipped).toBe(0);
    const next = terminalGroupReducer(state, { type: 'OPEN_WORKSPACE', layout: layout! });
    const tabs = workspaceTabs(layout!);
    expect(tabs).toHaveLength(6);
    expect(new Set(tabs.map(t => t.id)).size).toBe(6);
    expect(tabs[0]).toMatchObject({ originalConnectionId: 'server', name: 'Current', host: 'current.test', reconnectCount: 0, connectionStatus: 'pending' });
    expect(tabs[0].id).not.toBe('server');
    expect(tabs[0]).not.toHaveProperty('password');
    expect(tabs[0]).not.toHaveProperty('hasUnreadOutput');
    expect(tabs.map(t => t.tabType)).toEqual(['terminal', 'terminal', 'dashboard', 'file-browser', 'desktop', 'local-terminal']);
    expect(next.gridLayout).toMatchObject({ direction: 'vertical', sizes: [40, 60] });
    expect(next.groups[next.activeGroupId].activeTabId).toBe('dashboard:overview');
    expect(next.groups[next.tabToGroupMap[tabs[0].id]].activeTabId).toBe(tabs[1].id);
    for (const item of tabs) expect(next.groups[next.tabToGroupMap[item.id]].tabs).toContain(item);
    const again = resolveWorkspace(workspace, catalog, next);
    expect(again.existingBoard).toBe('dashboard:overview');
    expect(workspaceTabs(again.layout!).every(t => !next.tabToGroupMap[t.id])).toBe(true);
  });

  it('retains unsaved editors and existing live sessions when appending a workspace', () => {
    const state = setup();
    const { layout } = resolveWorkspace(snapshot(state), catalog, state);
    const next = terminalGroupReducer(state, { type: 'OPEN_WORKSPACE', layout: layout! });
    expect(next.gridLayout).toMatchObject({ direction: 'horizontal', children: [state.gridLayout, { direction: 'vertical' }] });
    expect(next.groups['1']).toBe(state.groups['1']);
    expect(next.groups['3']).toBe(state.groups['3']);
    expect(next.tabToGroupMap['editor:secret']).toBe('3');
    expect(next.nextGroupId).toBe(6);
    expect(terminalGroupReducer(next, { type: 'OPEN_WORKSPACE', layout: layout! })).toBe(next);
  });

  it('skips deleted or changed protocols, collapses empty panes and rejects an empty capture', () => {
    const state = createDefaultState();
    const workspace = snapshot(setup());
    const { layout, skipped } = resolveWorkspace(workspace, {
      connections: [{ ...catalog.connections[0], protocol: 'Telnet' }, { ...catalog.connections[1], protocol: 'WEB' }],
      boards: [],
    }, state);
    expect(skipped).toBe(5);
    expect(layout).toMatchObject({ type: 'leaf', active: 0, tabs: [{ tabType: 'local-terminal' }] });
    expect(captureWorkspace(state, catalog)).toBeUndefined();
  });

  it.each(['{', '{"version":99}', '{"version":1,"workspaces":[{"layout":null}]}'])('does not replace a broken or newer store', raw => {
    localStorage.setItem(WORKSPACES_KEY, raw);
    expect(readWorkspaces).toThrow();
    expect(localStorage.getItem(WORKSPACES_KEY)).toBe(raw);
  });

  it('refuses to write duplicate IDs or secrets attached to a reference', () => {
    const item = snapshot(setup());
    saveWorkspaces([item]);
    expect(() => saveWorkspaces([item, item])).toThrow();
    const [ref] = workspaceTabs(item.layout);
    Object.assign(ref, { password: 'should-never-be-saved' });
    expect(() => saveWorkspaces([item])).toThrow();
    expect(readWorkspaces()).toEqual([snapshot(setup())]);
  });

  it('preserves unknown icon IDs and rejects invalid icon data without replacing the store', () => {
    const item = { ...snapshot(setup()), icon: 'future-icon' };
    saveWorkspaces([item]);
    expect(readWorkspaces()).toEqual([item]);
    const invalid = { ...item };
    Object.assign(invalid, { icon: 42 });
    expect(() => saveWorkspaces([invalid])).toThrow();
    expect(readWorkspaces()).toEqual([item]);
  });

  it('rejects invalid split geometry, references and selected indices before rendering', () => {
    const item = snapshot(setup());
    for (const bad of [
      { ...item.layout, sizes: [-1, 101] },
      { ...item.layout, sizes: [75, 75] },
      { type: 'leaf', active: 0, focused: true, tabs: [{ kind: 'connection', id: 'server', protocol: 'WEB' }] },
      { type: 'leaf', active: 1, focused: true, tabs: [{ kind: 'local' }] },
    ]) {
      localStorage.setItem(WORKSPACES_KEY, JSON.stringify({ version: 1, workspaces: [{ ...item, layout: bad }] }));
      expect(readWorkspaces).toThrow();
    }
  });
});
