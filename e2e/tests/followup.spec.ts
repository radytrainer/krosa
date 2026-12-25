import { spawnSync } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';
import { applyGradeDefaults, applyTermDefaults, createPrismaClient } from '@ssrs/database';
import { assertTestDatabaseUrl } from '@ssrs/database/testing';
import { loadRootEnv } from '@ssrs/shared/node';
import { testPassword } from '../support/credentials.js';
import { E2E, ROOT, serviceEnv } from '../support/stack.js';

/**
 * Follow-up in the web app (docs/plan-student-followup.md §6): a Trainer finds a student, adds a
 * card and comments; a Manager assigns the tutor and moves the card. Self-contained: seeds its own
 * generation (FUP2027, made-up students FUP-0001…0003) in ssrs_test. Steps share state and run in
 * order. What the API refuses, and that students never see a card, is tested in apps/api.
 */
test.describe.configure({ mode: 'serial' });

const GEN = { code: 'FUP2027', name: 'Follow-up 2027' };
const TRAINER = { username: 'e2e.followup.trainer', name: 'Follow-up Trainer' };
const code = (i: number) => `FUP-${String(i).padStart(4, '0')}`;
const name = (i: number) => `FUP Student ${String(i).padStart(3, '0')}`;
const REASON = 'Missed three classes.\nNeeds a talk.';

let generationId = '';
const studentIds: string[] = [];
let trainer: Page;
let manager: Page;
let cardUrl = '';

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
      include: { terms: { orderBy: { number: 'asc' } } },
    });
    generationId = gen.id;
    await applyTermDefaults(prisma, gen.id);
    await applyGradeDefaults(prisma, gen.id);
    const term1 = gen.terms[0]!;
    const general = await prisma.program.findUniqueOrThrow({ where: { code: 'GENERAL' } });
    const classes = await prisma.termClass.findMany({ where: { termId: term1.id } });
    for (const i of [1, 2, 3]) {
      const className = i === 3 ? 'B' : 'A';
      const user = await prisma.user.create({
        data: { username: code(i), role: 'STUDENT', status: 'PENDING', passwordHash: '!locked:qa' },
      });
      const student = await prisma.student.create({
        data: {
          studentCode: code(i),
          userId: user.id,
          generationId: gen.id,
          fullName: name(i),
          className,
          programId: general.id,
        },
      });
      studentIds.push(student.id);
      await prisma.studentTerm.create({
        data: {
          studentId: student.id,
          termId: term1.id,
          generationId: gen.id,
          programId: general.id,
          classId: classes.find((c) => c.name === className)!.id,
          programSource: 'ADMIN',
        },
      });
    }
    for (const [key, visibility] of [
      ['shown', 'VISIBLE'],
      ['hidden', 'HIDDEN'],
    ] as const) {
      const course = await prisma.course.create({
        data: { code: `FUP_${key.toUpperCase()}`, name: `FUP ${key}` },
      });
      const offering = await prisma.courseOffering.create({
        data: {
          termId: term1.id,
          generationId: gen.id,
          courseId: course.id,
          externalKey: `FUP-T1-${key}`,
          title: `FUP ${key}`,
          visibility,
        },
      });
      for (const studentId of studentIds) {
        await prisma.enrollment.create({ data: { studentId, offeringId: offering.id } });
      }
    }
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

/** Every /admin request of a page, and those the API refuses for the role. */
function watchApi(page: Page) {
  const paths: string[] = [];
  const refused: string[] = [];
  page.on('response', (r) => {
    const { pathname } = new URL(r.url());
    if (!pathname.startsWith('/api/v1/admin/')) return;
    paths.push(pathname.replace('/api/v1', ''));
    if (r.status() === 403) refused.push(pathname);
  });
  return { paths, refused };
}

const comments = (page: Page) => page.getByRole('list', { name: 'Comments' });

test.beforeAll(async ({ browser }) => {
  await seed();
  createTrainer();
  trainer = await (await browser.newContext()).newPage();
  manager = await (await browser.newContext()).newPage();
  await signIn(trainer, TRAINER.username, testPassword(TRAINER.username));
  await expect(trainer).toHaveURL(/\/admin\/followup$/);
  await signIn(manager, E2E.managerUser, E2E.managerPassword);
  await expect(manager).toHaveURL(/\/admin$/);
});

test.afterAll(async () => {
  for (const page of [trainer, manager]) await page?.context().close();
});

