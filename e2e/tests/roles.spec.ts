import { expect, test, type Browser, type Page } from '@playwright/test';
import { applyGradeDefaults, applyTermDefaults, createPrismaClient } from '@ssrs/database';
import { assertTestDatabaseUrl } from '@ssrs/database/testing';
import { loadRootEnv } from '@ssrs/shared/node';
import { testPassword } from '../support/credentials.js';
import { E2E } from '../support/stack.js';

/**
 * Roles in the web app (docs/decisions.md RO1–RO12): each role sees only its own pages, a typed
 * address leads back home without loading anything, and disabling an account ends its session.
 * Seeds its own generations (ROL2027 with one made-up student, ROL2020 graduated) in ssrs_test for
 * what a Trainer views.
 * Steps share state and run in order. What the API refuses is tested in apps/api.
 */
test.describe.configure({ mode: 'serial' });

const COORDINATOR = { username: 'e2e.coordinator', name: 'Test Coordinator', role: 'Coordinator' };
const TRAINER = { username: 'e2e.trainer', name: 'Test Trainer', role: 'Trainer' };

const GEN = { code: 'ROL2027', name: 'Roles 2027' };
const STUDENT = { code: 'ROL-0001', name: 'ROL Student 001' };
const HIDDEN_SUBJECT = 'ROL hidden subject';
const MARK = 73;
/** Its Term 1 has an active sheet: a graduated generation is left out of "Sync all". */
const GRADUATED = { code: 'ROL2020', name: 'Roles 2020' };
const SHEET_LABEL = 'ROL sheet label';

let generationId = '';
let graduatedId = '';
let termId = '';
let studentId = '';
let subjectId = '';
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

/**
 * One student with one mark in one subject of Term 1 that is not released, a program switch waiting
 * for approval, and a finished one-student sync from a sheet no longer in use. The graduated
 * generation has an active sheet and a finished sync.
 */
async function seed(): Promise<void> {
  loadRootEnv();
  const prisma = createPrismaClient({
    connectionString: assertTestDatabaseUrl(process.env['TEST_DATABASE_URL']),
    poolMax: 1,
  });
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
    termId = gen.terms[0]!.id;
    await applyTermDefaults(prisma, gen.id);
    await applyGradeDefaults(prisma, gen.id);
    const general = await prisma.program.findUniqueOrThrow({ where: { code: 'GENERAL' } });
    const classA = await prisma.termClass.findFirstOrThrow({ where: { termId, name: 'A' } });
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
        generationId,
        fullName: STUDENT.name,
        className: 'A',
        programId: general.id,
      },
    });
    studentId = student.id;
    await prisma.studentTerm.create({
      data: {
        studentId,
        termId,
        generationId,
        programId: general.id,
        classId: classA.id,
        programSource: 'ADMIN',
      },
    });
    const course = await prisma.course.create({
      data: { code: 'ROL_HIDDEN', name: HIDDEN_SUBJECT },
    });
    subjectId = course.id;
    const offering = await prisma.courseOffering.create({
      data: {
        termId,
        generationId,
        courseId: course.id,
        externalKey: 'ROL-T1-hidden',
        title: HIDDEN_SUBJECT,
        visibility: 'HIDDEN',
      },
    });
    const criterion = await prisma.assessmentCriterion.create({
      data: { offeringId: offering.id, key: 'FINAL', name: 'Final', displayOrder: 1 },
    });
    // Items can be written only while the scheme is a draft; then it is published.
    const scheme = await prisma.gradingScheme.create({
      data: {
        offeringId: offering.id,
        version: 1,
        status: 'DRAFT',
        origin: 'ADMIN',
        totalWeight: 100,
        items: { create: [{ criterionId: criterion.id, maxMark: 100, weight: 100 }] },
      },
    });
    await prisma.gradingScheme.update({
      where: { id: scheme.id },
      data: { status: 'PUBLISHED', publishedAt: new Date() },
    });
    const enrollment = await prisma.enrollment.create({
      data: { studentId, offeringId: offering.id },
    });
    await prisma.assessmentScore.create({
      data: {
        enrollmentId: enrollment.id,
        offeringId: offering.id,
        criterionId: criterion.id,
        status: 'RECORDED',
        mark: MARK,
      },
    });
    await prisma.studentTermIssue.create({
      data: {
        termId,
        studentId,
        studentCode: STUDENT.code,
        kind: 'PROGRAM_SWITCH',
        detail: { from: 'GENERAL', to: 'SNAC', class: 'D' },
      },
    });

    const graduated = await prisma.generation.create({
      data: {
        ...GRADUATED,
        startDate: new Date('2020-01-06'),
        endDate: new Date('2020-12-18'),
        terms: { create: [1, 2, 3, 4, 5].map((n) => ({ number: n, name: `Term ${n}` })) },
      },
      include: { terms: { orderBy: { number: 'asc' } } },
    });
    graduatedId = graduated.id;
    const manager = await prisma.user.findUniqueOrThrow({ where: { username: E2E.managerUser } });
    const now = new Date();
    for (const job of [
      {
        generationId,
        termId,
        status: 'DISABLED',
        spreadsheetId: '1RolesE2eOldSheet00000000000000000000000',
        student: { studentId, studentChangeHash: 'invented' },
      },
      {
        generationId: graduatedId,
        termId: graduated.terms[0]!.id,
        status: 'ACTIVE',
        spreadsheetId: '1RolesE2eGraduatedSheet00000000000000000',
        student: {},
      },
    ] as const) {
      const source = await prisma.googleSheetSource.create({
        data: {
          generationId: job.generationId,
          termId: job.termId,
          spreadsheetId: job.spreadsheetId,
          status: job.status,
          label: SHEET_LABEL,
          createdById: manager.id,
          lastSyncedAt: now,
        },
      });
      await prisma.syncJob.create({
        data: {
          scope: 'SOURCE',
          sourceId: source.id,
          termId: job.termId,
          ...job.student,
          status: 'SUCCEEDED',
          requestedById: manager.id,
          startedAt: now,
          finishedAt: now,
        },
      });
    }
  } finally {
    await prisma.$disconnect();
  }
}

