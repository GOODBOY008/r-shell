import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FALLBACK_REMOTE_HOME, isAbsoluteRemotePath, resolveRemoteHome } from '../remote-home';

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));

describe('remote home resolution', () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
  });

  it('uses the absolute login directory returned by the backend', async () => {
    mocks.invoke.mockResolvedValue('/Users/alice');

    await expect(resolveRemoteHome('conn-1')).resolves.toBe('/Users/alice');
    expect(mocks.invoke).toHaveBeenCalledWith('get_remote_home_dir', { connectionId: 'conn-1' });
  });

  it('falls back to / when the backend rejects the lookup', async () => {
    mocks.invoke.mockRejectedValue(new Error('REALPATH unsupported'));

    await expect(resolveRemoteHome('conn-1')).resolves.toBeNull();
    expect(FALLBACK_REMOTE_HOME).toBe('/');
  });

  it('rejects relative or non-string responses instead of navigating to them', async () => {
    for (const value of ['relative/path', '', null, ['/home']]) {
      mocks.invoke.mockResolvedValue(value);
      await expect(resolveRemoteHome('conn-1')).resolves.toBeNull();
    }
  });

  it('only accepts absolute POSIX paths', () => {
    expect(isAbsoluteRemotePath('/')).toBe(true);
    expect(isAbsoluteRemotePath('/srv/app')).toBe(true);
    expect(isAbsoluteRemotePath('C:/Users/alice')).toBe(false);
    expect(isAbsoluteRemotePath('~')).toBe(false);
    expect(isAbsoluteRemotePath(undefined)).toBe(false);
  });
});
