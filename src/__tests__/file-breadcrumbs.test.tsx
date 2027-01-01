import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FileBreadcrumbs } from '@/components/file-breadcrumbs';
import { localBreadcrumbSegments } from '@/lib/file-entry-types';

describe('FileBreadcrumbs', () => {
  it.each([
    ['/home/user/a-long-prefix/配置/traces/worker/output', '/配置'],
    ['C:\\Users\\user\\a-long-prefix\\配置\\traces\\worker\\output', '\\配置'],
  ])('keeps each collapsed directory name visible and navigates to its full path in %s', async (path, suffix) => {
    const segments = localBreadcrumbSegments(path);
    const target = segments.find(item => item.label === '配置')!.path;
    const onNavigate = vi.fn();
    render(<FileBreadcrumbs segments={segments} onNavigate={onNavigate} onEdit={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Parent folders' }), { key: 'ArrowDown' });
    const item = await screen.findByRole('menuitem', { name: target });
    expect(item.textContent).toBe(target);
    const leaf = screen.getByText(suffix);
    expect(leaf.classList.contains('shrink-0')).toBe(true);
    fireEvent.click(item);
    expect(onNavigate).toHaveBeenCalledWith(target);
  });
});
