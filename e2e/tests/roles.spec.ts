import { expect, test, type Browser, type Page } from '@playwright/test';
import { testPassword } from '../support/credentials.js';
import { E2E } from '../support/stack.js';

/**
 * Roles in the web app (docs/decisions.md RO1–RO11): each role sees only its own pages, a typed
 * address leads back home without loading anything, and disabling an account ends its session.
 * Steps share state and run in order. What the API refuses is tested in apps/api.
 */
test.describe.configure({ mode: 'serial' });

const COORDINATOR = { username: 'e2e.coordinator', name: 'Test Coordinator', role: 'Coordinator' };
const TRAINER = { username: 'e2e.trainer', name: 'Test Trainer', role: 'Trainer' };

let admin: Page;
let coordinator: Page;
let trainer: Page;

async function newPage(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

async function signIn(page: Page, identifier: string, password: string) {
  await page.goto('/login');
  await page.getByLabel(/Username or student ID/).fill(identifier);
  await page.locator('input[name=password]').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

const menu = (page: Page) => page.getByRole('navigation', { name: 'Main' }).getByRole('link');

/** API requests under /admin that the page sends from now on, and any the API refuses. */
function watchApi(page: Page) {
  const paths: string[] = [];
  const refused: string[] = [];
  page.on('request', (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.startsWith('/api/v1/admin/')) paths.push(pathname.replace('/api/v1', ''));
  });
  page.on('response', (r) => {
    if (r.status() === 403) refused.push(new URL(r.url()).pathname);
  });
  return { paths, refused };
}

/**
 * Gives a page time to send whatever else it would send. Not 'networkidle': a signed-in page keeps
 * its live connection open, so that never comes.
 */
async function settled(page: Page) {
  await page.waitForLoadState('load');
  await page.waitForTimeout(1_000);
}

/** Creates a staff account in the web app and returns its temporary password. */
async function createAccount(account: typeof COORDINATOR): Promise<string> {
  await admin.getByRole('button', { name: 'New account' }).click();
  const form = admin.getByRole('dialog', { name: 'New staff account' });
  await form.getByLabel(/^Name/).fill(account.name);
  await form.getByLabel(/^Username/).fill(account.username);
  await form.getByLabel(/^Role/).selectOption({ label: account.role });
  await form.getByRole('button', { name: 'Create account' }).click();

  const shown = admin.getByRole('dialog', { name: 'Temporary password' });
  await expect(shown).toContainText(account.username);
  const code = shown.locator('code');
  await expect(code).toHaveText(/^•{12,}$/); // hidden until asked for
  await shown.getByRole('button', { name: 'Show password' }).click();
  const password = (await code.textContent())!.trim();
  await shown.getByRole('button', { name: 'Done' }).click();
  await expect(shown).toHaveCount(0);
  expect(await admin.content()).not.toContain(password);
  await expect(row(account.username)).toContainText(account.role);
  return password;
}

const row = (username: string) =>
  admin.getByRole('row').filter({ has: admin.getByText(username, { exact: true }) });

/** First sign-in with the temporary password: a new one must be chosen before anything else. */
async function firstSignIn(page: Page, username: string, temporary: string) {
  const next = testPassword(username);
  await signIn(page, username, temporary);
  await expect(page).toHaveURL(/\/change-password$/);
  await page.locator('input[name=currentPassword]').fill(temporary);
  await page.locator('input[name=newPassword]').fill(next);
  await page.locator('input[name=confirm]').fill(next);
  await page.getByRole('button', { name: 'Save and continue' }).click();
}

test.beforeAll(async ({ browser }) => {
  admin = await newPage(browser);
  coordinator = await newPage(browser);
  trainer = await newPage(browser);
});

test.afterAll(async () => {
  for (const page of [admin, coordinator, trainer]) await page?.context().close();
});

test('1. the Admin has account pages only; a typed academic address goes back', async () => {
  const api = watchApi(admin);
  await signIn(admin, E2E.adminUser, E2E.adminPassword);
  await expect(admin).toHaveURL(/\/admin\/users$/);
  await expect(admin.getByRole('heading', { name: 'Staff accounts' })).toBeVisible();
  await expect(menu(admin)).toHaveText(['Staff accounts', 'Student accounts', 'Audit log']);

  for (const path of [
    '/admin/generations',
    '/admin',
    '/admin/students',
    '/admin/sync',
    '/admin/followup',
  ]) {
    await admin.goto(path);
    await expect(admin, path).toHaveURL(/\/admin\/users$/);
    await expect(admin.getByRole('heading', { name: 'Staff accounts' })).toBeVisible();
  }
  for (const [link, heading] of [
    ['Student accounts', 'Student accounts'],
    ['Audit log', 'Audit log'],
  ] as const) {
    await menu(admin).filter({ hasText: link }).click();
    await expect(admin.getByRole('heading', { name: heading })).toBeVisible();
    await expect(admin.getByText('Could not load this data')).toHaveCount(0);
  }
  await settled(admin);
  // Nothing of a refused page loaded, not even for a moment.
  const allowed = /^\/admin\/(users|student-accounts|audit-logs)(\/|$)/;
  expect(api.paths.filter((p) => !allowed.test(p))).toEqual([]);
  expect(api.refused).toEqual([]);
});

test('2. the Admin can change only the name of their own account', async () => {
  await admin.goto('/admin/users');
  const own = row(E2E.adminUser);
  await expect(own).toContainText('This is your own account');
  for (const name of [/^Reset password/, /^Disable/]) {
    await expect(own.getByRole('button', { name })).toBeDisabled();
  }
  await own.getByRole('button', { name: /^Edit/ }).click();
  const form = admin.getByRole('dialog');
  await expect(form.getByLabel(/^Role/)).toBeDisabled();
  await form.getByLabel(/^Name/).fill('Test Admin');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await expect(form).toHaveCount(0);
  await expect(own).toContainText('Test Admin');
});

test('3. a new coordinator changes the password and gets the academic menu', async () => {
  const temporary = await createAccount(COORDINATOR);
  const api = watchApi(coordinator);
  await firstSignIn(coordinator, COORDINATOR.username, temporary);
  await expect(coordinator).toHaveURL(/\/admin$/);
  await expect(coordinator.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  await expect(menu(coordinator)).toHaveText([
    'Dashboard',
    'Generations',
    'Students',
    'Follow-up',
    'Subject monitoring',
    'Sync center',
    'Transcript settings',
    'Audit log',
  ]);
  await coordinator.goto('/admin/users');
  await expect(coordinator).toHaveURL(/\/admin$/);
  await menu(coordinator).filter({ hasText: 'Students' }).click();
  await expect(coordinator.getByText(/ask the Admin/)).toBeVisible();
  await expect(coordinator.getByRole('button', { name: 'Issue credentials' })).toHaveCount(0);
  await settled(coordinator);
  expect(api.refused).toEqual([]);
});

test('4. a username already used is refused in plain words', async () => {
  await admin.getByRole('button', { name: 'New account' }).click();
  const form = admin.getByRole('dialog', { name: 'New staff account' });
  await form.getByLabel(/^Name/).fill('Another Person');
  await form.getByLabel(/^Username/).fill(COORDINATOR.username);
  await form.getByLabel(/^Role/).selectOption({ label: 'Trainer' });
  await form.getByRole('button', { name: 'Create account' }).click();
  await expect(form.getByText(/This username is already used/)).toBeVisible();
  await admin.keyboard.press('Escape');
  await expect(form).toHaveCount(0);
});

test('5. a trainer lands on Follow-up and sees no academic page', async () => {
  const temporary = await createAccount(TRAINER);
  const api = watchApi(trainer);
  await firstSignIn(trainer, TRAINER.username, temporary);
  await expect(trainer).toHaveURL(/\/admin\/followup$/);
  await expect(trainer.getByRole('heading', { name: 'Follow-up', level: 1 })).toBeVisible();
  await expect(menu(trainer)).toHaveText(['Follow-up', 'Find a student']);
  for (const path of ['/admin', '/admin/students', '/admin/users', '/student']) {
    await trainer.goto(path);
    await expect(trainer, path).toHaveURL(/\/admin\/followup$/);
  }
  await menu(trainer).filter({ hasText: 'Find a student' }).click();
  await expect(trainer.getByRole('heading', { name: 'Find a student' })).toBeVisible();
  await settled(trainer);
  expect(api.paths.filter((p) => !p.startsWith('/admin/followup/'))).toEqual([]);
  expect(api.refused).toEqual([]);
});

test('6. a role change is confirmed and signs the person out', async () => {
  await row(TRAINER.username).getByRole('button', { name: /^Edit/ }).click();
  await admin.getByRole('dialog').getByLabel(/^Role/).selectOption({ label: 'Manager' });
  await admin.getByRole('dialog').getByRole('button', { name: 'Save changes' }).click();
  const confirm = admin.getByRole('dialog', { name: /Change the role of/ });
  await expect(confirm).toContainText('From Trainer to Manager.');
  await expect(confirm).toContainText('They are signed out everywhere');
  await confirm.getByRole('button', { name: 'Change role' }).click();
  await expect(row(TRAINER.username)).toContainText('Manager');
  await expect(trainer).toHaveURL(/\/login/);
});

test('7. disabling a signed-in coordinator ends the session at once', async () => {
  await row(COORDINATOR.username)
    .getByRole('button', { name: /^Disable/ })
    .click();
  const dialog = admin.getByRole('alertdialog');
  await expect(dialog).toContainText('signed out everywhere');
  await dialog.getByRole('button', { name: 'Disable account' }).click();
  await expect(row(COORDINATOR.username)).toContainText('Disabled');
  // No click in the coordinator's browser.
  await expect(coordinator).toHaveURL(/\/login/);
  await signIn(coordinator, COORDINATOR.username, testPassword(COORDINATOR.username));
  await expect(coordinator.getByText(/This account is disabled/)).toBeVisible();
});

test('8. the account pages fit a phone', async () => {
  await admin.setViewportSize({ width: 390, height: 844 });
  for (const path of ['/admin/users', '/admin/student-accounts']) {
    await admin.goto(path);
    await expect(admin.getByRole('heading', { level: 1 })).toBeVisible();
    await settled(admin);
    const width = await admin.evaluate<number>('document.documentElement.scrollWidth');
    expect(width, `${path} scrolls sideways`).toBeLessThanOrEqual(390);
  }
});

test('9. a tab left open by a Manager shows nothing of theirs once an Admin signs in beside it', async ({
  browser,
}) => {
  const context = await browser.newContext();
  // The second tab was already on the sign-in form when the Manager signed in.
  const second = await context.newPage();
  await second.goto('/login');
  await expect(second.locator('input[name=password]')).toBeVisible();
  const first = await context.newPage();
  await signIn(first, E2E.managerUser, E2E.managerPassword);
  await expect(first).toHaveURL(/\/admin$/);
  await first.goto('/admin/audit');
  await expect(first.getByText(/configuration change/)).toBeVisible(); // the Manager's full log
  // Gone after a full page load, which also drops every cached query of the Manager.
  await first.evaluate('window.loadedByManager = true');

  await second.getByLabel(/Username or student ID/).fill(E2E.adminUser);
  await second.locator('input[name=password]').fill(E2E.adminPassword);
  await second.getByRole('button', { name: 'Sign in' }).click();
  await expect(second).toHaveURL(/\/admin\/users$/);

  // Coming back to the first tab (Playwright's tabs are always visible, so the event is sent here).
  await first.evaluate("document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))");
  await expect(menu(first)).toHaveText(['Staff accounts', 'Student accounts', 'Audit log']);
  await expect(first.getByRole('heading', { name: 'Audit log' })).toBeVisible();
  await expect(first.getByText(/configuration change/)).toHaveCount(0);
  await expect.poll(() => first.evaluate('window.loadedByManager ?? null')).toBeNull();
  await context.close();
});
