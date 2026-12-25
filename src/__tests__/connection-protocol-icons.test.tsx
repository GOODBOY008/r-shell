import { cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionManager } from '../components/connection-manager';
import { SUPPORTED_PROTOCOLS } from '../lib/protocol-config';
import { useRecentConnections } from '../lib/use-recent-connections';
import { webConnectionFields } from '../lib/web-connection';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const protocols = [...SUPPORTED_PROTOCOLS, 'FTPS', 'WEB'] as const;
const name = (index: number) => `Endpoint ${index}`;
beforeEach(() => {
  localStorage.clear();
  const folder = 'All Connections';
  const createdAt = new Date().toISOString();
  localStorage.setItem('r-shell-connection-folders', JSON.stringify([{ id: 'root', name: folder, path: folder, createdAt }]));
  localStorage.setItem('r-shell-connections', JSON.stringify(protocols.map((protocol, index) => ({
    id: String(index), name: name(index), folder, createdAt, lastConnected: createdAt,
    host: 'example.test', port: 22, username: 'user', protocol,
    ...(protocol === 'FTPS' && { protocol: 'FTP', ftpsEnabled: true, port: 21 }),
    ...(protocol === 'WEB' && webConnectionFields('https://example.test/private')),
  }))));
});
afterEach(() => { cleanup(); localStorage.clear(); });

describe('connection protocol icons', () => {
  it('distinguishes protocols by shape and label while keeping the saved connection name', () => {
    render(<ConnectionManager onConnectionSelect={vi.fn()} selectedConnectionId={null} />);
    const shapes = protocols.map((protocol, index) => {
      const row = screen.getByRole('button', { name: name(index) });
      const label = protocol === 'Raw' ? 'Raw TCP' : protocol;
      expect(row.getAttribute('aria-description')).toBe(label);
      return within(row).getByTitle(label).querySelector('svg')!.innerHTML;
    });
    expect(new Set(shapes).size).toBe(protocols.length);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ftps' } });
    expect(screen.getByText(name(protocols.indexOf('FTPS')))).toBeTruthy();
    expect(screen.queryByText(name(protocols.indexOf('FTP')))).toBeNull();
  });

  it('keeps the FTP TLS flag in recent items without including full web paths', () => {
    const { result } = renderHook(() => useRecentConnections(protocols.length));
    expect(result.current.find(item => item.ftpsEnabled)).toMatchObject({ protocol: 'FTP', name: name(protocols.indexOf('FTPS')) });
    const web = result.current.find(item => item.protocol === 'WEB');
    expect(web?.webOrigin).toBe('https://example.test');
    expect(web).not.toHaveProperty('web');
  });
});
