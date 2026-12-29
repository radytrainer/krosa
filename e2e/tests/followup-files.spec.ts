import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { applyGradeDefaults, applyTermDefaults, createPrismaClient } from '@ssrs/database';
import { assertTestDatabaseUrl } from '@ssrs/database/testing';
import { FOLLOWUP_FILE_MAX_BYTES } from '@ssrs/shared';
import { loadRootEnv } from '@ssrs/shared/node';
import { testPassword } from '../support/credentials.js';
import { EICAR, docx, pdf, png } from '../support/files.js';
import { E2E, ROOT, WEB_URL, serviceEnv } from '../support/stack.js';

/**
 * Photo and files of a follow-up card (docs/plan-student-followup.md §7), stored in a folder with a
 * simulated virus scan. Self-contained: seeds its own generation (FUF2027, one made-up student) in
 * ssrs_test. Steps share state and run in order. The rules of the API are tested in apps/api.
 */
test.describe.configure({ mode: 'serial' });

const GEN = { code: 'FUF2027', name: 'Files test 2027' };
const STUDENT = { code: 'FUF-0001', name: 'FUF Student 001' };
const TRAINER = { username: 'e2e.files.trainer', name: 'Files Trainer' };
/** Khmer, and long enough to wrap on a phone. */
const PLAN = 'ផែនការតាមដាននិស្សិតសម្រាប់ឆមាសទីមួយ និងកំណត់ចំណាំរបស់គ្រូបង្វឹក.docx';
const BIG = 'exactly-ten-megabytes.pdf';
const INFECTED = 'infected.pdf';
/** The scan, the worker's turn (15 s) and the page's next look (5 s). */
const SCANNED = { timeout: 60_000 };

let generationId = '';
let studentId = '';
let cardId = '';
let trainer: Page;
let manager: Page;

function db() {
  loadRootEnv();
  return createPrismaClient({
    connectionString: assertTestDatabaseUrl(process.env['TEST_DATABASE_URL']),
    poolMax: 1,
  });
}

async function seed(): Promise<void> {
  const prisma = db();
  try {
    const gen = await prisma.generation.create({
      data: {
        ...GEN,
        startDate: new Date('2030-01-07'),
        terms: { create: [1, 2, 3, 4, 5].map((n) => ({ number: n, name: `Term ${n}` })) },
      },
    });
    generationId = gen.id;
    await applyTermDefaults(prisma, gen.id);
    await applyGradeDefaults(prisma, gen.id);
    const user = await prisma.user.create({
      data: {
        username: STUDENT.code,
        role: 'STUDENT',
        status: 'PENDING',
        passwordHash: '!locked:qa',
      },
    });
    const student = await prisma.student.create({
      data: {
        studentCode: STUDENT.code,
        userId: user.id,
        generationId: gen.id,
        fullName: STUDENT.name,
      },
    });
    studentId = student.id;
  } finally {
    await prisma.$disconnect();
  }
}

/** A Trainer through the real CLI, as global setup creates the Manager and the Admin. */
function createTrainer(): void {
  const run = spawnSync(
    process.execPath,
    [
      'apps/api/dist/cli/create-admin.js',
      ...['--username', TRAINER.username, '--display-name', TRAINER.name, '--role', 'trainer'],
    ],
    { cwd: ROOT, env: serviceEnv(), input: testPassword(TRAINER.username), encoding: 'utf8' },
  );
  if (run.status !== 0) throw new Error(`create-admin failed: ${run.stderr || run.stdout}`);
}

