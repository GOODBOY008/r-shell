import { openUrl } from '@tauri-apps/plugin-opener';
import { Terminal, type ILink } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentPlatformIsMac } from '@/lib/keyboard-shortcut-model';
import { notify } from '@/lib/notifications';
import { registerTerminalLinks } from '@/lib/terminal-links';

vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn(async () => {}) }));
vi.mock('@/lib/keyboard-shortcut-model', () => ({ currentPlatformIsMac: vi.fn() }));
vi.mock('@/lib/notifications', () => ({ notify: { error: vi.fn() } }));

const range = { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } };
const mouseUp = (init: MouseEventInit = {}) => new MouseEvent('mouseup', init);

describe('terminal links', () => {
  let term: Terminal;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(currentPlatformIsMac).mockReturnValue(false);
    term = new Terminal();
  });
  afterEach(() => term.dispose());

  it('opens a URL detected by the real web links addon only on Ctrl+click', async () => {
    const register = vi.spyOn(term, 'registerLinkProvider');
    registerTerminalLinks(term);
    await new Promise<void>(resolve => term.write('Local: http://localhost:5173/app?a=1#section', resolve));
    const provider = register.mock.calls[0][0];
    const [link] = await new Promise<ILink[]>(resolve => provider.provideLinks(1, links => resolve(links ?? [])));
    for (const options of [{}, { metaKey: true }, { ctrlKey: true, button: 2 }, { ctrlKey: true, shiftKey: true }]) {
      link.activate(mouseUp(options), link.text);
    }
    expect(openUrl).not.toHaveBeenCalled();
    link.activate(mouseUp({ ctrlKey: true }), link.text);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith('http://localhost:5173/app?a=1#section');
  });

  it('previews the real OSC 8 destination and uses Command on macOS', () => {
    vi.mocked(currentPlatformIsMac).mockReturnValue(true);
    const element = document.createElement('div');
    vi.spyOn(term, 'element', 'get').mockReturnValue(element);
    registerTerminalLinks(term);
    const handler = term.options.linkHandler!;
    const url = 'https://例子.测试/docs';
    handler.hover!(new MouseEvent('mousemove'), url, range);
    expect(element.title).toContain('⌘');
    expect(element.title).toContain('https://xn--fsqu00a.xn--0zwm56d/docs');
    handler.activate(mouseUp(), url, range);
    handler.activate(mouseUp({ ctrlKey: true }), url, range);
    expect(openUrl).not.toHaveBeenCalled();
    handler.activate(mouseUp({ metaKey: true }), url, range);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith('https://xn--fsqu00a.xn--0zwm56d/docs');
    handler.leave!(new MouseEvent('mouseleave'), url, range);
    expect(element.title).toBe('');
  });

  it('leaves a selection drag within a link alone', () => {
    registerTerminalLinks(term);
    vi.spyOn(term, 'hasSelection').mockReturnValue(true);
    term.options.linkHandler!.activate(mouseUp({ ctrlKey: true }), 'https://example.com', range);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it.each([
    'javascript:alert(1)', 'data:text/html,hello', 'file:///etc/passwd', 'mailto:test@example.com',
    'ssh://host', '//example.com', 'https:///host', 'https://host:65536', 'http://host/\nfoo',
    'https://safe.example@evil.example', 'https://evil.example\\@safe.example',
  ])('refuses unsafe or malformed targets (%#)', url => {
    registerTerminalLinks(term);
    term.options.linkHandler!.activate(mouseUp({ ctrlKey: true }), url, range);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it('reports a native failure without exposing sensitive link parameters', async () => {
    const url = 'https://example.com/?token=secret';
    vi.mocked(openUrl).mockRejectedValueOnce(new Error(url));
    registerTerminalLinks(term);
    term.options.linkHandler!.activate(mouseUp({ ctrlKey: true }), url, range);
    await vi.waitFor(() => expect(notify.error).toHaveBeenCalledExactlyOnceWith('Could not open the system browser.'));
  });
});
