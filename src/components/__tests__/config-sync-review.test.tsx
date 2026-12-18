import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfigSyncRuntime } from '../config-sync-review';

vi.mock('@/lib/config-sync/controller', () => {
  const connection = (url: string) => ({ protocol: 'WEB', web: { url, route: { kind: 'direct' } } });
  const state = {
    reviewOpen: true,
    preview: {
      planId: 'plan', changes: [], upgradeRequired: true,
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
