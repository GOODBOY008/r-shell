import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsModal } from '@/components/settings-modal';
import { notify } from '@/lib/notifications';
import { APP_SETTINGS_STORAGE_KEY } from '@/lib/keyboard-shortcuts';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof import('@tauri-apps/api/core')>(),
  isTauri: () => true,
  invoke: mocks.invoke,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '3.6.1' }));
vi.mock('@tauri-apps/plugin-autostart', () => ({
  isEnabled: async () => false,
  enable: vi.fn(),
  disable: vi.fn(),
}));

const config = { enabled: false, maxFileMib: 5, maxFiles: 10 };
const status = { config, directory: '/app/logs/ssh-sessions', problem: null };
const getSwitch = () => screen.findByRole('switch', { name: 'Record SSH terminal output' });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = vi.fn();
  mocks.listen.mockResolvedValue(mocks.remove);
  mocks.invoke.mockImplementation(async cmd => cmd === 'ssh_session_log_settings' ? status : {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SSH session logs', () => {
  it('keeps logging off until saved, supports keyboard rotation controls and stays device-local', async () => {
    const close = vi.fn();
    render(<SettingsModal open onOpenChange={close} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'rotation' } });
    const toggle = await getSwitch();
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText(/logs are plain text/i)).toBeTruthy();
    expect(screen.getByText(status.directory)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open log folder' }));
    expect(mocks.invoke).toHaveBeenCalledWith('open_ssh_session_logs');
    fireEvent.click(toggle);
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Maximum file size (5 MiB)' }), { key: 'ArrowRight' });
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Total files to keep (10)' }), { key: 'ArrowLeft' });
    expect(mocks.invoke).not.toHaveBeenCalledWith('ssh_session_log_settings', { config: expect.anything() });
    save();
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(mocks.invoke).toHaveBeenCalledWith('ssh_session_log_settings',
      { config: { enabled: true, maxFileMib: 6, maxFiles: 9 } });
    expect(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)).not.toContain('maxFileMib');
  });

  it('discards cancelled edits, leaves untouched settings alone, and resets on request', async () => {
    mocks.invoke.mockImplementation(async cmd => cmd === 'ssh_session_log_settings'
      ? { ...status, config: { ...config, enabled: true, maxFiles: 2 } } : {});
    const close = vi.fn();
    const view = render(<SettingsModal open onOpenChange={close} />);
    fireEvent.click(await getSwitch());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel', exact: true }));
    view.rerender(<SettingsModal open={false} onOpenChange={close} />);
    view.rerender(<SettingsModal open onOpenChange={close} />);
    expect((await getSwitch()).getAttribute('aria-checked')).toBe('true');
    save();
    expect(mocks.invoke).not.toHaveBeenCalledWith('ssh_session_log_settings', { config: expect.anything() });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: /Reset to Defaults/i }));
    expect((await getSwitch()).getAttribute('aria-checked')).toBe('false');
    save();
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('ssh_session_log_settings', { config }));
  });

  it.each([true, false])('honors opt-out but defers opt-in if unrelated settings fail (initially enabled: %s)', async enabled => {
    const close = vi.fn();
    const error = vi.spyOn(notify, 'error').mockImplementation(() => {});
    mocks.invoke.mockImplementation(async (cmd, args) => cmd === 'ssh_session_log_settings'
      ? { ...status, config: args.config ?? { ...config, enabled } } : {});
    render(<SettingsModal open onOpenChange={close} />);
    fireEvent.click(await getSwitch());
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === APP_SETTINGS_STORAGE_KEY) throw new Error('quota exceeded');
      original.call(this, key, value);
    });

    save();
    await waitFor(() => expect(error).toHaveBeenCalled());
    expect(close).not.toHaveBeenCalled();
    const writes = mocks.invoke.mock.calls.filter(([cmd, args]) => cmd === 'ssh_session_log_settings' && args.config);
    expect(writes).toEqual(enabled ? [['ssh_session_log_settings', { config }]] : []);
  });

  it('reports startup storage failures before the user opens Settings', async () => {
    const warning = vi.spyOn(notify, 'warning').mockImplementation(() => {});
    mocks.invoke.mockResolvedValue({ ...status, problem: 'storage' });
    render(<SettingsModal open={false} onOpenChange={vi.fn()} />);
    await waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringMatching(/SSH recording stopped/)));
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it('does not repeat a live warning when the startup query arrives later', async () => {
    const warning = vi.spyOn(notify, 'warning').mockImplementation(() => {});
    let resolve!: (value: unknown) => void;
    mocks.invoke.mockReturnValue(new Promise(done => { resolve = done; }));
    render(<SettingsModal open={false} onOpenChange={vi.fn()} />);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('ssh_session_log_settings', { config: null }));
    const [, onWarning] = mocks.listen.mock.calls.find(([name]) => name === 'ssh-session-log-warning')!;
    await act(async () => {
      onWarning({ payload: 'storage' });
      resolve({ ...status, problem: 'storage' });
    });
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it('keeps a newly paused recorder visible when applying retention fails', async () => {
    const close = vi.fn();
    render(<SettingsModal open onOpenChange={close} />);
    fireEvent.click(await getSwitch());
    mocks.invoke.mockResolvedValueOnce({ ...status, config: { ...config, enabled: true }, problem: 'storage' });
    save();
    expect(await screen.findByText(/SSH recording stopped/)).toBeTruthy();
    expect(close).not.toHaveBeenCalled();
    save();
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  });

  it('warns that a failed opt-out may not survive restart and lets the user retry', async () => {
    const warning = vi.spyOn(notify, 'warning').mockImplementation(() => {});
    const error = vi.spyOn(notify, 'error').mockImplementation(() => {});
    mocks.invoke.mockImplementation(async cmd => cmd === 'ssh_session_log_settings'
      ? { ...status, config: { ...config, enabled: true } } : {});
    const close = vi.fn();
    render(<SettingsModal open onOpenChange={close} />);
    fireEvent.click(await getSwitch());
    const [, onWarning] = mocks.listen.mock.calls.find(([name]) => name === 'ssh-session-log-warning')!;
    mocks.invoke.mockImplementationOnce(async () => {
      onWarning({ payload: 'optOut' });
      throw new Error('disk full');
    });
    save();
    await waitFor(() => expect(error).toHaveBeenCalled());
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/recording may resume/));
    expect((await getSwitch()).getAttribute('aria-checked')).toBe('false');
    expect(close).not.toHaveBeenCalled();
    mocks.invoke.mockResolvedValueOnce(status);
    save();
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(mocks.invoke).toHaveBeenLastCalledWith('ssh_session_log_settings', { config });
  });

  it('warns on lost output and keeps the dialog open after a failed save', async () => {
    const warning = vi.spyOn(notify, 'warning').mockImplementation(() => {});
    const error = vi.spyOn(notify, 'error').mockImplementation(() => {});
    const close = vi.fn();
    const view = render(<SettingsModal open onOpenChange={close} />);
    fireEvent.click(await getSwitch());
    const [, onWarning] = mocks.listen.mock.calls.find(([name]) => name === 'ssh-session-log-warning')!;
    act(() => onWarning({ payload: 'overflow' }));
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/output could not be recorded/i));
    mocks.invoke.mockRejectedValueOnce(new Error('read only'));
    save();
    await waitFor(() => expect(error).toHaveBeenCalledWith('Could not save SSH session log settings.', expect.anything()));
    expect(close).not.toHaveBeenCalled();
    view.unmount();
    await waitFor(() => expect(mocks.remove).toHaveBeenCalled());
  });
});
