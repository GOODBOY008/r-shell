import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';

// ── Hoisted mocks (must exist before vi.mock factories run) ─────────────────

const { mockInvoke, mockListen, mockRelaunch, mockGetVersion, mockToast } = vi.hoisted(() => ({
  mockInvoke: vi.fn(),
  mockListen: vi.fn(),
  mockRelaunch: vi.fn(),
  mockGetVersion: vi.fn(),
  mockToast: {
    loading: vi.fn(),
    dismiss: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => mockListen(...args),
}));

vi.mock('@tauri-apps/api/app', () => ({
  getVersion: (...args: unknown[]) => mockGetVersion(...args),
}));

vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch: () => mockRelaunch(),
}));

vi.mock('sonner', () => ({
  toast: mockToast,
}));

// Minimal UI stubs – AlertDialog renders children so we can query by text
vi.mock('../components/ui/alert-dialog', () => ({
  AlertDialog: ({ open, onOpenChange, children }: { open: boolean; onOpenChange?: (open: boolean) => void; children: React.ReactNode }) =>
    open ? <div role="dialog">{children}<button onClick={() => onOpenChange?.(false)}>close-dialog</button></div> : null,
  AlertDialogContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  AlertDialogHeader: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  AlertDialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  AlertDialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  AlertDialogFooter: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../components/ui/progress', () => ({
  Progress: ({ value }: { value: number }) => <div data-testid="progress" data-value={value} />,
}));

