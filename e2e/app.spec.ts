import { expect, test } from '@playwright/test';

test('a reviewer approves a task and it leaves the queue, on the real server', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /^Ana, reviewer/ }).click();
  await expect(page.getByRole('heading', { name: 'Review queue' })).toBeVisible();

  const task = page.locator('main h2').first();
  const id = ((await task.textContent()) ?? '').split(' ')[0] as string;
  expect(id).toMatch(/^T-\d+$/);
  await page.getByRole('button', { name: /^Approve/ }).click();
  await expect(task).not.toContainText(id);
  await expect(page.locator('main').getByText(id)).toHaveCount(0);
});