async function signIn(page: Page, username: string, password: string) {
  await page.goto('/login');
  await page.getByLabel(/Username or student ID/).fill(username);
  await page.locator('input[name=password]').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/** Asks the API with the session of a signed-in page. */
async function api(page: Page, method: string, path: string, data?: unknown) {
  const cookies = await page.context().cookies();
  return page.request.fetch(`/api/v1${path}`, {
    method,
    headers: {
      Origin: WEB_URL,
      'X-CSRF-Token': cookies.find((c) => c.name === 'ssrs_csrf')?.value ?? '',
    },
    ...(data === undefined ? {} : { data }),
  });
}

const files = (page: Page) => page.getByRole('list', { name: 'Files', exact: true });
const row = (list: Locator, name: string) => list.getByRole('listitem').filter({ hasText: name });
const photo = (page: Page) => page.getByRole('img', { name: `Photo of ${STUDENT.name}` });
const uploadButton = (page: Page) => page.getByRole('button', { name: 'Upload file' });
/** Opens the "…" menu of a file (or of the photo) and gives its items. */
async function menu(from: Page | Locator, page: Page, name: string | RegExp = /^Actions for/) {
  await from.getByRole('button', { name }).click();
  return page.getByRole('menu').getByRole('menuitem');
}
const refusal = (page: Page) => page.getByRole('alert').filter({ hasText: 'Not uploaded' });

/** Clicks a button that opens the file dialog, and chooses a file. */
async function pick(page: Page, button: Locator, name: string, buffer: Buffer, mimeType = '') {
  const chooser = page.waitForEvent('filechooser');
  await button.click();
  await (await chooser).setFiles({ name, mimeType, buffer });
}

test.beforeAll(async ({ browser }) => {
  await seed();
  createTrainer();
  trainer = await (await browser.newContext()).newPage();
  manager = await (await browser.newContext()).newPage();
  await signIn(trainer, TRAINER.username, testPassword(TRAINER.username));
  await expect(trainer).toHaveURL(/\/admin\/followup$/);
  await signIn(manager, E2E.managerUser, E2E.managerPassword);
  await expect(manager).toHaveURL(/\/admin$/);
  const card = await api(trainer, 'POST', '/admin/followup/cards', {
    studentId,
    doc: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Made-up reason' }] }],
    },
  });
  expect(card.status()).toBe(201);
  cardId = ((await card.json()) as { id: string }).id;
});

test.afterAll(async () => {
  for (const page of [trainer, manager]) await page?.context().close();
});

test('1. a trainer adds a photo and files, and downloads one once it is checked', async () => {
  test.setTimeout(240_000);
  await trainer.goto(`/admin/followup/cards/${cardId}`);
  await expect(trainer.getByText('No photo', { exact: true })).toBeVisible();
  await expect(trainer.getByText('No files yet')).toBeVisible();
  await expect(trainer.getByText(/Word \.docx, Excel \.xlsx, PDF, JPEG or PNG/)).toBeVisible();

  const add = trainer.getByRole('button', { name: 'Add photo' });
  await pick(trainer, add, 'portrait.png', png(300, [20, 90, 160]), 'image/png');
  await expect(photo(trainer)).toBeVisible(SCANNED);
  await expect(photo(trainer)).toHaveJSProperty('naturalWidth', 300);
  await expect(add).toHaveCount(0);

  const plan = docx();
  await pick(trainer, uploadButton(trainer), PLAN, plan);
  const planRow = row(files(trainer), PLAN);
  await expect(planRow).toContainText('Word');
  await expect(planRow).toContainText(TRAINER.name);
  await expect(planRow).toContainText('Ready', SCANNED);
  const download = trainer.waitForEvent('download');
  const own = await menu(planRow, trainer);
  await expect(own).toHaveText(['Download']); // deleting is not the Trainer's
  await own.click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe(PLAN);
  expect(readFileSync(await saved.path()).equals(plan)).toBe(true);
  await expect(trainer).toHaveURL(new RegExp(`/cards/${cardId}$`));

  // The largest file allowed passes the web app's own body limit whole.
  await pick(trainer, uploadButton(trainer), BIG, pdf({ bytes: FOLLOWUP_FILE_MAX_BYTES }));
  await expect(row(files(trainer), BIG)).toContainText('10.0 MB');

  // Deleting and replacing are the Manager's and the Coordinator's.
  await expect(trainer.getByRole('button', { name: 'Photo actions' })).toHaveCount(0);
  const list = (await (
    await api(trainer, 'GET', `/admin/followup/cards/${cardId}/files`)
  ).json()) as {
    files: { id: string }[];
  };
  const refused = await api(trainer, 'DELETE', `/admin/followup/files/${list.files[0]!.id}`);
  expect(refused.status()).toBe(403);
});

