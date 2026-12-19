import type { IDisposable, Terminal } from '@xterm/xterm';
import { currentPlatformIsMac } from './keyboard-shortcut-model';

/**
 * Apple Pinyin can commit text *before* its keydown in WKWebView. xterm 6
 * drops these commits while Caps Lock, Shift or another key is still down.
 * Its delayed textarea diff for a trailing 229 can also resend the next
 * letter. See xtermjs/xterm.js#5374 and #6045.
 */
export function registerMacTerminalInput(term: Terminal): IDisposable | undefined {
  const { element, textarea } = term;
  if (!currentPlatformIsMac() || !element || !textarea) return;

  const controller = new AbortController();
  const { signal } = controller;
  let composing = false;
  let precedingKey: 'none' | 'modifier' | 'other' = 'none';
  let directCommit: string | null = null;

  function reset() {
    precedingKey = 'none';
    directCommit = null;
  }

  textarea.addEventListener('compositionstart', () => {
    composing = true;
    directCommit = null;
  }, { signal });
  textarea.addEventListener('compositionend', () => { composing = false; }, { signal });
  textarea.addEventListener('blur', () => {
    composing = false;
    reset();
  }, { signal });
  textarea.addEventListener('keyup', reset, { signal, capture: true });

  // Capture on the parent before xterm's own textarea capture listeners.
  element.addEventListener('input', event => {
    if (event.target !== textarea || !(event instanceof InputEvent)) return;
    directCommit = null;
    if (composing || event.isComposing || precedingKey === 'other' || term.options.screenReaderMode ||
        !event.composed || event.inputType !== 'insertText' || event.data?.length !== 1) return;

    directCommit = event.data;
    if (precedingKey === 'modifier') {
      // xterm assumes a prior keydown has already produced this text.
      event.stopPropagation();
      term.input(event.data);
    }
  }, { signal, capture: true });

  element.addEventListener('keydown', event => {
    if (event.target !== textarea) return;
    const committed = directCommit;
    directCommit = null;
    // With Caps Lock the key can be uppercase even though Pinyin committed
    // lowercase text. WKWebView may report the letter's own code instead of
    // 229, still without the keypress xterm expects for uppercase letters.
    if (committed && !composing && !event.isComposing && !event.ctrlKey && !event.altKey && !event.metaKey &&
        (event.keyCode === 229 || (event.keyCode >= 65 && event.keyCode <= 90)) &&
        committed.toLowerCase() === event.key.toLowerCase()) {
      // Only skip the trailing key for an already delivered character.
      // Keydown-first input and composition still go to CompositionHelper.
      event.stopPropagation();
      return;
    }
    precedingKey = event.key === 'CapsLock' || event.key === 'Shift' ? 'modifier' : 'other';
  }, { signal, capture: true });

  return { dispose: () => controller.abort() };
}
