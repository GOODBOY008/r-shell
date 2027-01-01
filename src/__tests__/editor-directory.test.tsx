import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { EditorDirectory } from '@/components/editor-directory';
import type { FileEntry } from '@/lib/file-entry-types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const list = vi.mocked(invoke);
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const entry = (name: string, file_type: FileEntry['file_type'] = 'File'): FileEntry => ({
  name, file_type, modified: null, permissions: null, size: 0,
});
const props = {
  connectionId: 'edge-dup-2', protocol: 'SSH', host: 'edge', connected: true,
  filePath: '/site/app.conf', dirtyPaths: new Set(['/site/app.conf']), onOpen: vi.fn(),
};

describe('remote editor directory', () => {
  it.each([['SSH', 'list_files'], ['SFTP', 'list_remote_files'], ['FTP', 'list_remote_files']])(
    'lists siblings on the exact %s runtime without moving the source panel', async (protocol, command) => {
      list.mockResolvedValueOnce([entry('..', 'Directory'), entry('app.conf'), entry('lib', 'Directory'), entry('routes.json')]);
      const { container } = render(<EditorDirectory {...props} protocol={protocol} />);
      const current = await screen.findByTitle('/site/app.conf');
      expect(list).toHaveBeenCalledWith(command, { connectionId: props.connectionId, path: '/site' });
      expect(current.getAttribute('aria-current')).toBe('page');
      expect(current.querySelector('i')?.getAttribute('aria-label')).toBe('Unsaved changes');
      expect(container.querySelector('.editor-directory-files button')?.textContent).toBe('lib');
      expect(screen.queryByTitle('/site/..')).toBeNull();
      fireEvent.click(screen.getByTitle('/site/routes.json'));
      expect(props.onOpen).toHaveBeenCalledWith('/site/routes.json', 'routes.json');
      expect(list).toHaveBeenCalledOnce();
    },
  );

  it('keeps the last successful folder on an error and retries the failed path', async () => {
    list.mockResolvedValueOnce([entry('conf.d', 'Directory'), entry('app.conf')])
      .mockRejectedValueOnce(new Error('Access denied')).mockResolvedValueOnce([entry('logs.conf')]);
    render(<EditorDirectory {...props} />);
    fireEvent.click(await screen.findByTitle('/site/conf.d'));
    expect((await screen.findByRole('alert')).textContent).toContain('Access denied');
    expect(screen.getByTitle('/site/app.conf')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.click(await screen.findByTitle('/site/conf.d/logs.conf'));
    expect(list).toHaveBeenLastCalledWith('list_files', { connectionId: props.connectionId, path: '/site/conf.d' });
    expect(props.onOpen).toHaveBeenCalledWith('/site/conf.d/logs.conf', 'logs.conf');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ignores a reply from a session that disconnected during the request', async () => {
    let finish!: (entries: FileEntry[]) => void;
    list.mockReturnValueOnce(new Promise<FileEntry[]>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce([entry('current')]);
    const view = render(<EditorDirectory {...props} />);
    view.rerender(<EditorDirectory {...props} connected={false} />);
    expect(list).toHaveBeenCalledOnce();
    view.rerender(<EditorDirectory {...props} />);
    await screen.findByTitle('/site/current');
    await act(async () => { finish([entry('old')]); });
    expect(screen.queryByTitle('/site/old')).toBeNull();
    expect(screen.getByTitle('/site/current')).toBeTruthy();
  });

  it('bounds a large listing, sorts numeric names and opens the remaining batch on request', async () => {
    list.mockResolvedValueOnce(Array.from({ length: 270 }, (_, i) => entry(`file-${270 - i}`)));
    render(<EditorDirectory {...props} />);
    await screen.findByTitle('/site/file-250');
    expect(screen.queryByTitle('/site/file-251')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show more files' }));
    expect(screen.getByTitle('/site/file-270')).toBeTruthy();
    expect(list).toHaveBeenCalledOnce();
  });
});
