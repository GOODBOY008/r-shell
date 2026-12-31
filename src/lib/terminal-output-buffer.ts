const BACKGROUND_FLUSH_MS = 1000;

type GrantCredits = (count: number) => void;

/**
 * Buffer one terminal's output, including UTF-8 split over a native bridge
 * reattachment. The backend's credit window bounds the amount queued here.
 */
export function createTerminalOutputBuffer(write: (text: string, parsed: () => void) => void) {
  const decoder = new TextDecoder();
  let disposed = false;
  let pending = '';
  let grant: GrantCredits | undefined;
  let credits = 0;
  let frame: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const submit = () => {
    if (!pending) return;
    const text = pending;
    const acknowledge = grant;
    let count = credits;
    pending = '';
    credits = 0;
    write(text, () => {
      if (count && acknowledge && acknowledge === grant) {
        const consumed = count;
        count = 0;
        acknowledge(consumed);
      }
    });
  };

  const onTimeout = () => {
    timer = undefined;
    // Leave the frame pending. Its eventual arrival restores normal batching.
    submit();
  };

  const flushSoon = () => {
    if (!pending) return;
    clearTimeout(timer);
    timer = setTimeout(onTimeout, 0);
  };
  const onVisibilityChange = () => {
    if (document.hidden) flushSoon();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('blur', flushSoon);

  const cancelFlush = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    clearTimeout(timer);
    timer = undefined;
  };

  const flush = () => {
    cancelFlush();
    submit();
  };

  return {
    // Only the current attachment can receive credits. On a transport change,
    // keep queued text and the decoder but discard the previous socket's debt.
    setCreditHandler(handler: GrantCredits | undefined) {
      if (disposed) return;
      grant = handler;
      credits = 0;
    },

    enqueue(bytes: Uint8Array) {
      if (!grant) return;
      const text = decoder.decode(bytes, { stream: true });
      if (!text) {
        // A partial UTF-8 character needs more bytes to make progress.
        grant(1);
        return;
      }
      pending += text;
      credits++;
      if (timer !== undefined) return;
      // WKWebView can pause painting even when the page still reports visible.
      // After one timeout, drain each new window without another second's wait.
      if (document.hidden || frame !== undefined) {
        flushSoon();
        return;
      }
      const id = requestAnimationFrame(() => {
        if (frame !== id) return;
        frame = undefined;
        clearTimeout(timer);
        timer = undefined;
        submit();
      });
      frame = id;
      timer = setTimeout(onTimeout, BACKGROUND_FLUSH_MS);
    },

    // Submit received text before local status banners. Only finish the
    // decoder at a real stream boundary, never during native reattachment.
    flush,
    finish() {
      if (disposed) return;
      pending += decoder.decode();
      flush();
    },

    dispose() {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', flushSoon);
      cancelFlush();
      pending = '';
      grant = undefined;
    },
  };
}
