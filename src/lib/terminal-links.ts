import { openUrl } from '@tauri-apps/plugin-opener';
import { WebLinksAddon } from '@xterm/addon-web-links';
import type { Terminal } from '@xterm/xterm';
import i18n from './i18n';
import { currentPlatformIsMac } from './keyboard-shortcut-model';
import { notify } from './notifications';

// Terminal output is untrusted. Use the same canonical destination for the
// hover preview and the native opener, even when OSC 8 hides it behind a label.
function terminalWebUrl(text: string): string | undefined {
  if (!/^https?:\/\/[^/?#]/i.test(text) || /[\s\p{Cc}\\]/u.test(text)) return;
  try {
    const url = new URL(text);
    if (url.username || url.password) return;
    return url.href;
  } catch { return; }
}

export function registerTerminalLinks(term: Terminal): void {
  const mac = currentPlatformIsMac();
  const activate = (event: MouseEvent, text: string) => {
    // xterm activates on mouseup, including after a drag within a single URL.
    if (event.button !== 0 || event.shiftKey || event.altKey || term.hasSelection()) return;
    if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
    const url = terminalWebUrl(text);
    if (!url) return;
    // Native errors may include credentials from the query string.
    void openUrl(url).catch(() => notify.error(i18n.t('webConnection.launch.failed')));
  };
  const hover = (_event: MouseEvent, text: string) => {
    const url = terminalWebUrl(text);
    if (!url || !term.element) return;
    const hint = i18n.t('ptyTerminal.openLink', { modifier: mac ? '⌘' : 'Ctrl' });
    // Keep the address left-to-right in RTL locales.
    term.element.title = `${hint}\n\u2066${url}\u2069`;
  };
  const leave = () => term.element?.removeAttribute('title');

  term.options.linkHandler = { activate, hover, leave };
  term.loadAddon(new WebLinksAddon(activate, { hover, leave }));
}
