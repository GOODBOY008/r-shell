import { afterEach, it, expect, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QuickConnect } from '../components/quick-connect';
vi.mock('@/lib/connection-storage', () => ({
  ConnectionStorageManager: { getConnections: () => [
    { id: 'test-id', name: 'Sample', host: '127.0.0.1', protocol: 'SSH', username: 'dev' }
  ] },
}));
afterEach(cleanup);
it('can use quick connect again immediately after choosing a saved item by pointer', () => {
  const onSaved = vi.fn();
  render(<QuickConnect onSaved={onSaved} onDraft={vi.fn()}/>);
  const input = screen.getByRole('combobox');
  act(() => input.focus());
  const row = screen.getByRole('option');
  fireEvent.mouseDown(row);
  fireEvent.mouseUp(row);
  fireEvent.click(row);
  expect(onSaved).toHaveBeenCalledWith('test-id');
  act(() => input.focus());
  fireEvent.click(input);
  fireEvent.change(input, { target: {value: 'Sam'} });
  expect(input.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('option')).toBeTruthy();
});