test('2. a wrong type, a macro and a too large file are refused; a virus is blocked', async () => {
  test.setTimeout(180_000);
  const button = uploadButton(trainer);
  await pick(trainer, button, 'notes.txt', Buffer.from('made-up'));
  await expect(refusal(trainer)).toContainText('This type of file is not allowed');
  await pick(trainer, button, 'large.pdf', pdf({ bytes: FOLLOWUP_FILE_MAX_BYTES + 1 }));
  await expect(refusal(trainer)).toContainText('over 10 MB');
  // The name says Word; only the server can see the macro.
  await pick(trainer, button, 'macro.docx', docx({ macros: true }));
  await expect(refusal(trainer)).toContainText('contains macros');
  await pick(trainer, button, 'renamed.pdf', Buffer.from('plain text'));
  await expect(refusal(trainer)).toContainText(/not allowed\. Use|cannot be read/);
  for (const name of ['notes.txt', 'large.pdf', 'macro.docx', 'renamed.pdf']) {
    await expect(row(files(trainer), name)).toHaveCount(0);
  }

  await pick(trainer, button, INFECTED, pdf({ text: EICAR }));
  await expect(refusal(trainer)).toHaveCount(0);
  const infected = row(files(trainer), INFECTED);
  await expect(infected).toContainText('Blocked: a virus was found', SCANNED);
  await expect(infected.getByRole('button')).toHaveCount(0); // nothing a Trainer may do with it
});

test('3. a manager replaces the photo and deletes files, both for good', async () => {
  test.setTimeout(180_000);
  await manager.goto(`/admin/followup/cards/${cardId}`);
  await expect(photo(manager)).toBeVisible();
  await expect(manager.getByRole('alertdialog')).toHaveCount(0); // nothing opens by itself
  await expect(manager.getByRole('menu')).toHaveCount(0);
  const photoItems = await menu(manager, manager, 'Photo actions');
  await expect(photoItems).toHaveText(['Replace photo', 'Delete photo']);
  await photoItems.first().click();
  const confirm = manager.getByRole('alertdialog');
  await expect(confirm).toContainText('deleted for good and cannot be restored');
  await expect(confirm).toContainText('the card has no photo');
  const choose = confirm.getByRole('button', { name: 'Choose a new photo' });
  await pick(manager, choose, 'newer.png', png(200, [160, 60, 20]), 'image/png');
  await expect(confirm).toHaveCount(0);
  await expect(photo(manager)).toHaveJSProperty('naturalWidth', 200, SCANNED);

  const bigRow = row(files(manager), BIG);
  await expect(bigRow).toContainText('Ready', SCANNED);
  const items = await menu(bigRow, manager);
  await expect(items).toHaveText(['Download', 'Delete']);
  await items.last().click();
  await expect(confirm).toContainText(BIG);
  await expect(confirm).toContainText('deleted for good and cannot be restored');
  // Cancelling keeps the file and gives the focus back.
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(bigRow.getByRole('button', { name: /^Actions for/ })).toBeFocused();
  await (await menu(bigRow, manager)).last().click();
  await confirm.getByRole('button', { name: 'Delete file' }).click();
  await expect(bigRow).toHaveCount(0);
  // Its button is gone: the focus goes to the section's heading.
  await expect(manager.getByRole('heading', { name: 'Files' }).locator('span')).toBeFocused();

  const infected = row(files(manager), INFECTED);
  const only = await menu(infected, manager);
  await expect(only).toHaveText(['Delete']); // a blocked file cannot be opened
  await only.click();
  await confirm.getByRole('button', { name: 'Delete file' }).click();
  await expect(infected).toHaveCount(0);
  await expect(manager.getByText(/Deleted files|Restore/)).toHaveCount(0);
});

