import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SshLoginPanel } from '../terminal/ssh-login-panel';
import type { SshLoginPrompt } from '@/lib/ssh-login';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

const login = {
  displays: new Map(), answer: vi.fn(), cancel: vi.fn(), select: vi.fn(), repair: vi.fn(),
};
const tab = {
  id: 'session-A', name: 'Production A', connectionStatus: 'pending' as const, reconnectCount: 0,
};

function panel(fields: Partial<SshLoginPrompt> = {}, active = true) {
  const prompt: SshLoginPrompt = {
    id: 'round-1', kind: 'challenge', host: 'bastion.example.com', port: 2222, username: 'alice',
    name: 'Authentication challenge', instructions: 'Choose how to verify your identity.',
    prompts: [{ prompt: 'Verification code:', echo: false }], ...fields,
  };
  return <SshLoginPanel tab={tab} login={login} view={{ phase: 'ask', prompt }} active={active} connect={vi.fn()} />;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

describe('SSH authentication in the terminal pane', () => {
  it('preserves server prompts as plain text and submits ordered empty, visible and masked responses', () => {
    const prompt = 'Passcode or option:\n1. Push to phone\n2. Call office';
    render(panel({ prompts: [{ prompt, echo: false }, { prompt: 'Account:', echo: true }, { prompt: '', echo: false }] }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Authentication challenge')).toBeTruthy();
    expect(screen.getByText('Choose how to verify your identity.')).toBeTruthy();
    const input = screen.getByLabelText(/Passcode or option/);
    expect(input.getAttribute('type')).toBe('password');
    expect(document.querySelector(`label[for="${input.id}"]`)?.textContent).toBe(prompt);
    expect(screen.getByLabelText('Account:').getAttribute('type')).toBe('text');
    fireEvent.change(screen.getByLabelText('Account:'), { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText('Response 3'), { target: { value: '  ' } });
    click('Continue');
    expect(login.answer).toHaveBeenCalledWith('session-A', 'round-1', ['', 'alice', '  ']);
  });

  it('acknowledges an informational round with zero responses', () => {
    render(panel({ instructions: 'Approve the request on your phone.', prompts: [] }));
    expect(screen.getByText('Approve the request on your phone.')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    click('Continue');
    expect(login.answer).toHaveBeenCalledWith('session-A', 'round-1', []);
  });

  it('leaves focus on the active tab and clears old answers when a new round arrives', () => {
    const view = render(panel({}, false));
    const code = () => screen.getByLabelText('Verification code:') as HTMLInputElement;
    expect(document.activeElement).not.toBe(code());
    fireEvent.change(code(), { target: { value: 'discard me' } });
    view.rerender(panel({ id: 'round-2' }));
    expect(code().value).toBe('');
    click('Cancel');
    expect(login.cancel).toHaveBeenCalledWith('session-A');
    expect(login.answer).not.toHaveBeenCalled();
  });

  it('shows the exact host fingerprint and sends an affirmative decision for this round', () => {
    render(panel({ kind: 'host-key', prompts: [], host_key: {
      host: 'bastion.example.com', port: 2222, fingerprint: 'SHA256:example', algorithm: 'ED25519',
      line: 4, file: '/fixture/known_hosts',
    } }));
    expect(screen.getByText('ED25519 SHA256:example')).toBeTruthy();
    expect(screen.getByText('line 4 of /fixture/known_hosts')).toBeTruthy();
    click('Trust new key and connect');
    expect(login.answer).toHaveBeenCalledWith('session-A', 'round-1', ['yes']);
  });

  it.each(['remember', 'once', 'skip'])('sends the chosen unlock mode %s and clears the submitted value', mode => {
    render(panel({ kind: 'unlock', prompts: [], unlock: {
      attempt_id: 'a', endpoint: 'target', key_path: '/fixture/key', key_digest: 'digest', reason: 'incorrect_passphrase',
    } }));
    const field = screen.getByLabelText('Key passphrase') as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'my key' } });
    if (mode === 'remember') fireEvent.click(screen.getByRole('checkbox'));
    click(mode === 'skip' ? 'Skip this key' : 'Unlock');
    expect(login.answer).toHaveBeenCalledWith('session-A', 'round-1', mode === 'skip' ? [] : ['my key', mode]);
    if (mode !== 'skip') expect(field.value).toBe('');
  });
});