test.beforeAll(async ({ browser }) => {
  await seed();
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

test('5. a trainer lands on Follow-up, views the academic pages and changes nothing', async () => {
  test.setTimeout(180_000); // opens every page twice, on a laptop and on a phone
  const temporary = await createAccount(TRAINER);
  const api = watchApi(trainer);
  await firstSignIn(trainer, TRAINER.username, temporary);
  await expect(trainer).toHaveURL(/\/admin\/followup$/);
  await expect(trainer.getByRole('heading', { name: 'Follow-up', level: 1 })).toBeVisible();
  await expect(menu(trainer)).toHaveText([
    'Dashboard',
    'Generations',
    'Students',
    'Follow-up',
    'Find a student',
    'Subject monitoring',
  ]);

  // Closed to a Trainer: a typed address goes back to Follow-up.
  for (const path of [
    '/admin/users',
    '/admin/student-accounts',
    '/admin/sync',
    '/admin/audit',
    '/admin/sources/00000000-0000-4000-8000-000000000000',
    '/admin/transcript-settings',
    '/student',
  ]) {
    await trainer.goto(path);
    await expect(trainer, path).toHaveURL(/\/admin\/followup$/);
  }

  const student = `/admin/students/${studentId}`;
  const subject = `/admin/monitoring/${generationId}/1/${subjectId}`;
  const pages: [path: string, heading: string | RegExp][] = [
    ['/admin', 'Dashboard'],
    ['/admin/generations', 'Generations'],
    [`/admin/generations/${generationId}`, new RegExp(GEN.name)],
    [`/admin/generations/${graduatedId}`, new RegExp(GRADUATED.name)],
    [`/admin/terms/${termId}`, /classes and students/],
    ['/admin/students', 'Students'],
    [student, STUDENT.name],
    [`/admin/monitoring?generation=${generationId}&term=1`, 'Subject monitoring'],
    [`/admin/monitoring?generation=${graduatedId}&term=1`, 'Subject monitoring'],
    [subject, HIDDEN_SUBJECT],
    ['/admin/followup/students', 'Find a student'],
  ];
  const changes =
    /^(New|Edit|Change|Assign|Archive|Activate|Release|Hide scores|Connect|Sync all|Save|Copy|Approve|Reverse|Delete|Disable|Enable|Issue|Reset|Export)/;
  const closed = ['sync', 'sources', 'audit', 'users', 'student-accounts', 'transcript-settings'];
  for (const [path, heading] of pages) {
    await trainer.goto(path);
    await expect(trainer.getByRole('heading', { name: heading, level: 1 }), path).toBeVisible();
    await settled(trainer);
    await expect(trainer.getByText('Could not load this data'), path).toHaveCount(0);
    await expect(trainer.getByRole('dialog'), path).toHaveCount(0); // nothing opens by itself
    await expect(trainer.getByRole('button', { name: changes }), path).toHaveCount(0);
    await expect(trainer.getByText(SHEET_LABEL), path).toHaveCount(0);
    for (const area of closed) {
      await expect(trainer.locator(`a[href^="/admin/${area}"]`), `${path}: ${area}`).toHaveCount(0);
    }
  }

  // Recent syncs: how they went and for which term, not whose, from which sheet or by whom.
  await trainer.goto('/admin');
  for (const target of [`${GRADUATED.name}, Term 1`, `${GEN.name}, Term 1 · One student`]) {
    const job = trainer
      .getByRole('row')
      .filter({ has: trainer.getByRole('cell', { name: target, exact: true }) });
    await expect(job, target).toHaveCount(1);
    await expect(job).toContainText('Succeeded');
    await expect(job.getByRole('link')).toHaveCount(0);
    for (const hidden of [SHEET_LABEL, STUDENT.code, `by ${E2E.managerUser}`, 'Registrar']) {
      await expect(job, hidden).not.toContainText(hidden);
    }
  }
  await trainer.goto(`/admin/monitoring?generation=${graduatedId}&term=1`);
  await expect(trainer.getByText(/^Last sync/).first()).toBeVisible();
  await expect(trainer.getByText('Succeeded', { exact: true })).toBeVisible();

  // A program switch is shown, but only a Manager or Coordinator settles it.
  await trainer.goto(`/admin/terms/${termId}`);
  const issue = trainer.getByRole('row').filter({ hasText: STUDENT.code });
  await expect(issue).toContainText('Program switch');
  await expect(issue).toContainText('GENERAL → SNAC');
  await expect(issue.getByRole('button')).toHaveCount(0);

  await trainer.goto(`/admin/generations/${graduatedId}`);
  await expect(trainer.getByText(/^Graduated on/)).toBeVisible();
  await expect(trainer.getByText(/move the end date/)).toHaveCount(0);

  // The generation says nothing about sheets, and unreleased marks are shown, marked as such.
  await trainer.goto(`/admin/generations/${generationId}`);
  await expect(trainer.getByRole('row')).toHaveCount(6); // header + five terms
  await expect(trainer.getByRole('columnheader', { name: 'Workbook' })).toHaveCount(0);
  await expect(trainer.getByText(/Connect one workbook|Set an end date/)).toHaveCount(0);
  await trainer.goto(subject);
  await expect(trainer.getByText('Not released to students')).toBeVisible();
  await expect(trainer.getByRole('row').filter({ hasText: STUDENT.code })).toContainText(
    String(MARK),
  );
  await trainer.goto(student);
  await expect(trainer.getByText(HIDDEN_SUBJECT).first()).toBeVisible();
  await expect(trainer.getByText('Hidden from student').first()).toBeVisible();

  // The one thing a Trainer may start here; the server says why this term cannot be synced.
  await trainer.getByRole('button', { name: 'Sync this student in Term 1' }).click();
  const dialog = trainer.getByRole('dialog');
  await expect(dialog).toContainText(
    'This term has no active sheet. Ask a Manager or Coordinator.',
  );
  await dialog.getByRole('button', { name: 'Close' }).first().click();
  await expect(dialog).toHaveCount(0);

  // The follow-up pages still show released results only.
  await trainer.goto(`/admin/followup/students/${studentId}`);
  await expect(trainer.getByRole('heading', { name: STUDENT.name })).toBeVisible();
  await settled(trainer);
  await expect(trainer.getByText(HIDDEN_SUBJECT)).toHaveCount(0);

  await trainer.setViewportSize({ width: 390, height: 844 });
  for (const [path] of pages) {
    await trainer.goto(path);
    await expect(trainer.getByRole('heading', { level: 1 })).toBeVisible();
    await settled(trainer);
    const width = await trainer.evaluate<number>('document.documentElement.scrollWidth');
    expect(width, `${path} scrolls sideways`).toBeLessThanOrEqual(390);
  }

  const asked =
    /^\/admin\/(sources|sync|term-workbooks|transcript|audit-logs|users|student-accounts)|\/(sources|chat|transcript[a-z-]*|deletion-check|deletion-preview)(\/|$)/;
  expect(api.paths.filter((p) => asked.test(p))).toEqual([]);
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
