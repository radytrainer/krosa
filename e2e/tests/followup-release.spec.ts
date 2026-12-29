import { expect, test, type Page } from '@playwright/test';
import { applyGradeDefaults, applyTermDefaults, createPrismaClient } from '@ssrs/database';
import { assertTestDatabaseUrl } from '@ssrs/database/testing';
import { loadRootEnv } from '@ssrs/shared/node';
import { E2E } from '../support/stack.js';

/**
 * Follow-up when a term is released (docs/plan-student-followup.md §8): the worker adds the students
 * with a failed subject, by "System". Self-contained: its own generation (FUR2027, made-up students
 * FUR-0001 and FUR-0002) in ssrs_test. Steps share state and run in order. Retries, two workers
 * and who may see what are tested in apps/worker and apps/api.
 */
test.describe.configure({ mode: 'serial' });

const GEN = { code: 'FUR2027', name: 'Follow-up release 2027' };
const FAILING = { code: 'FUR-0001', name: 'FUR Student 001' };
const PASSING = { code: 'FUR-0002', name: 'FUR Student 002' };
const SUBJECTS = ['FUR Algebra', 'FUR English', 'FUR Logic'];
/** Quiz (40 %) and final (60 %) out of 100: 30 and 40 make 36.00, 70 and 80 make 76.00. */
const FAIL = [30, 40] as const;
const PASS = [70, 80] as const;
/** The worker looks for new releases about every 15 seconds. */
const WORKER = { timeout: 60_000 };

let generationId = '';
let termId = '';
let releases = 0;
let manager: Page;
let cardUrl = '';

