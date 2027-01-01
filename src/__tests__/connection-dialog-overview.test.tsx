import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ConnectionDialog } from '@/components/connection-dialog';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const callbacks = { onOpenChange: vi.fn(), onSave: vi.fn(), onConnect: vi.fn() };
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });

describe('connection overview', () => {
  it('carries an anonymous FTP draft into Auth and resets incompatible choices on a protocol change', async () => {
    render(<ConnectionDialog open {...callbacks} />);
    const choose = (name: string) => fireEvent.click(screen.getByRole('radio', { name }));
    choose('FTP');
    expect(screen.getByLabelText('Port')).toHaveProperty('value', '21');
    expect(screen.queryByRole('switch', { name: 'Terminal only' })).toBeNull();
    choose('Anonymous');
    fireEvent.click(screen.getByRole('button', { name: 'Authentication details' }));
    const auth = screen.getByRole('tab', { name: 'Auth' });
    expect(auth.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Anonymous')).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Connection' }), { button: 0 });
    expect(screen.getByRole('radio', { name: 'Anonymous' })).toHaveProperty('checked', true);
    choose('SFTP');
    expect(screen.getByLabelText('Port')).toHaveProperty('value', '22');
    expect(screen.queryByRole('radio', { name: 'Anonymous' })).toBeNull();
    expect(screen.getByRole('radio', { name: 'Password' })).toHaveProperty('checked', true);
    choose('SSH');
    expect(await screen.findByRole('switch', { name: 'Terminal only' })).toBeTruthy();
    expect(callbacks.onSave).not.toHaveBeenCalled();
    expect(callbacks.onConnect).not.toHaveBeenCalled();
  });

  it('uses the protocol and authentication controls to edit a single draft', () => {
    render(<ConnectionDialog open {...callbacks} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Public Key' }));
    expect(screen.getByRole('radio', { name: 'Public Key' })).toHaveProperty('checked', true);
    fireEvent.click(screen.getByRole('radio', { name: 'SFTP' }));
    expect(screen.getByLabelText('Protocol').textContent).toContain('SFTP');
    expect(screen.getByRole('radio', { name: 'Public Key' })).toHaveProperty('checked', true);
    expect(screen.queryByRole('radio', { name: 'Keyboard Interactive' })).toBeNull();
  });
});
