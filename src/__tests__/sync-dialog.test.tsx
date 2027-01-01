import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncDialog } from '../components/sync-dialog';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', async () => {
  const { ChannelStub } = await import('./helpers/tauri-channel-stub');
  return { invoke: mocks.invoke, Channel: ChannelStub };
});
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock('../components/ui/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('../components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('../components/ui/select', () => ({
  Select: ({ children, value, onValueChange }: { children: React.ReactNode; value: string; onValueChange: (value: string) => void }) => (
    <div>
      {value.includes('-to-')
        ? <button onClick={() => onValueChange('remote-to-local')}>Set remote to local</button>
        : <button onClick={() => onValueChange('size')}>Set size only</button>}
      {children}
    </div>
  ),
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
}));

const props = {
  open: true,
  onOpenChange: vi.fn(),
  connectionId: 'conn-1',
  localPath: 'C:/Downloads/release',
  remotePath: '/srv/release',
  onLoadLocalDir: vi.fn(async () => []),
  onLoadRemoteDir: vi.fn(async () => []),
  onCreateRemoteDir: vi.fn(),
  onDeleteRemoteItem: vi.fn(),
  onSyncComplete: vi.fn(),
};
const file = (relative_path: string, size = 12) => ({
  relative_path, name: relative_path.split('/').pop()!, size, modified: null, file_type: 'File' as const, permissions: null,
});
const dir = (path: string) => ({ ...file(path, 4096), file_type: 'Directory' as const });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

describe('SyncDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_local_files_recursive') return [file('nested/report.txt', 1)];
      if (command === 'list_remote_files_recursive') return [file('nested/report.txt')];
      return { success: true };
    });
  });

  afterEach(cleanup);

  it('does not call directories identical when keeping remote-only files', async () => {
    mocks.invoke.mockImplementation(async (command: string) =>
      command === 'list_local_files_recursive' ? [file('shared')] : [file('shared'), file('only-remote.txt')]);
    render(<SyncDialog {...props} />);
    click('Compare');
    expect(await screen.findByText('Only on remote · kept (1)')).toBeTruthy();
    expect(screen.getByText('only-remote.txt')).toBeTruthy();
    expect(screen.getByText('No changes needed in this direction')).toBeTruthy();
    expect(screen.getByText('0 B total')).toBeTruthy();
    expect(screen.queryByText(/All files are identical/)).toBeNull();
    click('Select all');
    expect(screen.getByRole('button', { name: 'Sync (0 items)' })).toHaveProperty('disabled', true);
    expect(props.onDeleteRemoteItem).not.toHaveBeenCalled();
  });

  it('keeps the remote relative path separate from the local root', async () => {
    render(<SyncDialog {...props} />);
    click('Set remote to local');
    click('Compare');
    fireEvent.click(await screen.findByRole('button', { name: 'Sync (1 items)' }));

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('download_remote_file_confined', {
        connectionId: 'conn-1',
        remoteRoot: '/srv/release',
        destinationRoot: 'C:/Downloads/release',
        remoteRelativePath: 'nested/report.txt',
        destinationRelativePath: 'nested/report.txt',
        transferId: expect.anything(),
        onProgress: expect.anything(),
      });
    });
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'download_remote_file')).toBe(false);
  });

  it('creates missing local directories before confined downloads, including empty and hidden entries', async () => {
    mocks.invoke.mockResolvedValueOnce([file('local.txt')]).mockResolvedValueOnce([
      file('nested/.env', 0), dir('nested/empty'), dir('nested'), file('skip.log'),
    ]);
    render(<SyncDialog {...props} />);
    fireEvent.change(screen.getByLabelText('Exclude'), { target: { value: '*.log' } });
    fireEvent.click(screen.getByLabelText('Delete orphaned remote files'));
    click('Set remote to local');
    expect(screen.getByLabelText('Delete orphaned remote files').hasAttribute('disabled')).toBe(true);
    click('Compare');
    fireEvent.click(await screen.findByRole('button', { name: 'Sync (3 items)' }));
    await waitFor(() => expect(props.onSyncComplete).toHaveBeenCalledTimes(1));
    expect(mocks.invoke.mock.calls.slice(2)).toEqual([
      ['create_local_directory_confined', { destinationRoot: props.localPath, relativePath: 'nested' }],
      ['create_local_directory_confined', { destinationRoot: props.localPath, relativePath: 'nested/empty' }],
      ['download_remote_file_confined', expect.objectContaining({
        remoteRelativePath: 'nested/.env', destinationRelativePath: 'nested/.env',
      })],
    ]);
    expect(props.onCreateRemoteDir).not.toHaveBeenCalled();
    expect(props.onDeleteRemoteItem).not.toHaveBeenCalled();
  });

  it('downloads a remote-only top-level file with recursion off', async () => {
    render(<SyncDialog {...props} onLoadRemoteDir={async () => [file('readme')]} />);
    fireEvent.click(screen.getByLabelText(/Recursive/));
    click('Set remote to local');
    click('Compare');
    fireEvent.click(await screen.findByRole('button', { name: 'Sync (1 items)' }));
    await waitFor(() => expect(props.onSyncComplete).toHaveBeenCalledTimes(1));
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('download_remote_file_confined',
      expect.objectContaining({ destinationRelativePath: 'readme', remoteRelativePath: 'readme' }));
  });

  it('creates remote directories for upload and keeps conflicts out of Select all', async () => {
    mocks.invoke.mockResolvedValueOnce([dir('new'), file('new/a'), dir('mismatch')])
      .mockResolvedValueOnce([file('mismatch'), file('keep')]);
    render(<SyncDialog {...props} />);
    click('Compare');
    await screen.findByText('Conflict');
    click('Select all');
    click('Sync (2 items)');
    await waitFor(() => expect(props.onSyncComplete).toHaveBeenCalledTimes(1));
    expect(props.onCreateRemoteDir).toHaveBeenCalledExactlyOnceWith('/srv/release/new');
    expect(mocks.invoke.mock.calls.slice(2)).toEqual([['upload_remote_file', expect.objectContaining({
      localPath: 'C:/Downloads/release/new/a', remotePath: '/srv/release/new/a',
    })]]);
    expect(props.onDeleteRemoteItem).not.toHaveBeenCalled();
  });

  it('invalidates a preview when the direction, criteria, filters or roots change', async () => {
    const { rerender } = render(<SyncDialog {...props} />);
    for (const change of [
      () => click('Set remote to local'),
      () => click('Set size only'),
      () => fireEvent.change(screen.getByLabelText('Exclude'), { target: { value: '*.log' } }),
      () => rerender(<SyncDialog {...props} remotePath="/other" />),
      () => fireEvent.click(screen.getByLabelText(/Recursive/)),
    ]) {
      click('Compare');
      await screen.findByRole('button', { name: 'Sync (1 items)' });
      change();
      expect(screen.queryByRole('button', { name: /Sync \(/ })).toBeNull();
    }
  });

  it('discards a late comparison result after cancelling and starting over', async () => {
    let resolve!: (entries: unknown[]) => void;
    mocks.invoke.mockReturnValueOnce(new Promise(accept => { resolve = accept; }));
    render(<SyncDialog {...props} />);
    click('Compare');
    click('Cancel');
    click('Compare');
    await screen.findByText('nested/report.txt');
    await act(async () => resolve([file('obsolete')]));
    expect(screen.queryByText('obsolete')).toBeNull();
    expect(screen.getByText('nested/report.txt')).toBeTruthy();
  });
});
