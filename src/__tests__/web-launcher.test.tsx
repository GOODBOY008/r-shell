import { webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionStorageManager as store } from '../lib/connection-storage';
import { rememberWebAddress, useWebLauncher } from '../lib/use-web-launcher';
import { webConnectionFields } from '../lib/web-connection';

const { openUrl, error } = vi.hoisted(() => ({ openUrl: vi.fn(), error: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl }));
vi.mock('../lib/notifications', () => ({ notify: { error } }));

const url = 'https://pve.lan:8006/ui?view=nodes#cluster';
const other = 'https://pve.lan:8006/ui?view=other#cluster';
function Harness({ id }: { id: string }) {
  const { openWeb, confirmation } = useWebLauncher();
  return <><button onClick={() => openWeb(id)}>Launch</button>{confirmation}</>;
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const launch = () => click('Launch');
const confirm = () => click('Open in browser');

describe('system browser dispatch', () => {
  let id: string;
  beforeEach(() => {
    vi.stubGlobal('crypto', webcrypto);
    localStorage.clear();
    openUrl.mockReset();
    error.mockReset();
    id = store.saveConnection({ ...webConnectionFields(url), name: 'Proxmox' }).id;
    render(<Harness id={id} />);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('asks for unapproved addresses, remembers only this exact URL and keeps approval out of backups', async () => {
    launch();
    expect((await screen.findByRole('alertdialog')).textContent).toContain(url);
    click('Cancel');
    expect(openUrl).not.toHaveBeenCalled();
    expect(store.getConnection(id)?.lastConnected).toBeUndefined();
    launch();
    fireEvent.click(await screen.findByRole('checkbox'));
    confirm();
    await waitFor(() => expect(store.getConnection(id)?.lastConnected).toBeTruthy());
    expect(openUrl).toHaveBeenCalledWith(url);
    launch();
    await waitFor(() => expect(openUrl).toHaveBeenCalledTimes(2));
    const digest = localStorage.getItem('r-shell-web-approved:' + id);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(store.exportConnections()).not.toContain(digest);
    store.updateConnection(id, webConnectionFields(other));
    launch();
    expect((await screen.findByRole('alertdialog')).textContent).toContain(other);
    expect(openUrl).toHaveBeenCalledTimes(2);
  });

  it('checks again after the dialog and refuses a URL changed during confirmation', async () => {
    launch();
    await screen.findByRole('alertdialog');
    store.updateConnection(id, webConnectionFields(other));
    confirm();
    expect(error).toHaveBeenCalledWith('The address changed. Open the connection again.');
    expect(openUrl).not.toHaveBeenCalled();
    expect(store.getConnection(id)?.lastConnected).toBeUndefined();
  });

  it('waits for explicit saves and coalesces simultaneous attempts until the opener returns', async () => {
    let complete!: () => void;
    openUrl.mockReturnValueOnce(new Promise<void>(resolve => { complete = resolve; }));
    rememberWebAddress(id, url);
    launch();
    launch();
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(url));
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(store.getConnection(id)?.lastConnected).toBeUndefined();
    await act(async () => { complete(); });
    expect(store.getConnection(id)?.lastConnected).toBeTruthy();
  });

  it('does not persist consent or expose native error details after a failed launch', async () => {
    openUrl.mockRejectedValueOnce(new Error('Cannot open ' + url));
    launch();
    fireEvent.click(await screen.findByRole('checkbox'));
    confirm();
    await waitFor(() => expect(error).toHaveBeenCalledWith('Could not open the system browser.'));
    expect(store.getConnection(id)?.lastConnected).toBeUndefined();
    launch();
    await screen.findByRole('alertdialog');
    confirm();
    await waitFor(() => expect(store.getConnection(id)?.lastConnected).toBeTruthy());
    launch();
    await screen.findByRole('alertdialog');
    expect(openUrl).toHaveBeenCalledTimes(2);
  });

  it('does not report a browser failure if writing local history fails', async () => {
    const history = vi.spyOn(store, 'updateLastConnected').mockImplementationOnce(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    try {
      launch();
      await screen.findByRole('alertdialog');
      confirm();
      await waitFor(() => expect(history).toHaveBeenCalledWith(id));
      expect(openUrl).toHaveBeenCalledExactlyOnceWith(url);
      expect(error).not.toHaveBeenCalled();
    } finally { history.mockRestore(); }
  });

  it('refuses unsupported routes from a damaged store', () => {
    const entry = store.getConnection(id)!;
    localStorage.setItem('r-shell-connections', JSON.stringify([{ ...entry, web: { url, route: { kind: 'ssh' } } }]));
    launch();
    expect(error).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(openUrl).not.toHaveBeenCalled();
  });
});