test('1. a trainer finds a student: released results only, sync in plain words', async () => {
  const api = watchApi(trainer);
  await trainer.getByRole('link', { name: 'Find a student' }).click();
  await trainer.getByLabel('Search students').fill(code(2));
  const found = trainer.getByRole('list', { name: 'Students found' });
  await expect(found.getByRole('listitem')).toHaveCount(1);
  expect(new URL(trainer.url()).search).toBe(''); // no student ID in the address
  await found.getByRole('link', { name: `Open student ${name(2)}` }).click();
  await expect(trainer).toHaveURL(new RegExp(`/admin/followup/students/${studentIds[1]}$`));
  await expect(trainer.getByRole('heading', { name: name(2) })).toBeVisible();
  await expect(trainer.getByText('FUP shown').first()).toBeVisible();
  await expect(trainer.getByText('FUP hidden')).toHaveCount(0);

  await trainer.getByRole('button', { name: 'Sync this student in Term 1' }).click();
  const dialog = trainer.getByRole('dialog');
  await expect(dialog).toContainText('This term has no active sheet');
  await dialog.getByRole('button', { name: 'Close' }).first().click();
  await expect(dialog).toHaveCount(0);
  expect(api.refused).toEqual([]);
});

test('2. a trainer adds a student from the board, once', async () => {
  await trainer.goto(`/admin/followup/${generationId}`);
  await expect(trainer.getByText('No students in follow-up')).toBeVisible();
  await expect(trainer.getByRole('dialog')).toHaveCount(0); // nothing opens by itself
  await trainer.getByRole('button', { name: 'New follow-up' }).click();
  const dialog = trainer.getByRole('dialog', { name: 'New follow-up' });
  await dialog.getByLabel('Search students').fill(code(1));
  await dialog.getByRole('button', { name: `Choose ${name(1)}` }).click();
  await expect(dialog.getByRole('button', { name: 'Add to follow-up' })).toBeDisabled();
  await dialog.getByLabel(/^Reason/).fill(REASON);
  await dialog.getByRole('button', { name: 'Add to follow-up' }).click();
  await expect(trainer).toHaveURL(/\/admin\/followup\/cards\/[0-9a-f-]{36}$/);
  cardUrl = trainer.url();
  await expect(trainer.getByRole('heading', { name: name(1) })).toBeVisible();
  // Next.js keeps the board mounted, hidden, with the same reason on it.
  await expect(trainer.getByText('Needs a talk.').filter({ visible: true })).toHaveCount(1);
  // Not a Trainer's to do.
  await expect(trainer.getByRole('button', { name: 'Move out' })).toHaveCount(0);
  await expect(trainer.getByRole('button', { name: 'Assign tutor' })).toHaveCount(0);

  await trainer.goto(`/admin/followup/${generationId}`);
  await expect(
    trainer.getByRole('region', { name: 'Class A' }).getByRole('link', { name: name(1) }),
  ).toBeVisible();
  await trainer.getByRole('button', { name: 'New follow-up' }).click();
  await dialog.getByLabel('Search students').fill(code(1));
  await expect(dialog.getByRole('link', { name: `Open card of ${name(1)}` })).toBeVisible();
  await expect(dialog.getByRole('button', { name: `Choose ${name(1)}` })).toHaveCount(0);
});

test('3. comments: formats and links, never HTML; an edit keeps the earlier text', async () => {
  await trainer.goto(cardUrl);
  const box = trainer.getByLabel('New comment');
  await box.fill('First');
  await box.selectText();
  await trainer.getByRole('button', { name: 'Bold' }).click();
  await expect(box).toHaveValue('**First**');
  await box.fill('**First** line\nsecond line\n<img src=x> [site](https://example.org/)');
  await trainer.getByRole('button', { name: 'Add comment' }).click();
  await expect(box).toHaveValue('');
  const comment = comments(trainer).getByRole('listitem').first();
  await expect(comment.locator('strong')).toHaveText('First');
  await expect(comment).toContainText('<img src=x>');
  await expect(comment.locator('img')).toHaveCount(0);
  const link = comment.getByRole('link', { name: 'site' });
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');

  await comment.getByRole('button', { name: /^Edit/ }).click();
  await comment.getByLabel('Edit your comment').fill('Second text');
  await comment.getByRole('button', { name: 'Save comment' }).click();
  await expect(comment).toContainText('Second text');
  await comment.getByRole('button', { name: /^edited/ }).click();
  await expect(trainer.getByRole('dialog', { name: 'Earlier texts' })).toContainText('second line');
  await trainer.keyboard.press('Escape');
});