async function withDb<T>(run: (prisma: ReturnType<typeof createPrismaClient>) => Promise<T>) {
  loadRootEnv();
  const prisma = createPrismaClient({
    connectionString: assertTestDatabaseUrl(process.env['TEST_DATABASE_URL']),
    poolMax: 1,
  });
  try {
    return await run(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

const seed = () =>
  withDb(async (prisma) => {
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

    const students: { id: string; code: string }[] = [];
    for (const { code, name } of [FAILING, PASSING]) {
      const user = await prisma.user.create({
        data: { username: code, role: 'STUDENT', status: 'PENDING', passwordHash: '!locked:qa' },
      });
      const { id } = await prisma.student.create({
        data: {
          studentCode: code,
          userId: user.id,
          generationId,
          fullName: name,
          className: 'A',
          programId: general.id,
        },
      });
      await prisma.studentTerm.create({
        data: {
          studentId: id,
          termId,
          generationId,
          programId: general.id,
          classId: classA.id,
          programSource: 'ADMIN',
        },
      });
      students.push({ id, code });
    }

    for (const [i, title] of SUBJECTS.entries()) {
      const key = `FUR_${i + 1}`;
      const course = await prisma.course.create({ data: { code: key, name: title } });
      const { id: offeringId } = await prisma.courseOffering.create({
        data: {
          termId,
          generationId,
          courseId: course.id,
          externalKey: key,
          title,
          visibility: 'HIDDEN',
        },
      });
      const scheme = await prisma.gradingScheme.create({
        data: { offeringId, version: 1, status: 'DRAFT', origin: 'SHEET', totalWeight: 100 },
      });
      const criteria: string[] = [];
      for (const [n, [name, weight]] of (
        [
          ['Quiz', 40],
          ['Final', 60],
        ] as const
      ).entries()) {
        const criterion = await prisma.assessmentCriterion.create({
          data: { offeringId, key: name.toUpperCase(), name, displayOrder: n + 1 },
        });
        await prisma.gradingSchemeItem.create({
          data: {
            schemeId: scheme.id,
            offeringId,
            criterionId: criterion.id,
            maxMark: 100,
            weight,
          },
        });
        criteria.push(criterion.id);
      }
      await prisma.gradingScheme.update({
        where: { id: scheme.id },
        data: { status: 'PUBLISHED', publishedAt: new Date() },
      });
      for (const student of students) {
        const { id: enrollmentId } = await prisma.enrollment.create({
          data: { studentId: student.id, offeringId },
        });
        // The first student fails all but the last subject.
        const marks = student.code === FAILING.code && i < 2 ? FAIL : PASS;
        await prisma.assessmentScore.createMany({
          data: criteria.map((criterionId, n) => ({
            enrollmentId,
            offeringId,
            criterionId,
            status: 'RECORDED' as const,
            mark: marks[n]!,
          })),
        });
      }
    }
  });

/** Term 1's Release or Hide button, through its confirmation. */
async function setVisible(visible: boolean) {
  await manager.goto(`/admin/generations/${generationId}`);
  const term = manager
    .getByRole('row')
    .filter({ hasText: 'Classes and students' })
    .filter({ hasText: 'Term 1' });
  const label = visible ? 'Release scores' : 'Hide scores';
  await term.getByRole('button', { name: label }).click();
  const confirm = manager.getByRole('alertdialog');
  await confirm.getByRole('button', { name: label }).click();
  await expect(confirm).toHaveCount(0);
  await expect(
    term.getByRole('button', { name: visible ? 'Hide scores' : 'Release scores' }),
  ).toBeVisible();
}

/** Releases the term and waits until the worker is done with this release. */
async function release() {
  await setVisible(true);
  releases += 1;
  await expect
    .poll(
      () =>
        withDb(async (prisma) => {
          const runs = await prisma.followupReleaseRun.findMany({ where: { termId } });
          return runs.map((r) => r.status);
        }),
      WORKER,
    )
    .toEqual(Array.from({ length: releases }, () => 'DONE'));
}

/** What stands in the thread; not the items of a list inside a comment. */
const entries = (page: Page) => page.locator('ul[aria-label="Comments"]:visible > li');

test.beforeAll(async ({ browser }) => {
  await seed();
  manager = await (await browser.newContext()).newPage();
  await manager.goto('/login');
  await manager.getByLabel(/Username or student ID/).fill(E2E.managerUser);
  await manager.locator('input[name=password]').fill(E2E.managerPassword);
  await manager.getByRole('button', { name: 'Sign in' }).click();
  await expect(manager).toHaveURL(/\/admin$/);
});

test.afterAll(async () => {
  await manager?.context().close();
});

test('1. a release adds the failing student, and only that one', async () => {
  await release();
  await manager.goto(`/admin/followup/${generationId}`);
  const board = manager.getByRole('region', { name: 'Class A' });
  await expect(board.getByRole('link', { name: FAILING.name })).toBeVisible();
  await expect(manager.getByText(PASSING.name)).toHaveCount(0);
  await board.getByRole('link', { name: FAILING.name }).click();
  await expect(manager).toHaveURL(/\/admin\/followup\/cards\/[0-9a-f-]{36}$/);
  cardUrl = manager.url();

  await expect(manager.locator('dl:visible', { hasText: 'Added by' })).toContainText('System');
  await expect(
    manager.getByText('Failed 2 subjects in Term 1').filter({ visible: true }),
  ).toHaveCount(1);
  await expect(entries(manager)).toHaveCount(1);
  const comment = entries(manager).first();
  for (const text of ['System', 'Term 1', FAILING.name]) await expect(comment).toContainText(text);
  await expect(comment.getByRole('listitem')).toHaveText([
    `${SUBJECTS[0]}: 36.00`,
    `${SUBJECTS[1]}: 36.00`,
  ]);
  await expect(comment.getByRole('button')).toHaveCount(0); // nobody edits it
});

test('2. the same release again adds nothing, and a student moved out stays out', async () => {
  test.setTimeout(180_000);
  await setVisible(false);
  await release();
  await manager.goto(cardUrl);
  await expect(entries(manager)).toHaveCount(1);

  await manager.getByRole('button', { name: 'Move out' }).click();
  const confirm = manager.getByRole('alertdialog');
  await confirm.getByRole('button', { name: 'Move out' }).click();
  await expect(entries(manager)).toHaveCount(2);
  await setVisible(false);
  await release();
  await manager.goto(cardUrl);
  await expect(manager.getByRole('button', { name: 'Move back' })).toBeVisible();
  await expect(entries(manager)).toHaveCount(2);
});

test('3. other marks after a move out: System moves the student back and says why', async () => {
  test.setTimeout(120_000);
  await setVisible(false);
  await withDb((prisma) =>
    prisma.assessmentScore.updateMany({
      where: {
        criterion: { key: 'QUIZ' },
        enrollment: {
          student: { studentCode: FAILING.code },
          offering: { termId, title: SUBJECTS[0]! },
        },
      },
      data: { mark: 20 },
    }),
  );
  await release();
  await manager.goto(cardUrl);
  await expect(manager.getByRole('button', { name: 'Move out' })).toBeVisible();
  await expect(entries(manager)).toHaveCount(4);
  await expect(entries(manager).nth(2)).toContainText('System moved the student back in');
  await expect(entries(manager).nth(3).getByRole('listitem')).toHaveText([
    `${SUBJECTS[0]}: 32.00`,
    `${SUBJECTS[1]}: 36.00`,
  ]);
  await expect(entries(manager).nth(3)).toBeInViewport();
});

test('4. the student without a failed subject has no card; the card fits a phone', async () => {
  const cards = await withDb((prisma) =>
    prisma.followupCard.findMany({
      where: { student: { generationId } },
      select: { student: { select: { studentCode: true } } },
    }),
  );
  expect(cards.map((c) => c.student.studentCode)).toEqual([FAILING.code]);

  await manager.setViewportSize({ width: 390, height: 844 });
  await manager.goto(cardUrl);
  await expect(entries(manager)).toHaveCount(4);
  expect(await manager.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390);
});
