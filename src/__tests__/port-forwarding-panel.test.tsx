import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForwardRuleList } from '../components/forward-rule-list';
import { PortForwardingPanel } from '../components/port-forwarding-panel';
import { ConnectionStorageManager as storage } from '../lib/connection-storage';
import { refreshForwards, type ForwardRule, type ForwardRun } from '../lib/port-forwarding';
import { notify } from '../lib/notifications';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));
vi.mock('../lib/notifications', () => ({ notify: { error: vi.fn() } }));

const rule: ForwardRule = {
  ruleId: 'dev', name: 'Database', kind: 'local', bindAddress: '127.0.0.1', bindPort: 15432,
  targetHost: 'db.internal', targetPort: 5432, startOnConnect: false,
};
const run: ForwardRun = {
  rule, runId: 'run-1', ownerSessionId: 'tab-1', savedConnectionId: 'gateway',
  actualPort: rule.bindPort, state: 'listening', activeStreams: 0,
};
const host = { id: 'gateway', protocol: 'SSH', host: 'example.test', port: 22, username: 'dev', name: 'Gateway' };
const session = {
  connectionId: 'tab-1', savedConnectionId: host.id,
  connectionNames: { 'tab-1': 'Gateway A', 'tab-2': 'Gateway B' },
  onActivateSession: vi.fn(),
};
let runs: ForwardRun[];
let invalidate: () => void;

