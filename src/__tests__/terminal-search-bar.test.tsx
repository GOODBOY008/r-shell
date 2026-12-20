import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalSearchBar } from '../components/terminal/terminal-search-bar';

describe('TerminalSearchBar IME handling', () => {
  afterEach(cleanup);

  it('leaves composing Enter alone and supports the next and previous match actions', () => {
    const findNext = vi.fn(() => true);
    const findPrevious = vi.fn(() => true);
    const searchAddonRef = { current: { findNext, findPrevious } };
    render(<TerminalSearchBar searchAddonRef={searchAddonRef} visible focusTrigger={0} onClose={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: 'Find in terminal...' });
    const query = '连接';
    fireEvent.change(input, { target: { value: query } });

    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 13, isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229, isComposing: false, shiftKey: true })).toBe(true);
    expect(findNext).not.toHaveBeenCalled();
    expect(findPrevious).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Next Match (F3)' }));
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13, shiftKey: true });
    expect(findNext).toHaveBeenCalledExactlyOnceWith(query, { caseSensitive: false, regex: false });
    expect(findPrevious).toHaveBeenCalledExactlyOnceWith(query, { caseSensitive: false, regex: false });
  });

  it('uses the current terminal after reconnect and resets the query but keeps options on close', () => {
    const original = { findNext: vi.fn(), findPrevious: vi.fn() };
    const replacement = { findNext: vi.fn(), findPrevious: vi.fn() };
    const searchAddonRef = { current: original };
    const onSearchStateChange = vi.fn();
    const props = { searchAddonRef, focusTrigger: 0, onClose: vi.fn(), onSearchStateChange };
    const view = render(<TerminalSearchBar {...props} visible />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'query' } });
    fireEvent.click(screen.getByRole('button', { name: 'Match Case' }));
    searchAddonRef.current = replacement;
    fireEvent.click(screen.getByRole('button', { name: 'Next Match (F3)' }));
    expect(original.findNext).not.toHaveBeenCalled();
    expect(replacement.findNext).toHaveBeenCalledWith('query', { caseSensitive: true, regex: false });

    view.rerender(<TerminalSearchBar {...props} visible={false} />);
    expect(onSearchStateChange).toHaveBeenLastCalledWith({ query: '', caseSensitive: true, regex: false });
    view.rerender(<TerminalSearchBar {...props} visible />);
    expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('');
  });
});