test('4. a manager assigns the tutor and moves the card; each opening asks once', async () => {
  const api = watchApi(manager);
  await manager.goto(cardUrl);
  await expect(comments(manager)).toContainText('Second text');
  await expect(comments(manager).getByRole('button', { name: /^Edit/ })).toHaveCount(0);

  await manager.getByRole('button', { name: 'Assign tutor' }).click();
  const dialog = manager.getByRole('dialog', { name: 'Assign a tutor' });
  await dialog.getByLabel('Tutor').selectOption({ label: TRAINER.name });
  await dialog.getByRole('button', { name: 'Save tutor' }).click();
  await expect(dialog).toHaveCount(0);
  const history = manager.getByRole('list', { name: 'History' });
  await expect(history).toContainText(`Tutor changed from no tutor to ${TRAINER.name}`);

  await manager.getByRole('button', { name: 'Move out' }).click();
  const confirm = manager.getByRole('alertdialog');
  await confirm.getByRole('button', { name: 'Move out' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(manager.getByRole('button', { name: 'Move back' })).toBeVisible();
  await expect(history).toContainText('Moved out');

  // One opening is one audit entry: the changes above never ask for the card again.
  const cardId = cardUrl.split('/').at(-1);
  const answers = api.paths.filter((p) => p === `/admin/followup/cards/${cardId}`);
  expect(answers).toHaveLength(1);
});

test('5. board filters live in the address; "My students" is the trainer\'s', async () => {
  await trainer.goto(`/admin/followup/${generationId}`);
  const movedOut = trainer.getByRole('region', { name: 'Moved out' });
  await expect(movedOut.getByRole('link', { name: name(1) })).toBeVisible();
  await trainer.getByLabel('Tutor').selectOption({ label: 'My students' });
  await expect(trainer).toHaveURL(/tutor=me/);
  await expect(movedOut.getByRole('link', { name: name(1) })).toBeVisible();
  await trainer.getByLabel('Open or moved out').selectOption({ label: 'Open' });
  await expect(trainer).toHaveURL(/state=OPEN/);
  await expect(movedOut).toHaveCount(0);
  await trainer.reload();
  await expect(trainer.getByText('0 students with these filters')).toBeVisible();
  await trainer.getByRole('button', { name: 'Clear filters' }).click();
  await expect(movedOut.getByRole('link', { name: name(1) })).toBeVisible();

  await manager.goto(`/admin/followup/${generationId}`);
  await expect(manager.getByLabel('Tutor').getByText('My students')).toHaveCount(0);
});

test('6. the follow-up pages fit a phone, one column at a time', async () => {
  await trainer.setViewportSize({ width: 390, height: 844 });
  for (const path of [
    '/admin/followup',
    `/admin/followup/${generationId}`,
    '/admin/followup/students',
    `/admin/followup/students/${studentIds[0]}`,
    new URL(cardUrl).pathname,
  ]) {
    await trainer.goto(path);
    await expect(trainer.getByRole('heading', { level: 1 })).toBeVisible();
    await trainer.waitForTimeout(1_000);
    const width = await trainer.evaluate<number>('document.documentElement.scrollWidth');
    expect(width, `${path} scrolls sideways`).toBeLessThanOrEqual(390);
  }
  await trainer.goto(`/admin/followup/${generationId}`);
  await expect(trainer.getByRole('region', { name: /^Class|^Moved out/ })).toHaveCount(1);
  await trainer.getByLabel('Column shown').selectOption('moved-out');
  await expect(trainer.getByRole('link', { name: name(1) })).toBeVisible();
});

test('7. a graduated generation is read-only: everything visible, nothing to change', async () => {
  const prisma = db();
  try {
    await prisma.generation.update({
      where: { id: generationId },
      data: { startDate: new Date('2020-01-06'), endDate: new Date('2020-12-18') },
    });
  } finally {
    await prisma.$disconnect();
  }
  const changes = /^(New follow-up|Edit|Move|Assign|Change tutor|Add comment)/;
  await trainer.setViewportSize({ width: 1280, height: 720 });
  // The trainer wrote the comment; the manager may move and assign.
  for (const page of [trainer, manager]) {
    await page.goto(`/admin/followup/${generationId}`);
    await expect(page.getByText('Read-only', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: name(1) })).toBeVisible();
    await expect(page.getByRole('button', { name: changes })).toHaveCount(0);

    await page.goto(cardUrl);
    await expect(page.getByText('Read-only', { exact: true })).toBeVisible();
    await expect(comments(page)).toContainText('Second text');
    await expect(page.getByRole('button', { name: changes })).toHaveCount(0);
    await expect(page.getByLabel('New comment')).toHaveCount(0);
  }
  await trainer.goto(`/admin/followup/students/${studentIds[2]}`);
  await expect(trainer.getByRole('button', { name: 'Add to follow-up' })).toBeDisabled();
  await expect(trainer.getByRole('button', { name: /^Sync this student/ })).toBeDisabled();
});