const button = (name: string) => screen.getByRole('button', { name });
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = async (name: string) => { await act(async () => { fireEvent.click(button(name)); }); };
async function mount(rules: ForwardRule[] = [], props = session) {
  storage.saveConnectionWithId(host.id, { ...host, forwardRules: rules });
  const view = render(<PortForwardingPanel {...props} />);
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
  it('reads traffic and error history only for the expanded run and stops polling on collapse', async () => {
    runs = [{ ...run, lastError: 'Connection refused' }];
    await mount([rule]);
    const details = {
      bytesSent: 1536, bytesReceived: 0, uptimeSeconds: 90061,
      recentErrors: [
        { timestampMs: 1700000001000, message: 'Connection refused' },
        { timestampMs: 1700000000000, message: 'Timed out' },
      ],
    };
    const reads = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'get_forward_details');
    expect(reads()).toHaveLength(0);
    vi.useFakeTimers();
    try {
      mocks.invoke.mockResolvedValueOnce(details);
      await click('Run details');
      expect(reads()).toEqual([['get_forward_details', { runId: run.runId }]]);
      expect(screen.getByText('1.5 KiB').title).toBe('1,536 B');
      expect(screen.getByText('0 B')).toBeDefined();
      expect(screen.getByText('25:01:01')).toBeDefined();
      expect(screen.getAllByText(/Connection refused/)).toHaveLength(1);
      expect(screen.getAllByRole('listitem').map(row => row.querySelector('p')?.textContent))
        .toEqual(['Connection refused', 'Timed out']);
      mocks.invoke.mockResolvedValueOnce({ ...details, bytesReceived: 345 });
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(screen.getByText('345 B')).toBeDefined();
      await click('Run details');
      expect(screen.queryByText('345 B')).toBeNull();
      expect(screen.getByText(/Connection refused/)).toBeDefined();
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(reads()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses detail reads while the sidebar panel is hidden and resumes on visibility', async () => {
    let visible: (...changes: boolean[]) => void;
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        visible = (...changes) => callback(changes.map(isIntersecting => ({ isIntersecting })));
      }
      observe() {}
      disconnect = disconnect;
    });
    runs = [run];
    await mount([rule]);
    vi.useFakeTimers();
    try {
      await click('Run details');
      expect(mocks.invoke).not.toHaveBeenCalledWith('get_forward_details', expect.anything());
      mocks.invoke.mockRejectedValueOnce(new Error('IPC failure'));
      await act(async () => visible(true));
      expect(screen.getByText('Run details are unavailable.')).toBeDefined();
      await act(async () => visible(true, false));
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'get_forward_details')).toHaveLength(1);
      mocks.invoke.mockResolvedValueOnce({ bytesSent: 42, bytesReceived: 0, uptimeSeconds: 1, recentErrors: [] });
      await act(async () => visible(false, true));
      expect(screen.getByText('42 B')).toBeDefined();
      await click('Run details');
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('updates repeated remote cancellation errors even when the status stays unconfirmed', async () => {
    const message = 'Cancellation denied';
    runs = [{ ...run, rule: { ...rule, kind: 'remote' }, state: 'releaseUnconfirmed', lastError: message }];
    await mount([rule]);
    vi.useFakeTimers();
    try {
      const error = { timestampMs: 1700000000000, message };
      const snapshot = { bytesSent: 10, bytesReceived: 20, uptimeSeconds: 60, recentErrors: [error] };
      mocks.invoke.mockResolvedValueOnce(snapshot);
      await click('Run details');
      expect(screen.getAllByText(message)).toHaveLength(1);
      mocks.invoke.mockResolvedValueOnce({ ...snapshot, recentErrors: [{ ...error, timestampMs: error.timestampMs + 1000 }, error] });
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(screen.getAllByText(message)).toHaveLength(2);
      expect(screen.getByText('00:01:00')).toBeDefined();
      await click('Run details');
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards a late snapshot when a saved rule restarts with a new run id', async () => {
    runs = [run];
    await mount([rule]);
    let resolve: (value: unknown) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await click('Run details');
    runs = [{ ...run, runId: 'replacement' }];
    await act(async () => { invalidate(); });
    expect(button('Run details').getAttribute('aria-expanded')).toBe('false');
    mocks.invoke.mockResolvedValueOnce({ bytesSent: 0, bytesReceived: 0, uptimeSeconds: 2, recentErrors: [] });
    await click('Run details');
    await act(async () => resolve({ bytesSent: 99, bytesReceived: 20, uptimeSeconds: 10, recentErrors: [] }));
    expect(screen.queryByText('99 B')).toBeNull();
    expect(screen.getByText('00:00:02')).toBeDefined();
    expect(mocks.invoke).toHaveBeenCalledWith('get_forward_details', { runId: 'replacement' });
  });

  it('starts a temporary SOCKS listener, restores the active list on remount and stops by run id', async () => {
    const view = await mount();
    await click('New rule');
    await click('Dynamic -D');
    expect(screen.queryByLabelText('Target port')).toBeNull();
    expect((screen.getByLabelText('Listen port') as HTMLInputElement).value).toBe('1080');
    await click('Start');
    const call = mocks.invoke.mock.calls.find(([cmd]) => cmd === 'start_forward');
    expect(call?.[1]).toEqual({
      sessionId: 'tab-1', savedConnectionId: undefined,
      rule: { kind: 'dynamic', bindAddress: '127.0.0.1', bindPort: 1080, startOnConnect: false,
        ruleId: expect.any(String), name: expect.any(String) },
    });
    expect(storage.getConnection(host.id)?.forwardRules ?? []).toHaveLength(0);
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

  it('shows one saved rule with its real owner, and only lists other temporary rules in All running', async () => {
    runs = [{ ...run, ownerSessionId: 'tab-2' }, {
      ...run, runId: 'temp', savedConnectionId: undefined, ownerSessionId: 'tab-2',
      rule: { ...rule, name: 'Other service' },
    }];
    await mount([rule]);
    expect(screen.getAllByText('Database')).toHaveLength(1);
    expect(screen.queryByText('Other service')).toBeNull();
    expect(screen.queryByRole('button', { name: /Stop|Start|Edit|Delete/ })).toBeNull();
    await click('Gateway B');
    expect(session.onActivateSession).toHaveBeenCalledWith('tab-2');
    await click('All running');
    expect(screen.getByText('Other service')).toBeDefined();
  });

  it('displays the live destination until the owner stops a changed definition', async () => {
    runs = [run];
    await mount([{ ...rule, targetHost: 'changed.internal' }]);
    expect(screen.getByText('db.internal:5432')).toBeDefined();
    runs = [];
    await act(async () => { invalidate(); });
    expect(screen.getByText('changed.internal:5432')).toBeDefined();
    expect(button('Start')).toBeDefined();
  });

  it('deletes only the selected rule if another rule is added during confirmation', async () => {
    await mount([rule]);
    await click('Delete');
    const added = { ...rule, ruleId: 'newer', name: 'Added elsewhere' };
    act(() => { storage.updateConnection(host.id, { forwardRules: [rule, added] }); });
    await click('Confirm');
    expect(storage.getConnection(host.id)?.forwardRules).toEqual([added]);
  });

  it('keeps the draft available when saving fails', async () => {
    await act(async () => { render(<ForwardRuleList rules={[rule]} onChange={() => false} />); });
    await click('Edit');
    fill('Rule name (optional)', 'Do not lose');
    await click('Save');
    expect(screen.getByDisplayValue('Do not lose')).toBeDefined();
    expect(notify.error).toHaveBeenCalledWith('Could not save forwarding rules.');
  });

  it('validates address, raw port values and fixed targets before any start', async () => {
    await mount();
    await click('New rule');
    fill('Listen on this computer', 'localhost');
    await click('Start');
    expect(screen.getByRole('alert').textContent).toMatch(/IPv4/);
    fill('Listen on this computer', '127.0.0.1');
    for (const value of ['0', '65536', '5555x', '2.5']) {
      fill('Listen port', value);
      fill('Target port', '22');
      await click('Start');
      expect(screen.getByRole('alert').textContent).toMatch(/65535/);
    }
    fill('Listen port', '5555');
    fill('Destination host from SSH server', '   ');
    await click('Start');
    expect(screen.getByRole('alert').textContent).toMatch(/hostname/);
    expect(mocks.invoke.mock.calls.every(([cmd]) => cmd === 'list_forwards')).toBe(true);
  });

  it('saves remote rules with explicit opt-in, then edits and deletes without starting', async () => {
    await mount();
    await click('New rule');
    await click('Remote -R');
    fill('Rule name (optional)', 'Preview');
    fill('Listen port', '18080');
    fill('Destination host from this computer', 'dev.internal');
    fill('Target port', '3000');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Save to this connection' }));
    const auto = screen.getByRole('checkbox', { name: 'Start on connect' });
    expect(auto.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(auto);
    await click('Save');
    const saved = storage.getConnection(host.id)?.forwardRules?.[0];
    expect(saved).toEqual({
      ruleId: expect.any(String), name: 'Preview', kind: 'remote', bindAddress: '127.0.0.1',
      bindPort: 18080, targetHost: 'dev.internal', targetPort: 3000, startOnConnect: true,
    });
    await click('Edit');
    fill('Target port', '3001');
    await click('Save');
    expect(storage.getConnection(host.id)?.forwardRules).toEqual([{ ...saved, targetPort: 3001 }]);
    await click('Delete');
    await click('Confirm');
    expect(storage.getConnection(host.id)?.forwardRules ?? []).toHaveLength(0);
    expect(mocks.invoke.mock.calls.every(([cmd]) => cmd === 'list_forwards')).toBe(true);
  });

  it('requires separate confirmation before manually starting a saved non-loopback rule', async () => {
    const external = { ...rule, bindAddress: '::' };
    await mount([external]);
    await click('Start');
    expect(screen.getByRole('alertdialog').textContent).toMatch(/external access/);
    expect(mocks.invoke).not.toHaveBeenCalledWith('start_forward', expect.anything());
    await click('Confirm');
    expect(mocks.invoke).toHaveBeenCalledWith('start_forward', {
      rule: external, sessionId: session.connectionId, savedConnectionId: host.id,
    });
  });

  it('keeps a listener available after a destination error and confirms closing active streams', async () => {
    runs = [{ ...run, activeStreams: 2, lastError: 'Connection refused' }];
    await mount([rule]);
    expect(screen.getByText('Listening')).toBeDefined();
    expect(screen.getByText(/Connection refused/)).toBeDefined();
    await click('Stop');
    expect(screen.getByRole('alertdialog').textContent).toMatch(/2 active connections/);
    await click('Cancel');
    expect(mocks.invoke).not.toHaveBeenCalledWith('stop_forward', expect.anything());
    await click('Stop');
    await click('Confirm');
    expect(mocks.invoke).toHaveBeenCalledWith('stop_forward', { runId: run.runId });
  });

  it('retries a failed rule in the same session and surfaces the backend conflict', async () => {
    runs = [{ ...run, state: 'failed', lastError: 'Port in use' }];
    await mount([rule]);
    expect(screen.getByText(/Port in use/)).toBeDefined();
    mocks.invoke.mockRejectedValueOnce('Port in use');
    await click('Retry');
    expect(mocks.invoke).toHaveBeenCalledWith('start_forward', { rule, sessionId: session.connectionId, savedConnectionId: host.id });
    expect(notify.error).toHaveBeenCalledWith('Could not start forwarding.', { description: 'Port in use' });
  });

  it('allows retrying remote cancellation but blocks edit and restart while release is unconfirmed', async () => {
    const remote = { ...rule, kind: 'remote' as const };
    runs = [{ ...run, rule: remote, state: 'releaseUnconfirmed' }];
    await mount([remote]);
    expect(screen.getByText('Remote release unconfirmed')).toBeDefined();
    expect(screen.queryByRole('button', { name: /Edit|Start/ })).toBeNull();
    await click('Retry stop');
    expect(mocks.invoke).toHaveBeenCalledWith('stop_forward', { runId: run.runId });
  });

  it('closes pending edits when the active SSH tab changes', async () => {
    const view = await mount([rule]);
    await click('Edit');
    expect(screen.getByRole('dialog')).toBeDefined();
    await act(async () => { view.rerender(<PortForwardingPanel {...session} connectionId="tab-2" />); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('requires explicit approval for an external binding when saving offline', async () => {
    const onChange = vi.fn();
    await act(async () => { render(<ForwardRuleList rules={[]} onChange={onChange} />); });
    await click('New rule');
    await click('Dynamic -D');
    fill('Listen on this computer', '0.0.0.0');
    expect(button('Save').hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow external access' }));
    fill('Listen on this computer', '192.0.2.2');
    expect(button('Save').hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow external access' }));
    await click('Save');
    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ bindAddress: '192.0.2.2', startOnConnect: false })]);
  });

  it('prevents an offline editor overwriting a rule that started while editing', async () => {
    const onChange = vi.fn();
    await act(async () => { render(<ForwardRuleList rules={[rule]} savedConnectionId={host.id} onChange={onChange} />); });
    await click('Edit');
    runs = [run];
    await act(async () => { invalidate(); });
    await click('Save');
    expect(onChange).not.toHaveBeenCalled();
    expect(notify.error).toHaveBeenCalledWith(expect.stringContaining('Stop the rule'));
    await click('Cancel');
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });
});

describe('Copying saved forwarding rules', () => {
  const sourceId = 'source';
  const database = { ...rule, startOnConnect: true };
  const proxy: ForwardRule = {
    ruleId: 'proxy', name: 'Browser proxy', kind: 'dynamic', bindAddress: '127.0.0.1',
    bindPort: 1080, startOnConnect: true,
  };
  const draft = { ...rule, ruleId: 'draft', name: 'Unsaved changes', bindPort: 8081 };
  const sourceSelect = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Source connection' });
  const choose = (id: string) => fireEvent.change(sourceSelect(), { target: { value: id } });
  const checkbox = (name: string) => screen.getByRole('checkbox', { name });
  const saveSource = (id: string, rules: ForwardRule[], protocol = 'SSH') => {
    storage.saveConnectionWithId(id, { ...host, protocol, name: id, forwardRules: rules });
  };

  it('adds selected definitions to a new offline draft with fresh IDs and manual startup', async () => {
    saveSource(sourceId, [database, proxy]);
    saveSource('empty', []);
    saveSource('sftp', [database], 'SFTP');
    const onChange = vi.fn<(rules: ForwardRule[]) => void>();
    render(<ForwardRuleList rules={[draft]} onChange={onChange} />);
    await click('Copy from…');
    expect(Array.from(sourceSelect().options, option => option.value).filter(Boolean)).toEqual([sourceId]);
    choose(sourceId);
    fireEvent.click(checkbox(database.name));
    fireEvent.click(checkbox(proxy.name));
    await click('Copy rules');

    expect(onChange).toHaveBeenCalledOnce();
    const [next] = onChange.mock.calls[0];
    expect(next).toEqual([
      draft,
      { ...database, ruleId: expect.any(String), startOnConnect: false },
      { ...proxy, ruleId: expect.any(String), startOnConnect: false },
    ]);
    expect(new Set([database.ruleId, proxy.ruleId, ...next.map(item => item.ruleId)]).size).toBe(5);
    expect(storage.getConnection(sourceId)?.forwardRules).toEqual([database, proxy]);
    expect(storage.getConnections()).toHaveLength(3);
    expect(mocks.invoke.mock.calls.every(([cmd]) => cmd === 'list_forwards')).toBe(true);
  });

  it('clears selections on source change and cancels without changing saved rules', async () => {
    saveSource(sourceId, [database]);
    saveSource('second', [{ ...database, name: 'Other database' }]);
    await mount([draft]);
    await click('Copy from…');
    expect(Array.from(sourceSelect().options, option => option.value)).not.toContain(host.id);
    choose(sourceId);
    fireEvent.click(checkbox(database.name));
    choose('second');
    expect(button('Copy rules').hasAttribute('disabled')).toBe(true);
    fireEvent.click(checkbox('Other database'));
    await click('Cancel');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(storage.getConnection(host.id)?.forwardRules).toEqual([draft]);
  });

  it('blocks colliding local and dynamic listens but permits a remote listen on the same port', async () => {
    const taken = { ...proxy, ruleId: 'taken', name: 'Already used', bindPort: draft.bindPort };
    const alternate = { ...database, ruleId: 'alternate', name: 'Alternative', bindPort: proxy.bindPort };
    const remote = { ...database, ruleId: 'remote', name: 'Remote database', kind: 'remote' as const, bindPort: draft.bindPort };
    saveSource(sourceId, [taken, proxy, alternate, remote]);
    const onChange = vi.fn();
    render(<ForwardRuleList rules={[draft]} onChange={onChange} />);
    await click('Copy from…');
    choose(sourceId);
    expect(checkbox(taken.name).hasAttribute('disabled')).toBe(true);
    fireEvent.click(checkbox(proxy.name));
    expect(checkbox(alternate.name).hasAttribute('disabled')).toBe(true);
    fireEvent.click(checkbox(proxy.name));
    expect(checkbox(alternate.name).hasAttribute('disabled')).toBe(false);
    fireEvent.click(checkbox(remote.name));
    await click('Copy rules');
    expect(onChange).toHaveBeenCalledWith([draft, { ...remote, ruleId: expect.any(String), startOnConnect: false }]);
  });

  it('retains the selection on save failure and retries without asking the user to select again', async () => {
    saveSource(sourceId, [database]);
    const onChange = vi.fn().mockReturnValueOnce(false);
    render(<ForwardRuleList rules={[]} onChange={onChange} />);
    await click('Copy from…');
    choose(sourceId);
    fireEvent.click(checkbox(database.name));
    await click('Copy rules');
    expect(screen.getByRole('dialog')).toBeDefined();
    expect(button('Copy rules').hasAttribute('disabled')).toBe(false);
    await click('Copy rules');
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith([{ ...database, ruleId: expect.any(String), startOnConnect: false }]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('requires approval to copy an external bind and keeps the saved copy stopped', async () => {
    const external = { ...database, bindAddress: '0.0.0.0' };
    saveSource(sourceId, [external]);
    runs = [{ ...run, ownerSessionId: 'tab-2', savedConnectionId: sourceId, rule: { ...external, targetHost: 'previous.internal' } }];
    await mount();
    await click('Copy from…');
    choose(sourceId);
    fireEvent.click(checkbox(external.name));
    expect(button('Copy rules').hasAttribute('disabled')).toBe(true);
    fireEvent.click(checkbox('Allow external access'));
    await click('Copy rules');
    expect(storage.getConnection(host.id)?.forwardRules).toEqual([
      { ...external, ruleId: expect.any(String), startOnConnect: false },
    ]);
    await click('Start');
    expect(screen.getByRole('alertdialog').textContent).toMatch(/external access/i);
    expect(mocks.invoke.mock.calls.every(([cmd]) => cmd === 'list_forwards')).toBe(true);
  });

  it('clears selections when a source changes and rechecks edits to the open destination draft', async () => {
    saveSource(sourceId, [database]);
    const onChange = vi.fn();
    const view = render(<ForwardRuleList rules={[]} onChange={onChange} />);
    await click('Copy from…');
    choose(sourceId);
    fireEvent.click(checkbox(database.name));
    act(() => { storage.updateConnection(sourceId, { forwardRules: [{ ...database, targetHost: 'new.example' }] }); });
    expect(button('Copy rules').hasAttribute('disabled')).toBe(true);
    fireEvent.click(checkbox(database.name));
    view.rerender(<ForwardRuleList rules={[{ ...draft, bindPort: database.bindPort }]} onChange={onChange} />);
    expect(button('Copy rules').hasAttribute('disabled')).toBe(true);
    await click('Cancel');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('skips malformed source records and supplies the editor default for an unnamed rule', async () => {
    const source = { ...host, id: sourceId, forwardRules: [{ ...proxy, name: '   ' }] };
    localStorage.setItem('r-shell-connections', JSON.stringify([
      null, { ...source, id: 12 }, { ...source, id: 'blank-name', name: '   ' },
      { ...source, id: 'bad-host', host: {} }, { ...source, id: 'bad-port', port: 'bad' }, source,
    ]));
    const onChange = vi.fn();
    render(<ForwardRuleList rules={[]} onChange={onChange} />);
    await click('Copy from…');
    expect(Array.from(sourceSelect().options, option => option.value).filter(Boolean)).toEqual([sourceId]);
    choose(sourceId);
    fireEvent.click(checkbox('SOCKS 1080'));
    await click('Copy rules');
    expect(onChange).toHaveBeenCalledWith([
      { ...proxy, ruleId: expect.any(String), name: 'SOCKS 1080', startOnConnect: false },
    ]);
  });

  it('omits copying into an unsaved live session', async () => {
    saveSource(sourceId, [database]);
    await act(async () => { render(<PortForwardingPanel {...session} savedConnectionId={null} />); });
    expect(screen.queryByRole('button', { name: 'Copy from…' })).toBeNull();
  });
});
