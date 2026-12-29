import { expect, test, type Page } from '@playwright/test';

const DEMO = new URL('../apps/demo/dist/index.html', import.meta.url).href;

async function open(page: Page): Promise<void> {
  await page.goto(DEMO);
  // The database starts inside the page, which takes a few seconds.
  await expect(page.getByText('Real sign-in is not built yet')).toBeVisible({ timeout: 60_000 });
}
const signInAs = (page: Page, who: string) => page.getByLabel('About this demo').getByRole('button', { name: who }).click();

test('a week goes from confirmed totals to a sent payment, all inside one file', async ({ page }) => {
  test.setTimeout(120_000);
  const requests: string[] = [];
  page.on('request', (r) => r.url().startsWith('http') && requests.push(r.url()));
  await open(page);
  const main = page.locator('main');

  const confirm = main.getByRole('button', { name: /^Confirm/ });
  await signInAs(page, 'Dana');
  await confirm.click();
  await expect(confirm).toHaveCount(0);
  await signInAs(page, 'Ravi');
  await expect(confirm).toHaveCount(2);
  await confirm.first().click();
  await expect(confirm).toHaveCount(1);
  await confirm.click();
  await expect(confirm).toHaveCount(0);

  await signInAs(page, 'Sam');
  const flagged = page.getByRole('region', { name: 'Flagged payments' });
  const notes = flagged.getByPlaceholder('Note (required)');
  await expect(notes).toHaveCount(6);
  for (let left = 6; left > 0; left--) {
    await notes.first().fill('Checked with the lead');
    // The first flag is a missing payout account, which can only be held.
    await flagged.getByRole('button', { name: left === 6 ? /^Hold / : /^Include / }).first().click();
    await expect(notes).toHaveCount(left - 1);
  }
  await main.getByRole('button', { name: /^Approve batch: pay 9 contractors/ }).click();
  await page.getByRole('button', { name: 'Approve and queue payouts' }).click();
  await expect(main.getByText('Approved by Sam Finance')).toBeVisible();

  await signInAs(page, 'Amara');
  await expect(main.getByText('Sending by PayPal on Thursday')).toBeVisible();
  await signInAs(page, 'Skip to payday');
  await expect(main.getByText('Sent', { exact: true })).toBeVisible();
  expect(requests, 'nothing leaves the browser').toEqual([]);
});

test('the demo fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await open(page);
  for (const who of ['Dana', 'Sam', 'Amara']) {
    await signInAs(page, who);
    await expect(page.locator('main h1')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), who).toBeLessThanOrEqual(0);
  }
});
