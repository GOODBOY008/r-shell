import { expect, test } from '@playwright/test';

test.use({
  baseURL: process.env.PLAYWRIGHT_TEST_BASE_URL ?? 'http://localhost:1420',
  contextOptions: { reducedMotion: 'reduce' },
});

test('workspace navigation stays in one row with consistent icons as the sidebar resizes', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('r-shell-language', 'en'));
  await page.goto('/');
  const sidebar = page.locator('#left-sidebar');
  const sections = sidebar.getByRole('tablist', { name: 'Workspace sections' });
  const tabs = sections.getByRole('tab');
  await expect(tabs).toHaveText(['Connections', 'Dashboards', 'Workspaces']);
  await sections.getByRole('tab', { name: 'Connections' }).press('ArrowRight');
  await expect(sections.getByRole('tab', { name: 'Dashboards' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowRight');
  await expect(sections.getByRole('tab', { name: 'Workspaces' })).toHaveAttribute('aria-selected', 'true');
  const save = sidebar.getByRole('button', { name: 'Save current workspace' });
  await expect(save).toBeDisabled();
  await expect(sidebar.getByText('Open a saved connection, local terminal or dashboard to save your first workspace.')).toBeVisible();

  for (const width of [220, 260, 460]) {
    // Resize just the panel to exercise the container queries at a fixed window size.
    await sidebar.evaluate((panel, px) => { panel.style.flex = `0 0 ${px}px`; }, width);
    await expect(tabs.locator('svg:visible')).toHaveCount(3);
    const boxes = await tabs.evaluateAll(nodes => nodes.map(node => {
      const { top, width } = node.getBoundingClientRect();
      const label = node.querySelector('span')!;
      return { top, width, labelWidth: label.clientWidth, overflow: label.scrollWidth - label.clientWidth };
    }));
    for (const box of boxes) {
      expect(box.top).toBe(boxes[0].top);
      expect(Math.abs(box.width - boxes[0].width)).toBeLessThan(1);
      expect(box.labelWidth).toBeGreaterThan(1);
      expect(box.overflow).toBe(0);
    }
    const { height, overflow } = await save.evaluate(button => ({
      height: button.getBoundingClientRect().height,
      overflow: button.scrollWidth - button.clientWidth,
    }));
    expect(height).toBeGreaterThanOrEqual(36);
    expect(overflow).toBe(0);
  }
});
