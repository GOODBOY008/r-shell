import { invoke, isTauri } from '@tauri-apps/api/core';

// Order ownership changes across tabs, including a disconnect/reconnect to
// the same connection ID while the previous command is still in flight.
let queue = Promise.resolve();

export function trackRdpClipboard(surface: HTMLElement, connectionId: string): () => void {
  if (!isTauri()) return () => {};

  const owner = crypto.randomUUID();
  let revision = 0;
  const request = (active: boolean) => {
    const current = ++revision;
    queue = queue.then(async () => {
      if (revision !== current) return;
      await invoke('rdp_set_clipboard_active', { connectionId, owner, active });
    }).catch(() => {
      // Clipboard redirection is optional. The desktop remains usable.
    });
  };

  // WKWebView can report hidden when Finder covers the window or the user
  // switches Spaces. Releasing on occlusion would remove remote file URLs
  // just as Finder starts to paste. Only a change of view ends ownership.
  const sync = () => {
    if (!document.hidden) request(true);
  };
  surface.addEventListener('focus', sync);
  window.addEventListener('focus', sync);
  document.addEventListener('visibilitychange', sync);
  sync();
  return () => {
    surface.removeEventListener('focus', sync);
    window.removeEventListener('focus', sync);
    document.removeEventListener('visibilitychange', sync);
    request(false);
  };
}
