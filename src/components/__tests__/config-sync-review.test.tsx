import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfigSyncRuntime, SyncChangeList } from '../config-sync-review';

vi.mock('@/lib/config-sync/controller', () => {
  const connection = (url: string) => ({ protocol: 'WEB', web: { url, route: { kind: 'direct' } } });
  const state = {
    reviewOpen: true,
    preview: {
      planId: 'plan', changes: [], upgradeRequired: true,
      reviewLogin: (choices: Record<string, string>) => ({
        consent: { planId: 'plan', choices, affected: ['connections/b'] },
        changes: choices['@relationships'] === 'remote'
          ? [{ owner: 'Production', endpoint: 'user@gate:22', effect: 'removed' }] : [],
      }),
      conflicts: [
        { key: 'connections/a', local: connection('https://example.org/hosts?team=private#sensitive'),
          remote: connection('https://example.org/alerts?team=other') },
        { key: '@relationships', local: { 'connections/b': connection('https://example.org/ops#secret') },
          remote: { 'connections/b': connection('https://user:pw@example.org/') } },
      ],
    },
  };
  return { getSyncView: () => state, subscribeSync: () => () => {}, startConfigSync: vi.fn(), discardSyncPreview: vi.fn() };
});

afterEach(cleanup);

it('groups pending changes by type and shows their target without exposing the payload', () => {
  render(<SyncChangeList preview={{
    planId: 'plan', firstSync: false, upgradeRequired: false, conflicts: [],
    changes: [
      { key: 'connections/a', action: 'add', target: 'remote' },
      { key: 'connections/b', name: 'Old server', action: 'delete', target: 'local' },
    ],
    snapshot: { version: 8, vaultId: 'example', revision: 1, tombstones: [], records: {
      'connections/a': { name: 'Loopback', notes: 'private notes' },
    } },
  }} />);
  expect(screen.getByText('Connections (2)')).toBeTruthy();
  expect(screen.getByText('Loopback').closest('li')?.textContent).toContain('Add · Cloud');
  expect(screen.getByText('Old server').closest('li')?.textContent).toContain('Delete · This device');
  expect(screen.queryByText(/private notes/)).toBeNull();
});

it('warns that format upgrades affect SSH even when no changes are listed', () => {
  render(<ConfigSyncRuntime />);
  expect(screen.getByText(/Update R-Shell on all devices/).textContent).toContain('SSH edits');
});

it('shows paths but hides private URL details in individual and grouped sync conflicts', () => {
  render(<ConfigSyncRuntime />);
  const text = screen.getByRole('dialog').textContent;
  expect(text).toContain('https://example.org/hosts?…#…');
  expect(text).toContain('https://example.org/alerts?…');
  expect(text).toContain('https://example.org/ops#…');
  expect(text).not.toMatch(/team=|private|sensitive|secret|user:pw/);
});

it('requires a fresh decision after changing either conflict choice', () => {
  render(<ConfigSyncRuntime />);
  const apply = screen.getByRole('button', { name: 'Apply and sync' });
  const local = screen.getAllByRole('radio', { name: 'This device' });
  const remote = screen.getAllByRole('radio', { name: 'Cloud' });
  fireEvent.click(local[0]);
  fireEvent.click(remote[1]);
  expect(screen.getByText(/user@gate:22/)).toBeTruthy();
  expect(apply).toHaveProperty('disabled', true);
  const checkbox = screen.getByRole('checkbox', { name: 'Allow these changes' });
  fireEvent.click(checkbox);
  expect(apply).toHaveProperty('disabled', false);
  fireEvent.click(remote[0]);
  expect(checkbox).toHaveProperty('checked', false);
  expect(apply).toHaveProperty('disabled', true);
  fireEvent.click(local[1]);
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(apply).toHaveProperty('disabled', false);
});
