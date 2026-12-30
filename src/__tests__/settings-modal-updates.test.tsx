import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, act } from '@testing-library/react';

// ── Hoisted mocks (must exist before vi.mock factories run) ─────────────────

const { mockInvoke, mockToast, mockIsEnabled } = vi.hoisted(() => ({
  mockInvoke: vi.fn(),
  mockToast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
  mockIsEnabled: vi.fn().mockResolvedValue(false),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
  // Pretend we run inside the Tauri runtime so the update context loads
  isTauri: () => true,
}));

vi.mock('@tauri-apps/plugin-autostart', () => ({
  enable: vi.fn().mockResolvedValue(undefined),
  disable: vi.fn().mockResolvedValue(undefined),
  isEnabled: (...args: unknown[]) => mockIsEnabled(...args),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn().mockResolvedValue(null),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  readFile: vi.fn().mockResolvedValue(new Uint8Array()),
}));

vi.mock('sonner', () => ({
  toast: mockToast,
}));

// Render every tab at once — jsdom + Radix Tabs trigger activation is flaky,
// and these tests target update settings
vi.mock('../components/ui/tabs', () => ({
  Tabs: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TabsList: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TabsTrigger: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  TabsContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import { APP_SETTINGS_STORAGE_KEY } from '../lib/keyboard-shortcuts';
import { SettingsModal } from '../components/settings-modal';

// jsdom has no ResizeObserver; the modal's scrollable tab bar needs one
class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

// jsdom also lacks scrollIntoView, used by the tab bar's auto-scroll effect
Object.defineProperty(Element.prototype, 'scrollIntoView', {
  configurable: true,
  value: () => {},
});

const context = { platform: 'macos', arch: 'aarch64', macosMajor: 26 };

describe('SettingsModal update settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    globalThis.ResizeObserver = MockResizeObserver;
  });

  function open(getContext: () => Promise<unknown>, check = vi.fn()) {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === 'get_update_context') return getContext();
      return Promise.reject(new Error('unexpected command: ' + cmd));
    });
    render(<SettingsModal open onOpenChange={vi.fn()} onCheckForUpdates={check} />);
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    return check;
  }

  it.each([true, false])('uses the same controls with legacy homebrewManaged=%s', async (homebrewManaged) => {
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ updateChannel: 'current', checkUpdates: false }));
    const check = open(async () => ({ ...context, homebrewManaged }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Update Channel' }).textContent).toContain('Current'));
    expect(screen.getByRole('switch', { name: 'Check for Updates' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText('brew upgrade --cask r-shell')).toBeNull();
    fireEvent.change(screen.getByLabelText('Update Proxy'), { target: { value: 'http://localhost:8888' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check Now' }));
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!)).toMatchObject({
      updateChannel: 'current', checkUpdates: false, updateProxy: 'http://localhost:8888',
    });
  });

  it('does not erase a saved Current preference before the OS lookup finishes', async () => {
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ updateChannel: 'current' }));
    const check = open(() => new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Check Now' }));
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!).updateChannel).toBe('current');
  });

  it('stops before saving or checking with an invalid proxy', async () => {
    const check = open(async () => context);
    fireEvent.change(screen.getByLabelText('Update Proxy'), { target: { value: 'socks5://localhost:7777' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check Now' })); });
    expect(mockToast.error).toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });
});
