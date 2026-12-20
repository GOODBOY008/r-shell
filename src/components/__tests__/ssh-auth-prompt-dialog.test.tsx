import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import type { EventCallback } from '@tauri-apps/api/event';
import i18n from '@/lib/i18n';
import {
  SSH_AUTH_PROMPT_CLOSED_EVENT,
  SSH_AUTH_PROMPT_EVENT,
  SSH_AUTH_PROMPT_REJECTED_EVENT,
  SshAuthPromptDialog,
  type SshAuthPromptRejected,
  type SshAuthPromptRequest,
} from '../ssh-auth-prompt-dialog';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ getCurrentWebviewWindow: vi.fn() }));

const handlers = new Map<string, EventCallback<unknown>>();
const listen = vi.fn(async (event: string, handler: EventCallback<unknown>) => {
  handlers.set(event, handler);
  return () => { handlers.delete(event); };
});

function emit(event: string, payload: unknown) {
  act(() => { handlers.get(event)!({ event, id: 1, payload }); });
}

const request = (overrides: Partial<SshAuthPromptRequest> = {}): SshAuthPromptRequest => ({
  id: 'round-1',
  host: 'bastion.example.com',
  port: 2222,
  username: 'alice',
  name: 'Authentication challenge',
  instructions: 'Choose how to verify your identity.',
  prompts: [{ prompt: 'Verification code:', echo: false }],
  ...overrides,
});

const rejection = (overrides: Partial<SshAuthPromptRejected> = {}): SshAuthPromptRejected => ({
  id: 'round-1',
  host: 'bastion.example.com',
  port: 2222,
  retryable: true,
  attempt: 1,
  max_attempts: 3,
  ...overrides,
});

