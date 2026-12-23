import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SshJumpHost } from '@/lib/ssh-options';
import { SshJumpHostsEditor } from '../ssh-options-editor';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('keeps the IP version on a moved jump host until explicitly reset', async () => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const gateway: SshJumpHost = { host: 'gateway', port: 22, username: 'ops', authMethod: 'auto' };
  const relay = { ...gateway, host: 'relay' };
  const changed = vi.fn();
  function Editor() {
    const [hops, setHops] = useState([gateway, relay]);
    return <SshJumpHostsEditor value={hops} credentials={[]} allowKeyboardInteractive
      onChangeSource={vi.fn()} onChange={next => { changed(next); setHops(next); }} />;
  }
  render(<Editor />);
  const select = () => screen.getByRole('combobox', { name: 'IP version' });
  expect(select().textContent).toBe('Automatic');
  for (const [name, family] of [['IPv4 only', 'inet'], ['IPv6 only', 'inet6']]) {
    fireEvent.keyDown(select(), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name }));
    expect(changed).toHaveBeenLastCalledWith([{ ...gateway, addressFamily: family }, relay]);
  }
  fireEvent.click(screen.getAllByRole('button', { name: 'Move hop down' })[0]);
  expect(changed).toHaveBeenLastCalledWith([relay, { ...gateway, addressFamily: 'inet6' }]);
  const [, moved] = screen.getAllByRole('combobox', { name: 'IP version' });
  expect(moved.textContent).toBe('IPv6 only');
  expect(moved.getAttribute('aria-invalid')).toBe('true');
  expect(moved.getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id);
  fireEvent.keyDown(moved, { key: 'ArrowDown' });
  expect((await screen.findByRole('option', { name: 'IPv4 only' })).getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(screen.getByRole('option', { name: 'Automatic' }));
  expect(changed).toHaveBeenLastCalledWith([relay, gateway]);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(select().textContent).toBe('Automatic');
});
