import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuickCommandsPanel } from '../components/quick-commands-panel';
import { SnippetStorageManager } from '../lib/snippet-storage';
import { registerBroadcastTarget } from '../lib/terminal-broadcast';

const mocks = vi.hoisted(() => ({
  writeText: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  writeText: mocks.writeText,
}));

vi.mock('sonner', () => ({
  toast: {
    error: mocks.toastError,
    info: mocks.toastInfo,
    success: mocks.toastSuccess,
    warning: vi.fn(),
  },
}));

vi.mock('../components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('../components/ui/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
}));

vi.mock('../components/ui/alert-dialog', () => ({
  AlertDialog: ({ children, open }: { children: React.ReactNode; open: boolean }) =>
    open ? <div>{children}</div> : null,
  AlertDialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogCancel: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <button onClick={onClick}>{children}</button>
  ),
  AlertDialogAction: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <button data-testid="alert-dialog-action" onClick={onClick}>{children}</button>
  ),
}));

vi.mock('../components/ui/dialog', () => ({
  Dialog: ({ children, open }: { children: React.ReactNode; open: boolean }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

function seedSnippets() {
  SnippetStorageManager.saveSnippet({
    id: '',
    name: 'Restart nginx',
    command: 'sudo systemctl restart nginx',
    tags: ['web'],
  });
  SnippetStorageManager.saveSnippet({
    id: '',
    name: 'Tail app logs',
    command: 'tail -f /var/log/app.log',
    tags: ['logs'],
  });
}

const terminal = { id: 'tab-1', ready: vi.fn(() => true), send: vi.fn(() => true) };
let unregister: () => void;
beforeEach(() => {
  terminal.ready.mockReturnValue(true);
  terminal.send.mockReturnValue(true);
  unregister = registerBroadcastTarget(terminal);
});
afterEach(() => {
  cleanup();
  unregister();
});

/** The snippet card container (role=button with the snippet name as label). */
function snippetCard(name: string): HTMLElement {
  return screen.getByRole('button', { name });
}

describe('QuickCommandsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.writeText.mockResolvedValue(undefined);
    localStorage.clear();
  });

  it('renders snippets from storage', () => {
    seedSnippets();
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);

    expect(screen.getByText('Restart nginx')).toBeTruthy();
    expect(screen.getByText('Tail app logs')).toBeTruthy();
    expect(screen.getByText('sudo systemctl restart nginx')).toBeTruthy();
    expect(screen.getByText('2 snippets')).toBeTruthy();
  });

  it('shows the empty state when no snippets exist', () => {
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);

    expect(screen.getByText('No snippets yet')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create snippet' })).toBeTruthy();
  });

  it('filters snippets by name, command and tag', () => {
    seedSnippets();
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);

    const search = screen.getByPlaceholderText('Search snippets…');
    fireEvent.change(search, { target: { value: 'nginx' } });
    expect(screen.getByText('Restart nginx')).toBeTruthy();
    expect(screen.queryByText('Tail app logs')).toBeNull();

    fireEvent.change(search, { target: { value: 'app.log' } });
    expect(screen.getByText('Tail app logs')).toBeTruthy();
    expect(screen.queryByText('Restart nginx')).toBeNull();

    fireEvent.change(search, { target: { value: 'logs' } }); // tag match
    expect(screen.getByText('Tail app logs')).toBeTruthy();

    fireEvent.change(search, { target: { value: 'no-such-thing' } });
    expect(screen.getByText('No snippets match your search')).toBeTruthy();
  });

  it('warns instead of sending when there is no active terminal', () => {
    seedSnippets();
    render(<QuickCommandsPanel activeTerminalId={null} />);

    expect(screen.getByText('No active terminal — connect to a host to run snippets')).toBeTruthy();

    fireEvent.click(screen.getByText('Restart nginx'));

    expect(terminal.send).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith('No active terminal');
  });

  it('runs a snippet on card click and records usage', () => {
    seedSnippets();
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);

    fireEvent.click(screen.getByText('Restart nginx'));

    expect(terminal.send).toHaveBeenCalledExactlyOnceWith('sudo systemctl restart nginx', true);

    const updated = SnippetStorageManager.getSnippets().find(s => s.name === 'Restart nginx');
    expect(updated?.usageCount).toBe(1);

    // Most-used sort (default) moves the used snippet to the top of the list.
    const order = screen.getAllByText(/^(Restart nginx|Tail app logs)$/);
    expect(order[0].textContent).toBe('Restart nginx');
  });

  it.each(['Enter', ' '])('does not run a snippet when %s is pressed on an action', (key) => {
    seedSnippets();
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);
    const card = snippetCard('Restart nginx');
    for (const button of within(card).getAllByRole('button')) {
      fireEvent.keyDown(button, { key });
    }
    expect(terminal.send).not.toHaveBeenCalled();
    fireEvent.keyDown(card, { key });
    expect(terminal.send).toHaveBeenCalledExactlyOnceWith('sudo systemctl restart nginx', true);
  });

  it('inserts without executing via the insert action', () => {
    seedSnippets();
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);

    const insertButton = within(snippetCard('Restart nginx'))
      .getByRole('button', { name: 'Insert without running' });
    fireEvent.click(insertButton);

    expect(terminal.send).toHaveBeenCalledExactlyOnceWith('sudo systemctl restart nginx', false);
  });

  it('copies the command to the clipboard', async () => {
    seedSnippets();
    render(<QuickCommandsPanel activeTerminalId={null} />);

    const copyButton = within(snippetCard('Restart nginx'))
      .getByRole('button', { name: 'Copy to clipboard' });
    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(mocks.writeText).toHaveBeenCalledWith('sudo systemctl restart nginx');
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Copied to clipboard');
    });
  });

  it('deletes a snippet after confirmation', () => {
    seedSnippets();
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);

    const deleteButton = within(snippetCard('Restart nginx'))
      .getByRole('button', { name: 'Delete' });
    fireEvent.click(deleteButton);

    expect(screen.getByText('Delete snippet')).toBeTruthy();
    expect(screen.getByText('Delete "Restart nginx"? This cannot be undone.')).toBeTruthy();

    fireEvent.click(screen.getByTestId('alert-dialog-action'));

    expect(SnippetStorageManager.getSnippets()).toHaveLength(1);
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Snippet deleted');
    expect(screen.queryByText('Restart nginx')).toBeNull();
  });

  it('keeps the snippet when the delete confirmation is cancelled', () => {
    seedSnippets();
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);

    const deleteButton = within(snippetCard('Restart nginx'))
      .getByRole('button', { name: 'Delete' });
    fireEvent.click(deleteButton);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(SnippetStorageManager.getSnippets()).toHaveLength(2);
    expect(screen.getByText('Restart nginx')).toBeTruthy();
  });

  it('creates a snippet through the dialog', () => {
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);

    fireEvent.click(screen.getByRole('button', { name: 'New snippet' }));

    expect(screen.getByText('New snippet')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Disk usage' } });
    fireEvent.change(screen.getByLabelText('Command'), {
      target: { value: 'df -h /var' },
    });
    fireEvent.change(screen.getByLabelText('Tags'), { target: { value: 'disk, ops' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    const saved = SnippetStorageManager.getSnippets();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      name: 'Disk usage',
      command: 'df -h /var',
      tags: ['disk', 'ops'],
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Snippet created');
    // Dialog closed; the list shows the new snippet.
    expect(screen.queryByText('New snippet')).toBeNull();
    expect(screen.getByText('Disk usage')).toBeTruthy();
  });

  it('validates required fields in the dialog', () => {
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);

    fireEvent.click(screen.getByRole('button', { name: 'New snippet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(screen.getByText('Name is required')).toBeTruthy();
    expect(screen.getByText('Command is required')).toBeTruthy();
    expect(SnippetStorageManager.getSnippets()).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Discard me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'New snippet' }));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('');
    expect(screen.queryByText('Command is required')).toBeNull();
  });

  it('edits an existing snippet through the dialog', () => {
    seedSnippets();
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);

    const editButton = within(snippetCard('Restart nginx'))
      .getByRole('button', { name: 'Edit' });
    fireEvent.click(editButton);

    const nameField = screen.getByLabelText('Name') as HTMLInputElement;
    expect(nameField.value).toBe('Restart nginx');

    fireEvent.change(nameField, { target: { value: 'Reload nginx' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    const names = SnippetStorageManager.getSnippets().map(s => s.name);
    expect(names).toContain('Reload nginx');
    expect(names).not.toContain('Restart nginx');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Snippet updated');
  });

  it('reflects external storage changes via the change event', async () => {
    seedSnippets();
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);

    await act(async () => {
      SnippetStorageManager.saveSnippet({
        id: '',
        name: 'Uptime',
        command: 'uptime',
        tags: [],
      });
    });

    expect(screen.getByText('Uptime')).toBeTruthy();
  });
});

describe('parameterized Quick Commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.writeText.mockResolvedValue(undefined);
    localStorage.clear();
    SnippetStorageManager.saveSnippet({
      id: 'logs',
      name: 'Read logs',
      command: 'tail -n {{lines=50}} {{path}}\nwc -l "{{path}}"',
      tags: [],
    });
  });

  it('explains parameters when editing and stores the template unchanged', () => {
    render(<QuickCommandsPanel activeTerminalId={null} />);
    fireEvent.click(within(snippetCard('Read logs')).getByRole('button', { name: 'Edit' }));
    const help = screen.getByText(/to ask for a value/);
    expect(help.textContent).toContain('{{name}}');
    expect(help.textContent).toContain('{{service=nginx}}');
    expect(help.textContent).toContain('\\{{name}}');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(SnippetStorageManager.getSnippet('logs')?.command).toContain('{{lines=50}}');
  });

  it('prompts once per name, previews, and only records usage after explicit confirmation', () => {
    render(<QuickCommandsPanel activeTerminalId="tab-1" activeTerminalName="Web (2)" />);
    fireEvent.keyDown(snippetCard('Read logs'), { key: 'Enter' });
    expect(screen.getByText('Terminal · Web (2)')).toBeTruthy();
    expect(screen.getByDisplayValue('50')).toBeTruthy();
    const run = screen.getByRole('button', { name: 'Run in active terminal' }) as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    const field = screen.getByLabelText('path');
    fireEvent.change(field, { target: { value: '/var/tmp\nother' } });
    expect(run.disabled).toBe(true);
    fireEvent.change(field, { target: { value: '/var/log/临时 文件' } });
    fireEvent.change(screen.getByLabelText('lines'), { target: { value: '12' } });
    const command = 'tail -n 12 "/var/log/临时 文件"\nwc -l "/var/log/临时 文件"';
    expect(document.querySelector('pre')?.textContent).toBe(command);
    expect(terminal.send).not.toHaveBeenCalled();
    expect(SnippetStorageManager.getSnippet('logs')?.usageCount).toBe(0);
    fireEvent.click(run);
    expect(terminal.send).toHaveBeenCalledExactlyOnceWith(command, true);
    expect(SnippetStorageManager.getSnippet('logs')?.usageCount).toBe(1);
    expect(localStorage.getItem('r-shell-command-snippets')).not.toContain('临时');
    fireEvent.click(snippetCard('Read logs'));
    expect(screen.getByDisplayValue('50')).toBeTruthy();
    expect((screen.getByLabelText('path') as HTMLTextAreaElement).value).toBe('');
  });

  it.each(['Insert without running', 'Copy to clipboard'])('resolves values for %s', async action => {
    const copy = action === 'Copy to clipboard';
    render(<QuickCommandsPanel activeTerminalId={copy ? null : 'tab-1'} />);
    fireEvent.click(within(snippetCard('Read logs')).getByRole('button', { name: action }));
    expect(mocks.writeText).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('path'), { target: { value: '/logs' } });
    fireEvent.click(screen.getAllByRole('button', { name: action }).at(-1)!);
    const text = 'tail -n 50 /logs\nwc -l "/logs"';
    if (copy) {
      expect(terminal.send).not.toHaveBeenCalled();
      await waitFor(() => expect(mocks.writeText).toHaveBeenCalledExactlyOnceWith(text));
      expect(SnippetStorageManager.getSnippet('logs')?.usageCount).toBe(0);
    } else {
      expect(terminal.send).toHaveBeenCalledExactlyOnceWith(text, false);
      expect(mocks.writeText).not.toHaveBeenCalled();
    }
  });

  it('discards typed values on cancellation and never dispatches unsafe defaults', () => {
    SnippetStorageManager.saveSnippet({ id: 'unsafe', name: 'Unsafe', command: 'echo {{arg=foo; id}}', tags: [] });
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);
    fireEvent.click(snippetCard('Unsafe'));
    const run = screen.getByRole('button', { name: 'Run in active terminal' });
    fireEvent.click(run);
    fireEvent.change(screen.getByLabelText('arg'), { target: { value: 'ephemeral' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('arg')).toBeNull();
    expect(terminal.send).not.toHaveBeenCalled();
    expect(localStorage.getItem('r-shell-command-snippets')).not.toContain('ephemeral');
  });

  it.each([['tab-2', 0], ['tab-1', 1], [null, 0]] as const)('cancels a prompt on a target change (%#)', (tabId, count) => {
    const { rerender } = render(<QuickCommandsPanel activeTerminalId="tab-1" reconnectCount={0} />);
    fireEvent.click(snippetCard('Read logs'));
    fireEvent.change(screen.getByLabelText('path'), { target: { value: '/tmp' } });
    rerender(<QuickCommandsPanel activeTerminalId={tabId} reconnectCount={count} />);
    rerender(<QuickCommandsPanel activeTerminalId="tab-1" reconnectCount={0} />);
    expect(screen.queryByLabelText('path')).toBeNull();
    expect(terminal.send).not.toHaveBeenCalled();
  });

  it('cancels pending work if the saved command changes during the prompt', () => {
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);
    fireEvent.click(snippetCard('Read logs'));
    act(() => {
      SnippetStorageManager.saveSnippet({ id: 'logs', name: 'Read logs', command: 'echo {{new}}', tags: [] });
    });
    expect(screen.queryByLabelText('path')).toBeNull();
    expect(terminal.send).not.toHaveBeenCalled();
  });

  it('keeps plain scripts intact through both one-click run and offline copy', async () => {
    const command = "cat <<-EOF\r\n\t{{range .Items}}{{.Name}}{{end}}\r\nEOF";
    SnippetStorageManager.saveSnippet({ id: 'plain', name: 'Script', command, tags: [] });
    const { rerender } = render(<QuickCommandsPanel activeTerminalId="tab-1" />);
    fireEvent.click(snippetCard('Script'));
    expect(terminal.send).toHaveBeenCalledExactlyOnceWith(command, true);
    rerender(<QuickCommandsPanel activeTerminalId={null} />);
    fireEvent.click(within(snippetCard('Script')).getByRole('button', { name: 'Copy to clipboard' }));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledExactlyOnceWith(command));
    expect(SnippetStorageManager.getSnippet('plain')?.usageCount).toBe(1);
  });

  it('cannot run or count a plain command before the PTY handshake', () => {
    unregister();
    seedSnippets();
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);
    fireEvent.click(snippetCard('Restart nginx'));
    expect(mocks.toastError).toHaveBeenCalledWith('No active terminal');
    expect(SnippetStorageManager.getSnippets().every(item => !item.usageCount)).toBe(true);
  });

  it('cancels when a new PTY takes over the same tab without a React reconnect', () => {
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);
    fireEvent.click(snippetCard('Read logs'));
    const replacement = { ...terminal, send: vi.fn(() => true) };
    act(() => { unregister = registerBroadcastTarget(replacement); });
    expect(screen.queryByLabelText('path')).toBeNull();
    expect(terminal.send).not.toHaveBeenCalled();
    expect(replacement.send).not.toHaveBeenCalled();
    expect(SnippetStorageManager.getSnippet('logs')?.usageCount).toBe(0);
  });

  it.each(['closed', 'rejected'])('does not count a %s PTY at confirmation', reason => {
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);
    fireEvent.click(snippetCard('Read logs'));
    fireEvent.change(screen.getByLabelText('path'), { target: { value: '/tmp/log' } });
    if (reason === 'closed') terminal.ready.mockReturnValue(false);
    else terminal.send.mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'Run in active terminal' }));
    expect(terminal.send).toHaveBeenCalledTimes(reason === 'closed' ? 0 : 1);
    expect(screen.queryByLabelText('path')).toBeNull();
    expect(SnippetStorageManager.getSnippet('logs')?.usageCount).toBe(0);
  });

  it.each(['run', 'copy'])('checks storage again before %s even if the change event is delayed', action => {
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);
    const card = snippetCard('Read logs');
    fireEvent.click(action === 'run' ? card : within(card).getByRole('button', { name: 'Copy to clipboard' }));
    fireEvent.change(screen.getByLabelText('path'), { target: { value: '/tmp/log' } });
    localStorage.removeItem('r-shell-command-snippets');
    const label = action === 'run' ? 'Run in active terminal' : 'Copy to clipboard';
    fireEvent.click(screen.getAllByRole('button', { name: label }).at(-1)!);
    expect(mocks.toastInfo).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText('path')).toBeNull();
    expect(terminal.send).not.toHaveBeenCalled();
    expect(mocks.writeText).not.toHaveBeenCalled();
  });

  it('blocks malformed defaults both in the editor and in imported commands', () => {
    SnippetStorageManager.saveSnippet({ id: 'bad', name: 'Imported', command: 'echo {{path=${HOME}}}', tags: [] });
    render(<QuickCommandsPanel activeTerminalId="tab-1" />);
    const card = snippetCard('Imported');
    fireEvent.click(card);
    expect(terminal.send).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining('parameter braces'));
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert').textContent).toContain('parameter braces');
  });
});