vi.mock('../components/ui/button', () => ({
  Button: ({ children, onClick, disabled, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & { children: React.ReactNode }) => (
    <button onClick={onClick} disabled={disabled} {...rest}>{children}</button>
  ),
}));

import { UpdateChecker, AUTO_CHECK_INTERVAL_MS, FIRST_CHECK_DELAY_MS } from '../components/update-checker';
import { APP_SETTINGS_CHANGED_EVENT, APP_SETTINGS_STORAGE_KEY } from '../lib/keyboard-shortcuts';
import { isCurrentChannelEligible } from '../lib/update-channel';
import type { UpdateContext } from '../lib/update-channel';

// ── Helpers ─────────────────────────────────────────────────────────────────

/** A native macOS 26 arm64 context — the only shape where `current` is eligible. */
function eligibleContext(): UpdateContext {
  return { platform: 'macos', arch: 'aarch64', macosMajor: 26 };
}

function makeContext(overrides: Partial<UpdateContext>): UpdateContext {
  return { ...eligibleContext(), ...overrides };
}

/** Create a fake UpdateMeta payload matching the `updater_check` result. */
function makeUpdateMeta(version = '9.9.9', body?: string) {
  return {
    version,
    selectionId: 'selection-' + version,
    ready: false,
    currentVersion: '1.0.0',
    body: body ?? null,
  };
}

/** Captured updater://progress listener, if the component subscribed one. */
let progressListener: ((event: { payload: { selectionId?: string; downloaded: number; total: number | null; fallbackSource?: string } }) => void) | null = null;

// ── Tests ───────────────────────────────────────────────────────────────────

describe('UpdateChecker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    progressListener = null;
    mockGetVersion.mockResolvedValue('2.9.3');

    // Default backend behavior: eligible context, no update available.
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
      if (cmd === 'updater_check') return Promise.resolve(null);
      if (cmd === 'updater_download_and_install') return Promise.resolve(undefined);
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });
    mockListen.mockImplementation(
      async (_event: string, handler: (e: { payload: { selectionId?: string; downloaded: number; total: number | null; fallbackSource?: string } }) => void) => {
        progressListener = handler;
        return () => {};
      }
    );
  });

  // ── Auto-check on mount ────────────────────────────────────────────────

  describe('auto-check on mount', () => {
    // The auto check is scheduled 30s after mount (VS Code-style delay);
    // fake timers drive past the delay deterministically.
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('runs updater_check 30s after mount when auto-check is enabled (default)', async () => {
      render(<UpdateChecker />);
      expect(mockInvoke).not.toHaveBeenCalledWith('updater_check', expect.anything());
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      expect(mockInvoke).toHaveBeenCalledWith('updater_check', expect.anything());
    });

    it.each(['null', 'not json', '{"updateProxy":false}'])('falls back to defaults for invalid settings %s', async raw => {
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, raw);
      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      expect(mockInvoke).toHaveBeenCalledWith('updater_check', { channel: 'stable', proxy: null });
    });

    it('runs updater_check when checkUpdates is true in localStorage', async () => {
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: true }));
      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      expect(mockInvoke).toHaveBeenCalledWith('updater_check', expect.anything());
    });

    it('skips updater_check when checkUpdates is false in localStorage', async () => {
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: false }));
      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS + 5_000); });
      expect(mockInvoke).not.toHaveBeenCalledWith('updater_check', expect.anything());
    });

    it('skips the pending first check when the preference is turned off before it fires', async () => {
      // The preference must be honored at fire time, not only when the
      // timers are created: opting out in Settings during the 30s window
      // still has to cancel the pending first check.
      render(<UpdateChecker />);
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: false }));
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS + 5_000); });
      expect(mockInvoke).toHaveBeenCalledWith('get_update_context');
      expect(mockInvoke).not.toHaveBeenCalledWith('updater_check', expect.anything());
    });

    it('stops periodic re-checks when the preference is turned off mid-session', async () => {
      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      const checkCallCount = () =>
        mockInvoke.mock.calls.filter(([cmd]) => cmd === 'updater_check').length;
      expect(checkCallCount()).toBe(1);

      // User turns "Check for updates" off while the app stays open: the
      // 6-hour interval keeps existing but must become a no-op.
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: false }));
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_CHECK_INTERVAL_MS); });
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_CHECK_INTERVAL_MS); });
      expect(checkCallCount()).toBe(1);

      // Re-enabling the preference resumes the checks without a remount.
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: true }));
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_CHECK_INTERVAL_MS); });
      expect(checkCallCount()).toBe(2);
    });

    it('checks even when a legacy context still includes a Homebrew receipt', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve({ ...eligibleContext(), homebrewManaged: true });
        if (cmd === 'updater_check') return Promise.resolve(null);
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });

      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS + 5_000); });

      expect(mockInvoke).toHaveBeenCalledWith('get_update_context');
      expect(mockInvoke).toHaveBeenCalledWith('updater_check', { channel: 'stable', proxy: null });
    });

    it('never auto-checks when the backend reports autoCheckDisabled (dev/e2e)', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(makeContext({ autoCheckDisabled: true }));
        if (cmd === 'updater_check') return Promise.resolve(null);
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });

      render(<UpdateChecker />);
      // Drive well past the 30s first-check delay: nothing may fire
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS + 5_000); });

      expect(mockInvoke).toHaveBeenCalledWith('get_update_context');
      expect(mockInvoke).not.toHaveBeenCalledWith('updater_check', expect.anything());
    });

    it('still allows manual checks when autoCheckDisabled is set', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(makeContext({ autoCheckDisabled: true }));
        if (cmd === 'updater_check') return Promise.resolve(null);
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });

      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS + 5_000); });
      expect(mockInvoke).not.toHaveBeenCalledWith('updater_check', expect.anything());
      mockInvoke.mockClear();

      rerender(<UpdateChecker checkSignal={1} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(mockInvoke).toHaveBeenCalledWith('updater_check', expect.anything());
      // The up-to-date toast includes the running version (issue #166):
      // beforeEach mocks getVersion to resolve, so the ref is populated
      expect(mockToast.success).toHaveBeenCalledWith('No newer release on this channel. You’re running R-Shell 2.9.3.');
    });

    it('shows no toast on silent auto-check when no update', async () => {
      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      expect(mockInvoke).toHaveBeenCalledWith('updater_check', expect.anything());
      expect(mockToast.success).not.toHaveBeenCalled();
      expect(mockToast.error).not.toHaveBeenCalled();
      expect(mockToast.loading).not.toHaveBeenCalled();
    });

    it('shows no toast on silent auto-check when check fails', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.reject('network timeout');
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      expect(mockInvoke).toHaveBeenCalledWith('updater_check', expect.anything());
      expect(mockToast.error).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });
  });

  // ── Channel selection → endpoint contract ──────────────────────────────

  describe('channel selection', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('checks the stable channel by default', async () => {
      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      expect(mockInvoke).toHaveBeenCalledWith('updater_check', {
        channel: 'stable',
        proxy: null,
      });
    });

    it('passes the current channel through when the context is eligible', async () => {
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ updateChannel: 'current' }));
      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      expect(mockInvoke).toHaveBeenCalledWith('updater_check', {
        channel: 'current',
        proxy: null,
      });
    });

    it('falls back to stable when the context is not eligible (macOS < 26)', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(makeContext({ macosMajor: 25 }));
        if (cmd === 'updater_check') return Promise.resolve(null);
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ updateChannel: 'current' }));

      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      expect(mockInvoke).toHaveBeenCalledWith('updater_check', {
        channel: 'stable',
        proxy: null,
      });
    });
  });

  // ── Channel eligibility gating (pure helper) ────────────────────────────

  describe('isCurrentChannelEligible', () => {
    it('is eligible on macOS 26+ Apple Silicon', () => {
      expect(isCurrentChannelEligible(eligibleContext())).toBe(true);
      expect(isCurrentChannelEligible(makeContext({ macosMajor: 27 }))).toBe(true);
    });

    it('is NOT eligible on macOS < 26', () => {
      expect(isCurrentChannelEligible(makeContext({ macosMajor: 25 }))).toBe(false);
      expect(isCurrentChannelEligible(makeContext({ macosMajor: 15 }))).toBe(false);
    });

    it('is NOT eligible on Intel Macs, Linux or Windows', () => {
      expect(isCurrentChannelEligible(makeContext({ arch: 'x86_64' }))).toBe(false);
      expect(isCurrentChannelEligible(makeContext({ platform: 'linux', arch: 'x86_64', macosMajor: null }))).toBe(false);
      expect(isCurrentChannelEligible(makeContext({ platform: 'windows', arch: 'x86_64', macosMajor: null }))).toBe(false);
    });

    it('is NOT eligible when the macOS version is unknown', () => {
      expect(isCurrentChannelEligible(makeContext({ macosMajor: null }))).toBe(false);
    });
  });

  // ── Manual check via signal ────────────────────────────────────────────

  describe('manual check via signal', () => {
    it('triggers updater_check when checkSignal changes', async () => {
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: false }));
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      await act(async () => { await new Promise(r => setTimeout(r, 30)); });
      mockInvoke.mockClear();

      // Increment signal → manual check
      rerender(<UpdateChecker checkSignal={1} />);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith('updater_check', expect.anything())
      );
    });

    it('uses the saved proxy for a manual check', async () => {
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({
        checkUpdates: false,
        updateProxy: 'http://127.0.0.1:7890',
      }));
      const { rerender } = render(<UpdateChecker checkSignal={0} />);

      rerender(<UpdateChecker checkSignal={1} />);

      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith('updater_check', {
          channel: 'stable',
          proxy: 'http://127.0.0.1:7890',
        })
      );
    });

    it('rejects an invalid saved proxy before calling the updater', async () => {
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({
        checkUpdates: false,
        updateProxy: 'socks5://127.0.0.1:1080',
      }));
      const { rerender } = render(<UpdateChecker checkSignal={0} />);

      rerender(<UpdateChecker checkSignal={1} />);

      await waitFor(() => expect(mockToast.error).toHaveBeenCalled());
      expect(mockInvoke).not.toHaveBeenCalledWith('updater_check', expect.anything());
      expect(mockToast.error.mock.calls[0][1].description).toBe(
        'Enter a valid HTTP or HTTPS proxy URL.',
      );
    });

    it('shows loading toast during manual check', async () => {
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: false }));
      // Make updater_check hang until we resolve it
      let resolveCheck: (v: null) => void;
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return new Promise(r => { resolveCheck = r as (v: null) => void; });
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });

      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      await act(async () => { await new Promise(r => setTimeout(r, 30)); });
      mockInvoke.mockClear();
      mockToast.loading.mockClear();

      // Manual check
      rerender(<UpdateChecker checkSignal={1} />);
      await act(async () => { await new Promise(r => setTimeout(r, 30)); });

      expect(mockToast.loading).toHaveBeenCalledWith('Checking for updates...', { id: 'update-check' });

      // Resolve
      await act(async () => { resolveCheck!(null); });
      expect(mockToast.dismiss).toHaveBeenCalledWith('update-check');
      expect(mockToast.success).toHaveBeenCalledWith('No newer release on this channel. You’re running R-Shell 2.9.3.');
    });

    it('falls back to the generic up-to-date toast when getVersion fails', async () => {
      mockGetVersion.mockRejectedValue(new Error('not available'));

      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      // Let the auto-check (and the failed version lookup) settle
      await act(async () => { await new Promise(r => setTimeout(r, 50)); });
      mockToast.success.mockClear();

      // Manual check → no update
      rerender(<UpdateChecker checkSignal={1} />);
      await act(async () => { await new Promise(r => setTimeout(r, 50)); });

      expect(mockToast.success).toHaveBeenCalledWith('No newer release on this channel.');
    });

    it('does NOT trigger updater_check when signal is same value', async () => {
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: false }));
      const { rerender } = render(<UpdateChecker checkSignal={5} />);
      await act(async () => { await new Promise(r => setTimeout(r, 30)); });
      mockInvoke.mockClear();

      // Re-render with same signal → no new check
      rerender(<UpdateChecker checkSignal={5} />);
      await act(async () => { await new Promise(r => setTimeout(r, 30)); });
      expect(mockInvoke).not.toHaveBeenCalledWith('updater_check', expect.anything());
    });
  });

  // ── Update available ──────────────────────────────────────────────────

  describe('update available', () => {
    // Manual checks open the dialog directly; auto checks announce via
    // toast + pill instead. These tests drive the dialog with checkSignal.
    function setupManualCheck(meta: { version: string; body: string | null }) {
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: false }));
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(meta);
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      rerender(<UpdateChecker checkSignal={1} />);
    }

    it('opens dialog with version info when update is found', async () => {
      setupManualCheck(makeUpdateMeta('2.0.0', 'Bug fixes'));
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
      expect(screen.getByText('Update available')).toBeTruthy();
      expect(screen.getByText(/Version 2.0.0/)).toBeTruthy();
      expect(screen.getByText('Bug fixes')).toBeTruthy();
    });

    it('shows fallback notes when update has no body', async () => {
      setupManualCheck(makeUpdateMeta('2.0.0'));
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
      expect(screen.getByText('A new version is available with improvements and fixes.')).toBeTruthy();
    });

    it('shows Download and install button in available state', async () => {
      setupManualCheck(makeUpdateMeta('3.0.0'));
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
      expect(screen.getByText('Download and install')).toBeTruthy();
      expect(screen.getByText('Later')).toBeTruthy();
    });
  });

  // ── Error handling ────────────────────────────────────────────────────

  describe('error handling', () => {
    it('maps 404 error to friendly message on manual check', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.reject('HTTP 404 not found');
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      await act(async () => { await new Promise(r => setTimeout(r, 50)); });
      mockInvoke.mockClear();

      rerender(<UpdateChecker checkSignal={1} />);
      await waitFor(() => expect(mockToast.error).toHaveBeenCalled());

      const [title, opts] = mockToast.error.mock.calls[0];
      expect(title).toBe('Check Failed');
      expect(opts.description).toContain('Update server is not configured');
    });

    it('maps network error to friendly message on manual check', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.reject('dns resolution failed');
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      await act(async () => { await new Promise(r => setTimeout(r, 50)); });
      mockInvoke.mockClear();

      rerender(<UpdateChecker checkSignal={1} />);
      await waitFor(() => expect(mockToast.error).toHaveBeenCalled());

      const [, opts] = mockToast.error.mock.calls[0];
      expect(opts.description).toContain('Could not reach the update server');
    });

    it('maps signature/verify error to friendly message', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.reject('signature verification failed');
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      await act(async () => { await new Promise(r => setTimeout(r, 50)); });
      mockInvoke.mockClear();

      rerender(<UpdateChecker checkSignal={1} />);
      await waitFor(() => expect(mockToast.error).toHaveBeenCalled());

      const [, opts] = mockToast.error.mock.calls[0];
      expect(opts.description).toContain('Update verification failed');
    });

    it('keeps proxy credentials out of notification history', async () => {
      mockInvoke.mockResolvedValueOnce(eligibleContext())
        .mockRejectedValueOnce('Invalid proxy http://user:secret@example.org:1234');
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      rerender(<UpdateChecker checkSignal={1} />);
      await waitFor(() => expect(mockToast.error).toHaveBeenCalled());
      expect(JSON.stringify(mockToast.error.mock.calls)).not.toContain('secret');
    });

    it('passes through unknown error messages as-is', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.reject('something weird happened');
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      await act(async () => { await new Promise(r => setTimeout(r, 50)); });
      mockInvoke.mockClear();

      rerender(<UpdateChecker checkSignal={1} />);
      await waitFor(() => expect(mockToast.error).toHaveBeenCalled());

      const [, opts] = mockToast.error.mock.calls[0];
      expect(opts.description).toBe('something weird happened');
    });
  });

  // ── Busy guard ────────────────────────────────────────────────────────

  describe('selection lifetime', () => {
    function changeSettings(settings: Record<string, unknown>) {
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
      window.dispatchEvent(new Event(APP_SETTINGS_CHANGED_EVENT));
    }

    it('waits for context and checks the saved Current channel on a manual check', async () => {
      let finish!: (env: UpdateContext) => void;
      mockInvoke.mockImplementationOnce(() => new Promise<UpdateContext>(resolve => { finish = resolve; }));
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ updateChannel: 'current' }));
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      rerender(<UpdateChecker checkSignal={1} />);
      expect(mockInvoke).not.toHaveBeenCalledWith('updater_check', expect.anything());
      await act(async () => { finish(eligibleContext()); });
      expect(mockInvoke).toHaveBeenCalledWith('updater_check', { channel: 'current', proxy: null });
    });

    it('drops a late result after saving a different channel and checking again', async () => {
      let finish!: (value: unknown) => void;
      mockInvoke.mockImplementationOnce(async () => eligibleContext())
        .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockResolvedValueOnce(makeUpdateMeta('4.0.0-current.1'));
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      rerender(<UpdateChecker checkSignal={1} />);
      await waitFor(() => expect(finish).toBeDefined());
      act(() => changeSettings({ updateChannel: 'current' }));
      rerender(<UpdateChecker checkSignal={2} />);
      await screen.findByText(/Version 4.0.0-current.1/);
      await act(async () => { finish(makeUpdateMeta('3.8.0')); });
      expect(screen.queryByText(/Version 3.8.0/)).toBeNull();
      await act(async () => { fireEvent.click(screen.getByText('Download and install')); });
      expect(mockInvoke).toHaveBeenCalledWith('updater_download_and_install', {
        selectionId: 'selection-4.0.0-current.1', version: '4.0.0-current.1', channel: 'current',
      });
    });

    it('invalidates an old toast and pill when the proxy changes', async () => {
      vi.useFakeTimers();
      try {
        mockInvoke.mockResolvedValueOnce(eligibleContext()).mockResolvedValueOnce(makeUpdateMeta());
        const onAnnouncement = vi.fn();
        const { rerender } = render(<UpdateChecker openDialogSignal={0} onAnnouncement={onAnnouncement} />);
        await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
        const action = mockToast.info.mock.calls[0][1].action;
        act(() => changeSettings({ updateProxy: 'http://127.0.0.1:1234' }));
        expect(onAnnouncement).toHaveBeenLastCalledWith(null);
        act(() => action.onClick());
        rerender(<UpdateChecker openDialogSignal={1} onAnnouncement={onAnnouncement} />);
        expect(screen.queryByRole('dialog')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('rechecks preferences at click time even without a settings event', async () => {
      mockInvoke.mockResolvedValueOnce(eligibleContext()).mockResolvedValueOnce(makeUpdateMeta());
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      rerender(<UpdateChecker checkSignal={1} />);
      const download = await screen.findByText('Download and install');
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ updateChannel: 'current' }));
      fireEvent.click(download);
      expect(mockInvoke).not.toHaveBeenCalledWith('updater_download_and_install', expect.anything());
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it.each([
      'APP_CHANGED', 'APP_UNVERIFIED', 'STALE_UPDATE', 'INSTALL_FAILED: cancelled',
      'INSTALL_FAILED: installer reported http://user:secret@example.org',
    ])(
      'retires the pending selection for %s instead of retrying the old installer', async code => {
        const onAnnouncement = vi.fn();
        mockInvoke.mockResolvedValueOnce(eligibleContext()).mockResolvedValueOnce(makeUpdateMeta())
          .mockRejectedValueOnce(code);
        const { rerender } = render(<UpdateChecker checkSignal={0} onAnnouncement={onAnnouncement} />);
        rerender(<UpdateChecker checkSignal={1} onAnnouncement={onAnnouncement} />);
        fireEvent.click(await screen.findByText('Download and install'));
        await waitFor(() => {
          expect(screen.queryByRole('dialog')).toBeNull();
          expect(onAnnouncement).toHaveBeenLastCalledWith(null);
        });
        expect(mockToast.error).toHaveBeenCalledWith('Install Failed', { description: expect.any(String) });
        expect(mockToast.error.mock.calls[0][1].description).not.toContain(code);
      });

    it('restores pending restart on remount and keeps it after relaunch fails', async () => {
      const onAnnouncement = vi.fn();
      mockInvoke.mockResolvedValueOnce(makeContext({ readyUpdate: { ...makeUpdateMeta(), ready: true } }));
      mockRelaunch.mockRejectedValueOnce(new Error('restart unavailable'));
      const { rerender } = render(<UpdateChecker onAnnouncement={onAnnouncement} checkSignal={0} />);
      await waitFor(() => expect(onAnnouncement).toHaveBeenLastCalledWith({ version: '9.9.9', ready: true }));
      rerender(<UpdateChecker onAnnouncement={onAnnouncement} checkSignal={1} />);
      fireEvent.click(await screen.findByText('Restart now'));
      await waitFor(() => expect(mockToast.error).toHaveBeenCalled());
      expect(screen.queryByText('Download and install')).toBeNull();
      expect(screen.getByText('Restart now')).toBeTruthy();
      fireEvent.click(screen.getByText('Later'));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(mockInvoke).toHaveBeenCalledTimes(1);
    });
  });

  describe('busy guard', () => {
    it('prevents concurrent checks when already checking', async () => {
      vi.useFakeTimers();
      // The scheduled auto check fires 30s after mount; keep its promise
      // pending so the component is genuinely busy.
      let resolveCheck: (v: null) => void;
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return new Promise(r => { resolveCheck = r as (v: null) => void; });
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });

      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      // The pending updater_check comes from the scheduled auto check
      const autoChecks = mockInvoke.mock.calls.filter(([cmd]: [string]) => cmd === 'updater_check');
      expect(autoChecks).toHaveLength(1);

      // A manual check joins the in-flight automatic request.
      rerender(<UpdateChecker checkSignal={1} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });

      const checks = mockInvoke.mock.calls.filter(([cmd]: [string]) => cmd === 'updater_check');
      expect(checks).toHaveLength(1);

      // Release the pending check
      await act(async () => { resolveCheck!(null); });
      expect(mockToast.success).toHaveBeenCalledWith('No newer release on this channel. You’re running R-Shell 2.9.3.');
      vi.useRealTimers();
    });
  });

  // ── Download flow ─────────────────────────────────────────────────────

  describe('download flow', () => {
    it('tracks updater://progress events and shows ready state', async () => {
      let resolveInstall: (v: undefined) => void;
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(makeUpdateMeta('5.0.0'));
        if (cmd === 'updater_download_and_install') return new Promise(r => { resolveInstall = r; });
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });

      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: false }));
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      rerender(<UpdateChecker checkSignal={1} />);
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());

      // Click "Download and install" — the install command stays pending while
      // we feed progress events through the captured listener.
      await act(async () => {
        screen.getByText('Download and install').click();
        await new Promise(r => setTimeout(r, 30));
      });

      expect(mockInvoke).toHaveBeenCalledWith('updater_download_and_install', {
        selectionId: 'selection-5.0.0', version: '5.0.0', channel: 'stable',
      });

      await act(async () => {
        progressListener!({ payload: { selectionId: 'stale', downloaded: 99, total: 100 } });
      });
      expect(screen.getByTestId('progress').getAttribute('data-value')).toBe('0');
      await act(async () => {
        progressListener!({ payload: { selectionId: 'selection-5.0.0', downloaded: 50, total: 100 } });
        await new Promise(r => setTimeout(r, 10));
      });
      expect(screen.getByTestId('progress').getAttribute('data-value')).toBe('50');
      await act(async () => {
        progressListener!({ payload: { selectionId: 'selection-5.0.0', downloaded: 0, total: null, fallbackSource: 'Cloudflare' } });
      });
      expect(screen.getByTestId('progress').getAttribute('data-value')).toBe('0');
      expect(screen.getByText(/Retrying download from Cloudflare/)).toBeTruthy();


      // Finish the install → ready state
      await act(async () => {
        resolveInstall!(undefined);
        await new Promise(r => setTimeout(r, 10));
      });
      await waitFor(() => expect(screen.getByText('Restart now')).toBeTruthy());
      expect(screen.getByText('Update installed')).toBeTruthy();
    });

    it('shows error toast when download fails', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(makeUpdateMeta('5.0.0'));
        if (cmd === 'updater_download_and_install') return Promise.reject('disk full');
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });

      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: false }));
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      rerender(<UpdateChecker checkSignal={1} />);
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());

      await act(async () => {
        screen.getByText('Download and install').click();
        await new Promise(r => setTimeout(r, 50));
      });

      await waitFor(() => expect(mockToast.error).toHaveBeenCalled());
      const [title, opts] = mockToast.error.mock.calls[0];
      expect(title).toBe('Download Failed');
      expect(opts.description).toBe('disk full');
    });
  });

  // ── Install flow ──────────────────────────────────────────────────────

  describe('install flow', () => {
    it('relaunches on Restart now (install already done by the backend)', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(makeUpdateMeta('5.0.0'));
        if (cmd === 'updater_download_and_install') return Promise.resolve(undefined);
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });

      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: false }));
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      rerender(<UpdateChecker checkSignal={1} />);
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());

      // Download first
      await act(async () => {
        screen.getByText('Download and install').click();
        await new Promise(r => setTimeout(r, 50));
      });
      await waitFor(() => expect(screen.getByText('Restart now')).toBeTruthy());

      // Restart
      await act(async () => {
        screen.getByText('Restart now').click();
        await new Promise(r => setTimeout(r, 50));
      });

      expect(mockRelaunch).toHaveBeenCalledTimes(1);
    });

    it('shows error toast when relaunch fails', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(makeUpdateMeta('5.0.0'));
        if (cmd === 'updater_download_and_install') return Promise.resolve(undefined);
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      mockRelaunch.mockRejectedValue(new Error('permission denied'));

      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: false }));
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      rerender(<UpdateChecker checkSignal={1} />);
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());

      await act(async () => {
        screen.getByText('Download and install').click();
        await new Promise(r => setTimeout(r, 50));
      });
      await waitFor(() => expect(screen.getByText('Restart now')).toBeTruthy());

      await act(async () => {
        screen.getByText('Restart now').click();
        await new Promise(r => setTimeout(r, 50));
      });

      await waitFor(() => {
        const calls = mockToast.error.mock.calls;
        expect(calls.some(([t]: [string]) => t.includes('Could not restart R-Shell'))).toBe(true);
      });
    });
  });

  // ── Later button ──────────────────────────────────────────────────────

  describe('later button', () => {
    it('closes dialog and resets state', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(makeUpdateMeta('5.0.0'));
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ checkUpdates: false }));
      const { rerender } = render(<UpdateChecker checkSignal={0} />);
      rerender(<UpdateChecker checkSignal={1} />);
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());

      await act(async () => {
        screen.getByText('Later').click();
      });

      // Dialog should be gone
      expect(screen.queryByRole('dialog')).toBeNull();

      // Reopening must land in the available state (resetState cleared
      // status/updateInfo; the pill restore path rebuilds them).
      rerender(<UpdateChecker checkSignal={1} openDialogSignal={1} />);
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
      expect(screen.getByText('Update available')).toBeTruthy();
      expect(screen.getByText('Download and install')).toBeTruthy();
    });
  });
  // ── Periodic re-check (6h interval) ───────────────────────────────────

  describe('periodic re-check', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('re-checks after 6 hours without user action', async () => {
      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      let checks = mockInvoke.mock.calls.filter(([cmd]: [string]) => cmd === 'updater_check');
      expect(checks).toHaveLength(1);

      // Advance 1h (inside the interval) → no extra check
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_CHECK_INTERVAL_MS / 2); });
      checks = mockInvoke.mock.calls.filter(([cmd]: [string]) => cmd === 'updater_check');
      expect(checks).toHaveLength(1);

      // Advance past the 6h interval → second auto check
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_CHECK_INTERVAL_MS / 2); });
      checks = mockInvoke.mock.calls.filter(([cmd]: [string]) => cmd === 'updater_check');
      expect(checks).toHaveLength(2);
    });

    it('silently retries on the next cycle after a failed auto-check', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.reject('network timeout');
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // Next cycle retries; recovery surfaces no error to the user
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(null);
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_CHECK_INTERVAL_MS); });
      const checks = mockInvoke.mock.calls.filter(([cmd]: [string]) => cmd === 'updater_check');
      expect(checks).toHaveLength(2);
      expect(mockToast.error).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });
  });

  // ── Auto-discovery toast + announcement ───────────────────────────────

  describe('auto-discovery toast + announcement', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    function setupAutoCheck(update: { version: string; currentVersion: string; body: string | null } | null) {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(update);
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
    }

    it('shows one non-blocking toast and does NOT open the dialog', async () => {
      setupAutoCheck(makeUpdateMeta('2.0.0'));
      const onAnnouncement = vi.fn();
      render(<UpdateChecker onAnnouncement={onAnnouncement} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });

      expect(mockToast.info).toHaveBeenCalledTimes(1);
      const [title, opts] = mockToast.info.mock.calls[0];
      expect(title).toBe('New version 2.0.0 available');
      expect(opts.action.label).toBe('Review update');
      expect(opts.duration).toBe(30_000);
      // The user must be able to dismiss the auto toast explicitly.
      expect(opts.closeButton).toBe(true);
      // Auto-discovered updates must not interrupt with a modal dialog
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(onAnnouncement).toHaveBeenCalledWith({ version: '2.0.0', ready: false });
    });

    it('does not repeat the toast on subsequent auto checks in the same session', async () => {
      setupAutoCheck(makeUpdateMeta('2.0.0'));
      render(<UpdateChecker />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_CHECK_INTERVAL_MS); });
      expect(mockToast.info).toHaveBeenCalledTimes(1);
    });

    it('clears the announcement when a later check finds no update', async () => {
      setupAutoCheck(makeUpdateMeta('2.0.0'));
      const onAnnouncement = vi.fn();
      render(<UpdateChecker onAnnouncement={onAnnouncement} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      expect(onAnnouncement).toHaveBeenLastCalledWith({ version: '2.0.0', ready: false });

      setupAutoCheck(null);
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_CHECK_INTERVAL_MS); });
      expect(onAnnouncement).toHaveBeenLastCalledWith(null);
    });

    it('marks the announcement ready after download+install completes', async () => {
      const onAnnouncement = vi.fn();
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(makeUpdateMeta('2.0.0'));
        if (cmd === 'updater_download_and_install') return Promise.resolve(undefined);
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      render(<UpdateChecker onAnnouncement={onAnnouncement} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });

      // Toast action click opens the dialog, then download completes
      const [, opts] = mockToast.info.mock.calls[0];
      await act(async () => { opts.action.onClick(); });
      expect(screen.getByRole('dialog')).toBeTruthy();

      await act(async () => {
        screen.getByText('Download and install').click();
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(onAnnouncement).toHaveBeenLastCalledWith({ version: '2.0.0', ready: true });
    });

    it('keeps the ready announcement without checking or downloading again', async () => {
      const onAnnouncement = vi.fn();
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(makeUpdateMeta('2.0.0'));
        if (cmd === 'updater_download_and_install') return Promise.resolve(undefined);
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      render(<UpdateChecker onAnnouncement={onAnnouncement} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });

      const [, opts] = mockToast.info.mock.calls[0];
      await act(async () => { opts.action.onClick(); });
      await act(async () => {
        screen.getByText('Download and install').click();
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(onAnnouncement).toHaveBeenLastCalledWith({ version: '2.0.0', ready: true });

      mockInvoke.mockClear();
      // A periodic check cannot erase the installed state.
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_CHECK_INTERVAL_MS); });
      expect(onAnnouncement).toHaveBeenLastCalledWith({ version: '2.0.0', ready: true });
      expect(mockInvoke).not.toHaveBeenCalled();
      // The open dialog must stay in the ready state too (not knocked back
      // to a redundant download prompt).
      expect(screen.getByText('Restart now')).toBeTruthy();
    });

    it('restores the dialog into the ready state when reopened from the pill', async () => {
      // Dismissing the dialog must not discard the installed update.
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(makeUpdateMeta('2.0.0'));
        if (cmd === 'updater_download_and_install') return Promise.resolve(undefined);
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      const { rerender } = render(<UpdateChecker openDialogSignal={0} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });

      rerender(<UpdateChecker openDialogSignal={1} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      await act(async () => {
        screen.getByText('Download and install').click();
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(screen.getByText('Update installed')).toBeTruthy();

      // Dismiss while ready (allowed: not busy) → announcement stays ready
      await act(async () => { screen.getByText('close-dialog').click(); });
      expect(screen.queryByRole('dialog')).toBeNull();

      // Pill click reopens into the ready state, matching the green pill
      rerender(<UpdateChecker openDialogSignal={2} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(screen.getByText('Update installed')).toBeTruthy();
      expect(screen.getByText('Restart now')).toBeTruthy();
      expect(screen.queryByText('Download and install')).toBeNull();
    });

    it('restores the dialog state when reopened from the toast action after a Later dismissal', async () => {
      // A still-visible toast can reopen the dismissed update.
      setupAutoCheck(makeUpdateMeta('2.0.0'));
      const { rerender } = render(<UpdateChecker openDialogSignal={0} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      expect(mockToast.info).toHaveBeenCalledTimes(1);

      rerender(<UpdateChecker openDialogSignal={1} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      await act(async () => { screen.getByText('Later').click(); });
      expect(screen.queryByRole('dialog')).toBeNull();

      const [, opts] = mockToast.info.mock.calls[0];
      await act(async () => { opts.action.onClick(); });
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(screen.getByText(/Version 2.0.0/)).toBeTruthy();
      expect(screen.getByText('Download and install')).toBeTruthy();
    });
  });

  // ── MenuBar pill: external dialog signal ──────────────────────────────

  describe('MenuBar pill: external dialog signal', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('opens the dialog when openDialogSignal changes', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(makeUpdateMeta('2.0.0'));
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      const { rerender } = render(<UpdateChecker openDialogSignal={0} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });
      expect(screen.queryByRole('dialog')).toBeNull();

      rerender(<UpdateChecker openDialogSignal={1} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(screen.getByText(/Version 2.0.0/)).toBeTruthy();
    });

    it('restores version text when reopening after a Later dismissal', async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_update_context') return Promise.resolve(eligibleContext());
        if (cmd === 'updater_check') return Promise.resolve(makeUpdateMeta('2.0.0'));
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
      });
      const { rerender } = render(<UpdateChecker openDialogSignal={0} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS); });

      rerender(<UpdateChecker openDialogSignal={1} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(screen.getByText(/Version 2.0.0/)).toBeTruthy();

      // Later closes the dialog; the pill keeps the entry point alive
      await act(async () => { screen.getByText('Later').click(); });
      expect(screen.queryByRole('dialog')).toBeNull();

      rerender(<UpdateChecker openDialogSignal={2} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(screen.getByText(/Version 2.0.0/)).toBeTruthy();
    });
  });
});
