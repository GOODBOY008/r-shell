import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalBroadcastDialog } from '@/components/terminal/terminal-broadcast-dialog';
import { registerBroadcastTarget, sendBroadcast } from '@/lib/terminal-broadcast';
import type { TerminalTab } from '@/lib/terminal-group-types';
import { notify } from '@/lib/notifications';

vi.mock('@/lib/notifications', () => ({ notify: { error: vi.fn(), success: vi.fn() } }));

const unmountTargets: (() => void)[] = [];
function connect(id: string, endpoint?: string, tmuxSession?: string) {
  const target = { id, endpoint, tmuxSession, ready: vi.fn(() => true), send: vi.fn(() => true) };
  unmountTargets.push(registerBroadcastTarget(target));
  return target;
}

function setup(order = ['a', 'b'], tmuxSession?: string) {
  const first = connect('duplicate-1', undefined, tmuxSession);
  const second = connect('duplicate-2', 'SSH admin@[2001:db8::3]:2222', tmuxSession);
  const local = connect('local');
  const editor = connect('editor');
  const pending = connect('pending');
  const tab: TerminalTab = {
    id: first.id, originalConnectionId: 'saved', name: 'Prod', username: 'ops', host: 'example.com',
    reconnectCount: 0, connectionStatus: 'connected',
  };
  const groups = {
    a: { id: 'a', tabs: [tab, { ...tab, id: editor.id, tabType: 'editor' as const }], activeTabId: editor.id },
    b: { id: 'b', tabs: [
      { ...tab, id: second.id },
      { ...tab, id: local.id, name: 'bash', tabType: 'local-terminal' as const },
      { ...tab, id: pending.id, connectionStatus: 'pending' as const },
    ], activeTabId: second.id },
  };
  const onClose = vi.fn();
  render(<TerminalBroadcastDialog groups={groups} onClose={onClose}
    gridLayout={{ type: 'branch', direction: 'horizontal', sizes: [50, 50],
      children: order.map(groupId => ({ type: 'leaf', groupId })) }} />);
  return { first, second, local, editor, pending, onClose };
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const type = (value: string) => fireEvent.change(screen.getByRole('textbox'), { target: { value } });

afterEach(() => {
  cleanup();
  unmountTargets.splice(0).forEach(unregister => unregister());
  vi.clearAllMocks();
});

describe('broadcast input', () => {
  it('follows visual split order and uses the live endpoint after a profile edit', () => {
    // The newer split was inserted on the left. Its restored tab still says
    // ops@example.com but the latest successful login used another endpoint.
    const { first, second } = setup(['b', 'a']);
    fireEvent.click(screen.getByRole('checkbox', { name: /Group 1 · Tab 1/ }));
    type('pwd');
    click('Review targets');
    expect(screen.getByText('SSH admin@[2001:db8::3]:2222')).toBeTruthy();
    expect(screen.queryByText('SSH ops@example.com')).toBeNull();
    click('Confirm and send');
    expect(second.send).toHaveBeenCalledExactlyOnceWith('pwd', false);
    expect(first.send).not.toHaveBeenCalled();
  });

  it('prevents a single tmux command from being executed twice, including on Select All', () => {
    const { first: one, second: two, local } = setup(['a', 'b'], 'shared');
    click('Select All');
    type('pwd');
    expect(screen.getByRole('alert').textContent).toContain('tmux');
    expect(screen.getAllByText('Shared tmux session')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Review targets' }).hasAttribute('disabled')).toBe(true);
    expect(sendBroadcast([one, two, local], 'pwd', true)).toBeNull();
    for (const target of [one, two, local]) expect(target.send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', { name: /Group 2 · Tab 1/ }));
    expect(screen.queryByRole('alert')).toBeNull();
    click('Review targets');
    click('Confirm and send');
    expect(one.send).toHaveBeenCalledOnce();
    expect(two.send).not.toHaveBeenCalled();
    expect(local.send).toHaveBeenCalledOnce();
  });

  it('reviews exact runtime tabs across groups and never mirrors typing or Enter', () => {
    const { first, second, local, editor, pending, onClose } = setup();
    expect(screen.getAllByRole('checkbox')).toHaveLength(4);
    expect(screen.getByRole('button', { name: 'Review targets' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /Prod.*Group 1/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /bash/ }));
    type('echo 你好\npwd\n');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    click('Review targets');
    expect(screen.getByText('SSH ops@example.com')).toBeTruthy();
    expect(screen.getByText(/你好↵/)).toBeTruthy();
    expect(screen.queryByText(/Group 2 · Tab 1/)).toBeNull();
    expect(first.send).not.toHaveBeenCalled();
    expect(local.send).not.toHaveBeenCalled();
    click('Back');
    type('  echo 你好');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Append Enter after pasting' }));
    click('Review targets');
    click('Confirm and send');
    for (const target of [first, local]) {
      expect(target.send).toHaveBeenCalledExactlyOnceWith('  echo 你好', true);
    }
    for (const target of [second, editor, pending]) expect(target.send).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('sends nothing on cancel or if controls would disguise the preview', () => {
    const { first, onClose } = setup();
    click('Select All');
    for (const value of ['   ', 'ok\t', 'ab\u001b[2J', 'a\u202Eb', 'a\u2028b', 'a\u2029b']) {
      type(value);
      expect(screen.getByRole('button', { name: 'Review targets' }).hasAttribute('disabled')).toBe(true);
    }
    type('hostname');
    click('Review targets');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    expect(first.send).not.toHaveBeenCalled();
  });

  it('invalidates the entire selection on a same-ID reconnect including during review', () => {
    const { first, second } = setup();
    click('Select All');
    type('pwd');
    click('Review targets');
    act(() => { connect(second.id); });
    expect(screen.queryByText('Confirm and send')).toBeNull();
    click('Choose again');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('pwd');
    expect(screen.getByRole('button', { name: 'Review targets' }).hasAttribute('disabled')).toBe(true);
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).not.toHaveBeenCalled();
  });

  it('rechecks all live handles synchronously before any write', () => {
    const { first, second } = setup();
    click('Select All');
    type('pwd');
    click('Review targets');
    second.ready.mockReturnValue(false);
    click('Confirm and send');
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/No input was sent/);
  });

  it('defaults to no Enter and reports partial delivery without replay or leaking input', () => {
    const { first, second, local, onClose } = setup();
    second.send.mockImplementation(() => { throw new Error('offline'); });
    local.send.mockReturnValue(false);
    click('Select All');
    type('echo private');
    click('Review targets');
    click('Confirm and send');
    expect(first.send).toHaveBeenCalledExactlyOnceWith('echo private', false);
    expect(notify.error).toHaveBeenCalledWith(expect.stringMatching(/Group 2 · Tab 1.*bash/));
    expect(JSON.stringify(vi.mocked(notify.error).mock.calls)).not.toContain('private');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('does not unregister a replacement during old mount cleanup or deliver twice', () => {
    const old = connect('tab');
    const live = connect('tab');
    unmountTargets[0]();
    expect(sendBroadcast([old], 'pwd', false)).toBeNull();
    expect(sendBroadcast([live, live], 'pwd', false)).toBeNull();
    expect(sendBroadcast([live], 'pwd', false)).toEqual([]);
    expect(live.send).toHaveBeenCalledOnce();
    expect(old.send).not.toHaveBeenCalled();
  });
});
