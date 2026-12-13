import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortForwardingPanel } from '../components/port-forwarding-panel';
import { refreshForwards, type ForwardRule, type ForwardRun } from '../lib/port-forwarding';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));
vi.mock('../lib/notifications', () => ({ notify: { error: vi.fn() } }));

const rule: ForwardRule = {
  ruleId: 'dev', name: 'SOCKS', kind: 'dynamic', bindAddress: '127.0.0.1', bindPort: 1080, startOnConnect: false,
};
const run: ForwardRun = {
  rule, runId: 'run-1', ownerSessionId: 'tab-1', savedConnectionId: 'gateway',
  actualPort: rule.bindPort, state: 'listening', activeStreams: 0,
};
const session = {
  connectionId: 'tab-1',
  connectionNames: { 'tab-1': 'Gateway A', 'tab-2': 'Gateway B' },
  onActivateSession: vi.fn(),
};
let runs: ForwardRun[];
let invalidate: () => void;

const button = (name: string) => screen.getByRole('button', { name });
const click = async (name: string) => { await act(async () => { fireEvent.click(button(name)); }); };
async function mount() {
  const view = render(<PortForwardingPanel {...session} />);
  await act(async () => { await refreshForwards(); });
  return view;
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  localStorage.clear();
  runs = [];
  mocks.invoke.mockImplementation(async (cmd: string) => cmd === 'list_forwards' ? runs : undefined);
  mocks.listen.mockImplementation(async (_event, callback) => {
    invalidate = callback;
    return () => {};
  });
  await refreshForwards();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('PortForwardingPanel', () => {
  it('starts a temporary SOCKS listener, restores the active list on remount and stops by run id', async () => {
    const view = await mount();
    await click('New rule');
    expect(button('Dynamic -D').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByLabelText('Target port')).toBeNull();
    expect((screen.getByLabelText('Listen port') as HTMLInputElement).value).toBe('1080');
    await click('Start');
    const call = mocks.invoke.mock.calls.find(([cmd]) => cmd === 'start_forward');
    expect(call?.[1]).toEqual({
      sessionId: 'tab-1', savedConnectionId: undefined,
      rule: { kind: 'dynamic', bindAddress: '127.0.0.1', bindPort: 1080, startOnConnect: false,
        ruleId: expect.any(String), name: expect.any(String) },
    });
    runs = [{ ...run, rule: call![1].rule, savedConnectionId: undefined, actualPort: 1080 }];
    await act(async () => { invalidate(); });
    expect(screen.getByText('127.0.0.1:1080')).toBeDefined();
    view.unmount();
    await mount();
    expect(screen.getByText('This session only')).toBeDefined();
    await click('Stop');
    expect(mocks.invoke).toHaveBeenCalledWith('stop_forward', { runId: 'run-1' });
  });

  it('shows every active session without an SSH tab but disables creating rules', async () => {
    runs = [run, { ...run, runId: 'run-2', ownerSessionId: 'other' }];
    render(<PortForwardingPanel {...session} connectionId={null} />);
    await act(async () => { await refreshForwards(); });
    expect(button('New rule').hasAttribute('disabled')).toBe(true);
    expect(button('Gateway A')).toBeDefined();
    expect(button('other')).toBeDefined();
  });

});