test('4. the board shows the photo, and board and card fit a phone', async ({}, info) => {
  await manager.goto(`/admin/followup/${generationId}`);
  await expect(photo(manager)).toBeVisible();
  await expect(photo(manager)).toHaveJSProperty('naturalWidth', 192);
  await manager.screenshot({ path: info.outputPath('board-laptop.png') });
  await manager.setViewportSize({ width: 390, height: 844 });
  await expect(photo(manager)).toBeVisible();
  const width = () => manager.evaluate<number>('document.documentElement.scrollWidth');
  expect(await width()).toBeLessThanOrEqual(390);
  await manager.screenshot({ path: info.outputPath('board-phone.png') });
  await manager.goto(`/admin/followup/cards/${cardId}`);
  await expect(photo(manager)).toBeVisible();
  await expect(row(files(manager), PLAN)).toBeVisible();
  expect(await width()).toBeLessThanOrEqual(390);
  await manager.screenshot({ path: info.outputPath('card-phone.png') });
  await manager.setViewportSize({ width: 1280, height: 720 });
  await manager.screenshot({ path: info.outputPath('card-laptop.png') });
});

test('5. the student sees nothing of it', async ({ browser }) => {
  const admin = await (await browser.newContext()).newPage();
  const student = await (await browser.newContext()).newPage();
  try {
    await signIn(admin, E2E.adminUser, E2E.adminPassword);
    await expect(admin).toHaveURL(/\/admin\/users$/);
    const issued = await api(admin, 'POST', `/admin/students/${studentId}/reset-password`);
    expect(issued.status()).toBe(200);
    const { temporaryPassword } = (await issued.json()) as { temporaryPassword: string };
    const next = testPassword(STUDENT.code);
    await signIn(student, STUDENT.code, temporaryPassword);
    await expect(student).toHaveURL(/\/change-password$/);
    const asked: string[] = [];
    student.on('request', (r) => asked.push(new URL(r.url()).pathname));
    await student.locator('input[name=currentPassword]').fill(temporaryPassword);
    await student.locator('input[name=newPassword]').fill(next);
    await student.locator('input[name=confirm]').fill(next);
    await student.getByRole('button', { name: 'Save and continue' }).click();
    await expect(student).toHaveURL(/\/student$/);
    await expect(student.getByText(STUDENT.name).filter({ visible: true }).first()).toBeVisible();
    await student.waitForTimeout(1_000);
    await expect(student.locator('body')).not.toContainText(/follow-up|photo|\.docx/i);
    expect(asked.filter((p) => p.includes('followup'))).toEqual([]);

    // The Admin and the student are refused, whatever address they try.
    const listed = await api(manager, 'GET', `/admin/followup/cards/${cardId}/files`);
    const { photo: current } = (await listed.json()) as { photo: { id: string } };
    for (const page of [student, admin]) {
      for (const [method, path] of [
        ['GET', `/admin/followup/cards/${cardId}/files`],
        ['GET', `/admin/followup/files/${current.id}/photo`],
        ['GET', `/admin/followup/files/${current.id}/thumbnail`],
        ['POST', `/admin/followup/files/${current.id}/download`],
      ] as const) {
        expect((await api(page, method, path)).status(), `${method} ${path}`).toBe(403);
      }
    }
  } finally {
    await admin.context().close();
    await student.context().close();
  }
});

test('6. a graduated generation: files can be opened, not changed', async () => {
  const prisma = db();
  try {
    await prisma.generation.update({
      where: { id: generationId },
      data: { startDate: new Date('2020-01-06'), endDate: new Date('2020-12-18') },
    });
  } finally {
    await prisma.$disconnect();
  }
  await manager.goto(`/admin/followup/cards/${cardId}`);
  await expect(manager.getByText('Read-only', { exact: true })).toBeVisible();
  await expect(photo(manager)).toBeVisible();
  await expect(
    manager.getByRole('button', { name: /^(Add photo|Upload|Photo actions)/ }),
  ).toHaveCount(0);
  const download = manager.waitForEvent('download');
  const items = await menu(row(files(manager), PLAN), manager);
  await expect(items).toHaveText(['Download']);
  await items.click();
  expect((await download).suggestedFilename()).toBe(PLAN);
});
