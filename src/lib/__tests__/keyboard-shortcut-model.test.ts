import { afterEach, describe, expect, it, vi } from 'vitest';
import { currentPlatformIsMac } from '../keyboard-shortcut-model';

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'userAgentData');
});

describe('currentPlatformIsMac', () => {
  it('prefers userAgentData when the browser exposes it', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
    Object.defineProperty(navigator, 'userAgentData', {
      configurable: true,
      value: { platform: 'macOS' },
    });

    expect(currentPlatformIsMac()).toBe(true);
  });

  it('falls back to navigator.platform', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    expect(currentPlatformIsMac()).toBe(true);

    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    expect(currentPlatformIsMac()).toBe(false);
  });

  it('falls back to the user agent when platform is unavailable', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('');
    vi.spyOn(navigator, 'userAgent', 'get')
      .mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');

    expect(currentPlatformIsMac()).toBe(true);
  });
});
