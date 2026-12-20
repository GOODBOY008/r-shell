import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import type { EventCallback } from '@tauri-apps/api/event';
import i18n, { changeLanguage } from '@/lib/i18n';
import {
  SSH_AUTH_PROMPT_CLOSED_EVENT,
  SSH_AUTH_PROMPT_EVENT,
  SshAuthPromptDialog,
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
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(invoke).toHaveBeenCalledWith('ssh_auth_respond', {
      id: 'round-1', responses: ['1'], cancelled: false,
    });
  });

  it('translates its own copy and keeps the server challenge verbatim', async () => {
    // A bastion's prompt text arrives in whatever language its administrators
    // wrote. Only the dialog's own chrome follows the app language.
    expect(await changeLanguage('zh-CN')).toBe('applied');
    const prompt = 'Verification code: ';
    await mountAndPrompt(request({
      name: 'Authentication challenge',
      instructions: 'Enter the code we texted you.',
      prompts: [{ prompt, echo: false }, { prompt: '', echo: true }],
    }));
    expect(screen.getByRole('dialog', { name: 'SSH 身份验证' })).toBeTruthy();
    expect(screen.getByText(/alice.*正在登录.*bastion\.example\.com:2222/)).toBeTruthy();
    expect(screen.getByText('Authentication challenge')).toBeTruthy();
    expect(screen.getByText('Enter the code we texted you.')).toBeTruthy();
    expect(screen.getByLabelText(prompt.trim())).toBeTruthy();
    expect(screen.getByLabelText('回答 2')).toBeTruthy();
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '继续' })).toBeTruthy();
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
    click('Continue');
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
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(invoke).toHaveBeenCalledTimes(2);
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
