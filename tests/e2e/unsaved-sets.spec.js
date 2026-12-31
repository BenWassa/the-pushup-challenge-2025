import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { approveEmail, signInWithGoogle } from './googleSignIn.js';

const appPath = '/the-pushup-challenge-2025/';
const total = (page) => page.getByTestId('primary-total').locator('strong');
const journal = (page) =>
  page.evaluate(() =>
    Object.entries(localStorage)
      .filter(([key]) => key.startsWith('pushup:v2:pending:'))
      .map(([key, value]) => ({ key, ...JSON.parse(value) }))
      .sort((a, b) => a.order - b.order)
  );
const amounts = (entries) => entries.map((entry) => entry.operations[0].record.amount);
const commits = '**/documents:commit*';
const add = (page, amount) =>
  page.getByRole('button', { name: `Add ${amount} push-ups`, exact: true }).click();

async function openSignedIn(page, request, name) {
  const email = `${name}-${Date.now()}@example.test`;
  await approveEmail(request, email);
  await page.goto(appPath);
  await signInWithGoogle(page, email);
  await expect(page.getByRole('button', { name: 'Add 20 push-ups', exact: true })).toBeEnabled();
}

test('several taps during a slow save survive closing the app and are each saved once', async ({
  page,
  request,
}) => {
  await openSignedIn(page, request, 'slow');
  await page.route(commits, () => {}); // the save never finishes
  for (const amount of [20, 10, 25]) await add(page, amount);
  await expect(total(page)).toHaveText('55');
  expect(amounts(await journal(page))).toEqual([20, 10, 25]);

  await page.unroute(commits);
  await page.reload();
  await expect(total(page)).toHaveText('55');
  await expect(page.locator('.app-shell')).toHaveAttribute('data-save-state', 'saved');
  expect(await journal(page)).toEqual([]);
  await page.reload();
  await expect(total(page)).toHaveText('55');
  await page.getByRole('button', { name: 'History' }).click();
  await expect(page.getByRole('button', { name: /^Edit set of/ })).toHaveCount(3);
});

test('sets behind a failed save are listed as unsaved and one Retry sends them all', async ({
  page,
  request,
}) => {
  await openSignedIn(page, request, 'queue');
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  await page.route(commits, async (route) => {
    await held;
    await route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'no' } }),
    });
  });
  for (const amount of [20, 10, 25]) await add(page, amount);
  await expect(total(page)).toHaveText('55');
  release();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('3 sets not saved yet');
  await expect(alert.getByRole('listitem')).toHaveText([
    /: 20 push-ups$/,
    /: 10 push-ups$/,
    /: 25 push-ups$/,
  ]);
  await expect(total(page)).toHaveText('0');
  await page.setViewportSize({ width: 320, height: 844 });
  const findings = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(findings.violations).toEqual([]);

  await page.unroute(commits);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.locator('.app-shell')).toHaveAttribute('data-save-state', 'saved');
  await expect(total(page)).toHaveText('55');
  await expect(alert).toHaveCount(0);
  expect(await journal(page)).toEqual([]);
});

test('a set left behind by v1.15.1 is saved, and one from a closed year is named', async ({
  page,
  request,
}) => {
  await openSignedIn(page, request, 'upgrade');
  await page.route(commits, () => {});
  await add(page, 20);
  await expect.poll(async () => (await journal(page)).length).toBe(1);
  const closedYear = new Date().getUTCFullYear() - 2;
  await page.evaluate((year) => {
    const [key] = Object.keys(localStorage).filter((k) => k.startsWith('pushup:v2:pending:'));
    const entry = JSON.parse(localStorage.getItem(key));
    // Exactly what v1.15.1 wrote: no order or date beside the operation.
    const old = { ownerUid: entry.ownerUid, year: entry.year, operations: entry.operations };
    localStorage.setItem(key, JSON.stringify(old));
    const id = 'closed-year-set';
    const record = {
      ...entry.operations[0].record,
      id,
      lastOperationId: id,
      amount: 15,
      challengeYear: year,
      localDate: `${year}-12-31`,
      phase: 'OFF_SEASON',
    };
    localStorage.setItem(
      key.replace(`:${entry.year}:${entry.operations[0].id}`, `:${year}:${id}`),
      JSON.stringify({
        ownerUid: entry.ownerUid,
        year,
        operations: [{ type: 'add', id, operationId: id, record }],
      })
    );
  }, closedYear);
  await page.unroute(commits);
  await page.reload();
  await expect(total(page)).toHaveText('20');
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('1 set could not be saved');
  await expect(alert).toContainText(`December 31, ${closedYear}: 15 push-ups`);
  // It never blocks new sets.
  await add(page, 10);
  await expect(total(page)).toHaveText('30');
  await alert.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(alert).toHaveCount(0);
  await expect.poll(async () => (await journal(page)).length).toBe(0);
});

test('an app left open over New Year moves to the new year and dates each set at the tap', async ({
  page,
}) => {
  await page.clock.install({ time: new Date('2027-01-01T04:58:00Z') }); // 23:58 in Toronto
  await page.goto(`${appPath}?mode=demo`);
  await expect(page.getByRole('heading', { name: 'PushUp 2026' })).toBeVisible();
  await add(page, 20);
  await expect(total(page)).toHaveText('20');

  // Seconds after midnight, before the app's clock has refreshed: this is a 1 January set.
  await page.clock.pauseAt(new Date('2027-01-01T04:59:55Z'));
  await page.clock.setFixedTime(new Date('2027-01-01T05:00:05Z'));
  await expect(page.getByRole('heading', { name: 'PushUp 2026' })).toBeVisible();
  await add(page, 10);
  await expect(page.getByRole('heading', { name: 'PushUp 2027' })).toBeVisible();
  await expect(total(page)).toHaveText('10');
  await expect(page.getByTestId('phase-patch')).toContainText('Current phase: Training');
  await expect(
    page.getByRole('button', { name: /^Thursday, December 31, 2026: 20 push-ups/ })
  ).toBeVisible();
});

test('the year also changes by itself, without a tap', async ({ page }) => {
  await page.clock.install({ time: new Date('2027-01-01T04:59:00Z') });
  await page.goto(`${appPath}?mode=demo`);
  await expect(page.getByRole('heading', { name: 'PushUp 2026' })).toBeVisible();
  await page.clock.fastForward('02:00');
  await expect(page.getByRole('heading', { name: 'PushUp 2027' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add 10 push-ups' })).toBeEnabled();
});