beforeEach(async () => {
  await i18n.changeLanguage('en');
  handlers.clear();
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(getCurrentWebviewWindow).mockReturnValue({
    label: 'main', listen,
  } as unknown as ReturnType<typeof getCurrentWebviewWindow>);
  vi.mocked(invoke).mockReset().mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

async function mountAndPrompt(payload = request()) {
  render(<SshAuthPromptDialog />);
  await waitFor(() => expect(handlers.has(SSH_AUTH_PROMPT_EVENT)).toBe(true));
  emit(SSH_AUTH_PROMPT_EVENT, payload);
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

describe('SSH keyboard-interactive authentication', () => {
  it('displays the challenge verbatim, including choices embedded in recognized prompts', async () => {
    const prompt = 'Passcode or option:\n1. Push to phone\n2. Call office';
    await mountAndPrompt(request({ prompts: [{ prompt, echo: false }] }));
    expect(screen.getByRole('dialog', { name: 'SSH authentication' })).toBeTruthy();
    expect(screen.getByText(/alice.*bastion\.example\.com:2222/)).toBeTruthy();
    expect(screen.getByText('Authentication challenge')).toBeTruthy();
    expect(screen.getByText('Choose how to verify your identity.')).toBeTruthy();
    const input = screen.getByLabelText(/Passcode or option/);
    expect(document.querySelector(`label[for="${input.id}"]`)?.textContent).toBe(prompt);
    expect(input.getAttribute('type')).toBe('password');
    fireEvent.change(input, { target: { value: '1' } });
    click('Continue');
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ssh_auth_respond', {
      id: 'round-1', responses: ['1'], cancelled: false,
    }));
    // The round stays on screen until the server reports its verdict.
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Verifying…' })).toBeTruthy();
    emit(SSH_AUTH_PROMPT_CLOSED_EVENT, { id: 'round-1' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('submits empty and whitespace answers verbatim in order regardless of echo', async () => {
    await mountAndPrompt(request({ prompts: [
      { prompt: 'Press Enter for the default:', echo: false },
      { prompt: 'Account:', echo: true },
      { prompt: '', echo: false },
    ] }));
    const input = screen.getByLabelText('Account:');
    expect(input.getAttribute('type')).toBe('text');
    fireEvent.change(input, { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText('Response 3'), { target: { value: '  ' } });
    click('Continue');
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ssh_auth_respond', {
      id: 'round-1', responses: ['', 'alice', '  '], cancelled: false,
    }));
  });

  it('acknowledges an informational round with zero responses', async () => {
    await mountAndPrompt(request({ instructions: 'Approve the request on your phone.', prompts: [] }));
    expect(screen.getByText('Approve the request on your phone.')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    click('Continue');
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ssh_auth_respond', {
      id: 'round-1', responses: [], cancelled: false,
    }));
  });

  it('cancels only the displayed round and clears its answers before the next one', async () => {
    await mountAndPrompt();
    fireEvent.change(screen.getByLabelText('Verification code:'), { target: { value: 'discard me' } });
    emit(SSH_AUTH_PROMPT_EVENT, request({ id: 'round-2', username: 'bob' }));
    click('Cancel');
    await screen.findByText(/bob.*bastion/);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('ssh_auth_respond', { id: 'round-1', responses: [], cancelled: true });
    expect((screen.getByLabelText('Verification code:') as HTMLInputElement).value).toBe('');
    emit(SSH_AUTH_PROMPT_CLOSED_EVENT, { id: 'round-1' });
    expect(screen.getByText(/bob.*bastion/)).toBeTruthy();
    emit(SSH_AUTH_PROMPT_CLOSED_EVENT, { id: 'round-2' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not send twice or dismiss a newer round after a late acknowledgement', async () => {
    let acknowledge!: (accepted: boolean) => void;
    vi.mocked(invoke).mockImplementationOnce(() => new Promise<boolean>(resolve => { acknowledge = resolve; }));
    await mountAndPrompt();
    click('Continue');
    const verifying = screen.getByRole('button', { name: 'Verifying…' }) as HTMLButtonElement;
    expect(verifying.disabled).toBe(true);
    fireEvent.click(verifying);
    expect(invoke).toHaveBeenCalledTimes(1);
    emit(SSH_AUTH_PROMPT_CLOSED_EVENT, { id: 'round-1' });
    emit(SSH_AUTH_PROMPT_EVENT, request({ id: 'round-2', name: 'Second round' }));
    await act(async () => { acknowledge(false); });
    expect(screen.getByText('Second round')).toBeTruthy();
  });

  it('retains an answer for retry when delivery fails', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error('IPC unavailable'));
    await mountAndPrompt();
    fireEvent.change(screen.getByLabelText('Verification code:'), { target: { value: '123' } });
    click('Continue');
    await screen.findByRole('alert');
    expect((screen.getByLabelText('Verification code:') as HTMLInputElement).value).toBe('123');
    click('Continue');
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    emit(SSH_AUTH_PROMPT_CLOSED_EVENT, { id: 'round-1' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the dialog open with a correction hint after a rejected code', async () => {
    await mountAndPrompt();
    fireEvent.change(screen.getByLabelText('Verification code:'), { target: { value: '000000' } });
    click('Continue');
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ssh_auth_respond', {
      id: 'round-1', responses: ['000000'], cancelled: false,
    }));
    emit(SSH_AUTH_PROMPT_REJECTED_EVENT, rejection());
    expect(screen.queryByRole('dialog')).toBeNull();
    emit(SSH_AUTH_PROMPT_EVENT, request({ id: 'round-2' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Incorrect verification code');
    expect(screen.getByRole('alert').textContent).toContain('attempt 2 of 3');
    const input = screen.getByLabelText('Verification code:') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input.disabled).toBe(false);
    fireEvent.change(input, { target: { value: '654321' } });
    click('Continue');
    await waitFor(() => expect(invoke).toHaveBeenLastCalledWith('ssh_auth_respond', {
      id: 'round-2', responses: ['654321'], cancelled: false,
    }));
    // Submitting again clears the hint for the round being verified.
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('explains a reconnect when the server ended the login', async () => {
    await mountAndPrompt();
    click('Continue');
    emit(SSH_AUTH_PROMPT_REJECTED_EVENT, rejection({ retryable: false }));
    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: 'Authentication ended' })).toBeTruthy());
    expect(screen.getByText(/ended the login to bastion\.example\.com:2222/)).toBeTruthy();
    expect(screen.getByText(/Reconnect to sign in again/)).toBeTruthy();
    // The dialog's own close control and this panel both read "Close".
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' }).pop()!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('does not apply a rejection notice to another endpoint', async () => {
    await mountAndPrompt();
    fireEvent.change(screen.getByLabelText('Verification code:'), { target: { value: '000000' } });
    click('Continue');
    emit(SSH_AUTH_PROMPT_REJECTED_EVENT, rejection());
    // A second connection asks while the first one is retrying.
    emit(SSH_AUTH_PROMPT_EVENT, request({
      id: 'round-2', host: 'other.example.com', port: 22, username: 'bob',
    }));
    expect(screen.getByText(/bob.*other\.example\.com/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    emit(SSH_AUTH_PROMPT_CLOSED_EVENT, { id: 'round-2' });
    emit(SSH_AUTH_PROMPT_EVENT, request({ id: 'round-3' }));
    expect(screen.getByRole('alert').textContent).toContain('Incorrect verification code');
  });

  it('skips native listeners in a browser', () => {
    vi.mocked(isTauri).mockReturnValue(false);
    render(<SshAuthPromptDialog />);
    expect(getCurrentWebviewWindow).not.toHaveBeenCalled();
  });

  it('does not display authentication challenges in another window', () => {
    vi.mocked(getCurrentWebviewWindow).mockReturnValue({
      label: 'file-viewer', listen,
    } as unknown as ReturnType<typeof getCurrentWebviewWindow>);
    render(<SshAuthPromptDialog />);
    expect(listen).not.toHaveBeenCalled();
  });

  it('cleans up a subscription that resolves after unmount', async () => {
    let registered!: (unlisten: () => void) => void;
    const unlisten = vi.fn().mockRejectedValue(new Error('Window closed'));
    listen.mockImplementationOnce(() => new Promise(resolve => { registered = resolve; }));
    const view = render(<SshAuthPromptDialog />);
    view.unmount();
    await act(async () => { registered(unlisten); });
    expect(unlisten).toHaveBeenCalledOnce();
    expect(listen).toHaveBeenCalledTimes(1);
  });

  it('handles a rejected native subscription', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    listen.mockRejectedValueOnce(new Error('Window closed'));
    render(<SshAuthPromptDialog />);
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
