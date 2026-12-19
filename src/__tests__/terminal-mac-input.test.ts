import { Terminal, type IDisposable } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as platform from '../lib/keyboard-shortcut-model';
import { registerMacTerminalInput } from '../lib/terminal-mac-input';

// Replay WKWebView's Pinyin direct commits against the bundled xterm. In
// particular, insertText precedes its keydown and no keypress is delivered.
// https://github.com/xtermjs/xterm.js/issues/6045
describe('macOS terminal direct input', () => {
  let term: Terminal;
  let textarea: HTMLTextAreaElement;
  let input: IDisposable;
  let output: string;

  beforeEach(() => {
    vi.useFakeTimers();
    term = new Terminal({ rows: 2, cols: 10 });
    term.open(document.body);
    vi.spyOn(platform, 'currentPlatformIsMac').mockReturnValue(true);
    input = registerMacTerminalInput(term)!;
    textarea = term.textarea!;
    output = '';
    term.onData(data => { output += data; });
  });

  afterEach(() => {
    input.dispose();
    term.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function key(type: string, key: string, keyCode: number, options: KeyboardEventInit = {}) {
    textarea.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, key, keyCode, ...options }));
  }

  function insert(data: string, options: InputEventInit = {}) {
    textarea.value += data;
    textarea.dispatchEvent(new InputEvent('input', {
      bubbles: true, composed: true, inputType: 'insertText', data, ...options,
    }));
  }

  it.each([
    ['CapsLock', 20, 'A'],
    ['Shift', 16, '？'],
  ] as const)('sends the first direct commit after %s', (modifier, code, data) => {
    key('keydown', modifier, code);
    insert(data);
    key('keydown', data, 229);
    vi.advanceTimersByTime(1);
    expect(output).toBe(data);
  });

  it('preserves the committed case and repeated letters while Caps Lock is held', () => {
    key('keydown', 'CapsLock', 20);
    for (const char of 'book') {
      insert(char);
      key('keydown', char.toUpperCase(), char.toUpperCase().charCodeAt(0));
      vi.advanceTimersByTime(1);
    }
    expect(output).toBe('book');
  });

  it.each([
    ['with a pause before keyup', false, true],
    ['after an early keyup', true, false],
    ['without a pause', false, false],
  ] as const)('sends overlapping letters once %s', (_, release, tick) => {
    insert('j');
    key('keydown', 'j', 229);
    if (release) key('keyup', 'j', 74);
    if (tick) vi.advanceTimersByTime(1);
    insert('k');
    key('keydown', 'k', 229);
    if (!release) key('keyup', 'j', 74);
    key('keyup', 'k', 75);
    vi.advanceTimersByTime(1);
    expect(output).toBe('jk');
  });

  it('leaves keydown-first 229 events and regular keypresses to xterm', () => {
    key('keydown', 'a', 229);
    insert('a');
    vi.advanceTimersByTime(1);
    key('keyup', 'a', 65);
    key('keydown', 'Shift', 16);
    key('keydown', 'B', 66, { shiftKey: true });
    key('keypress', 'B', 66, { charCode: 66, shiftKey: true });
    insert('B');
    key('keyup', 'B', 66);
    key('keyup', 'Shift', 16);
    vi.advanceTimersByTime(1);
    expect(output).toBe('aB');
  });

  it('keeps preedit private and sends each Pinyin commit once', () => {
    for (let i = 0; i < 12; i++) {
      key('keydown', 'n', 229);
      textarea.dispatchEvent(new CompositionEvent('compositionstart'));
      textarea.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'nihao' }));
      insert('nihao', { isComposing: true, inputType: 'insertCompositionText' });
      key('keydown', ' ', 229, { isComposing: true });
      textarea.value = textarea.value.slice(0, -5) + '你好';
      textarea.dispatchEvent(new CompositionEvent('compositionend', { data: '你好' }));
      key('keyup', ' ', 32);
      vi.advanceTimersByTime(1);
    }
    expect(output).toBe('你好'.repeat(12));
  });

  it('ignores paste and composition events even with Caps Lock down', () => {
    key('keydown', 'CapsLock', 20);
    insert('x', { inputType: 'insertFromPaste' });
    insert('n', { isComposing: true });
    expect(output).toBe('');
  });

  it('does not swallow a shell control chord matching the last letter', () => {
    key('keydown', 'CapsLock', 20);
    insert('c');
    key('keydown', 'c', 67, { ctrlKey: true });
    expect(output).toBe('c\x03');
  });

  it('releases the listeners and installs none outside macOS', () => {
    input.dispose();
    vi.mocked(platform.currentPlatformIsMac).mockReturnValue(false);
    expect(registerMacTerminalInput(term)).toBeUndefined();
    const forward = vi.spyOn(term, 'input');
    key('keydown', 'CapsLock', 20);
    insert('A');
    expect(forward).not.toHaveBeenCalled();
  });
});
