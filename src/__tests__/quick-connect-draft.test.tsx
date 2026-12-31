import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { parseSshDraft } from '@/lib/quick-connect';
import { ConnectionDialog } from '@/components/connection-dialog';
import { ConnectionStorageManager } from '@/lib/connection-storage';

afterEach(() => { cleanup(); localStorage.clear(); });

it.each([
  'ssh root@server;whoami', 'ssh user@server && true', 'ssh -p 22 user@host',
  'ssh a:p@example.org', 'ssh a@host:0', 'ssh a@host:70000', 'ssh u@host\nexit',
  'ssh user@[bad]', 'ssh u@$(hostname)', 'ssh u@host/path', 'ssh u@host:22 -v',
])('rejects anything outside the SSH destination grammar (%s)', input => {
  expect(parseSshDraft(input)).toBeUndefined();
});

it('accepts DNS and bracketed IPv6 destinations', () => {
  expect(parseSshDraft('ssh me@node.test')).toEqual({ username: 'me', host: 'node.test', port: 22 });
  expect(parseSshDraft('ssh me@[::1]:2201')).toEqual({ username: 'me', host: '::1', port: 2201 });
});

it('creates a fresh profile without opening a session or adding a recent entry', async () => {
  const connect = vi.fn();
  const close = vi.fn();
  render(<ConnectionDialog open sshDraft={parseSshDraft('ssh dev@build.test:2224')}
    onOpenChange={close} onConnect={connect} />);
  expect(screen.getByLabelText('Host')).toHaveProperty('value', 'build.test');
  expect(screen.getByLabelText('Username')).toHaveProperty('value', 'dev');
  expect(connect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(connect).not.toHaveBeenCalled();
  expect(ConnectionStorageManager.getConnections()).toContainEqual(expect.objectContaining({
    host: 'build.test', username: 'dev', port: 2224, protocol: 'SSH',
  }));
  expect(ConnectionStorageManager.getRecentConnections()).toHaveLength(0);
});
