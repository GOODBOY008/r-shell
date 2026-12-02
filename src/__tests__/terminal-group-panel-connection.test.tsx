import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { TerminalGroupProvider, useTerminalGroups } from '../lib/terminal-group-context';
import type { TerminalTab } from '../lib/terminal-group-types';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const ssh: TerminalTab = {
  id: 'ssh-session', name: 'SSH host', connectionStatus: 'connected', reconnectCount: 0,
};

function mountGroups() {
  const { result } = renderHook(useTerminalGroups, { wrapper: TerminalGroupProvider });
  const groupId = result.current.state.activeGroupId;
  const dispatch = result.current.dispatch;
  const add = (tab: TerminalTab) => act(() => dispatch({ type: 'ADD_TAB', groupId, tab }));
  const split = () => act(() => dispatch({ type: 'SPLIT_GROUP', groupId, direction: 'right' }));
  return { result, groupId, dispatch, add, split };
}

it('keeps an SSH session bound in an empty split and follows its live status', () => {
  const { result, groupId, dispatch, add, split } = mountGroups();
  add(ssh);
  split();
  expect(result.current.activeTab).toBeNull();
  expect(result.current.activeConnection?.connectionId).toBe(ssh.id);
  act(() => dispatch({ type: 'UPDATE_TAB_STATUS', tabId: ssh.id, status: 'disconnected' }));
  expect(result.current.activeConnection?.status).toBe('disconnected');
  act(() => dispatch({ type: 'REMOVE_TAB', groupId, tabId: ssh.id }));
  expect(result.current.activeConnection).toBeNull();
});

it.each([
  ['desktop', 'RDP'], ['desktop', 'VNC'], ['file-browser', 'SFTP'],
  ['file-browser', 'FTP'], ['local-terminal', undefined], ['dashboard', undefined],
] as const)('does not bind SSH panels when splitting from %s (%s)', (tabType, protocol) => {
  const { result, add, split } = mountGroups();
  add(ssh);
  add({ ...ssh, id: 'other', tabType, protocol });
  split();
  expect(result.current.activeTab).toBeNull();
  expect(result.current.activeConnection).toBeNull();
});
