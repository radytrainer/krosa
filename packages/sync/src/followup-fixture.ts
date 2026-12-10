import { applyGradeDefaults, type PrismaClient } from '@ssrs/database';

/**
 * A made-up term for the Follow-up tests and the measurement: `students` ACTIVE students, each
 * ENROLLED in `subjects` subjects with a PUBLISHED two-item scheme (QUIZ 40, FINAL 60, both out
 * of 100) and every mark entered. Student i fails subject j when `fails(i, j)`. Invented IDs
 * only (FUP-0001…), no real names.
 */
export interface FollowupFixture {
  generationId: string;
  termId: string;
  adminId: string;
  offeringIds: string[];
  studentIds: string[];
  codes: string[];
}

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`fixture: ${what} missing`);
  return value;
}

export const fixtureCode = (i: number) => `FUP-${String(i + 1).padStart(4, '0')}`;

/** About 30% of students fail at least one subject: every third student fails subject i % n. */
export const defaultFails = (subjects: number) => (i: number, j: number) =>
  i % 10 < 3 && j === i % subjects;

export async function buildFollowupFixture(
  prisma: PrismaClient,
  opts: {
    students: number;
    subjects: number;
    fails?: (i: number, j: number) => boolean;
    visible?: boolean;
    gradeScale?: boolean;
  },
): Promise<FollowupFixture> {
  const fails = opts.fails ?? defaultFails(opts.subjects);
  const adminId = (
    await prisma.user.create({ data: { username: 'fu-admin', role: 'ADMIN', passwordHash: 'x' } })
  ).id;
  const generation = await prisma.generation.create({
    data: {
      code: 'GENFU',
      name: 'Generation FU',
      startDate: new Date('2026-11-02'),
      terms: { create: [1, 2, 3, 4, 5].map((n) => ({ number: n, name: `Term ${n}` })) },
    },
    include: { terms: { orderBy: { number: 'asc' } } },
  });
  if (opts.gradeScale !== false) await applyGradeDefaults(prisma, generation.id);
  const termId = must(generation.terms[0], 'term 1').id;

  const offeringIds: string[] = [];
  const criteria: { offeringId: string; quiz: string; final: string }[] = [];
  for (let j = 0; j < opts.subjects; j++) {
    const course = await prisma.course.create({
      data: { code: `FU${String(j + 1).padStart(2, '0')}`, name: `Subject ${j + 1}` },
    });
    const offering = await prisma.courseOffering.create({
      data: {
        termId,
        generationId: generation.id,
        courseId: course.id,
        externalKey: course.code,
        title: `Subject ${j + 1}`,
        visibility: opts.visible ? 'VISIBLE' : 'HIDDEN',
      },
    });
    const quiz = await prisma.assessmentCriterion.create({
      data: { offeringId: offering.id, key: 'QUIZ', name: 'Quiz', displayOrder: 1 },
    });
    const final = await prisma.assessmentCriterion.create({
      data: { offeringId: offering.id, key: 'FINAL', name: 'Final', displayOrder: 2 },
    });
    const scheme = await prisma.gradingScheme.create({
      data: {
        offeringId: offering.id,
        version: 1,
        status: 'DRAFT',
        origin: 'SHEET',
        totalWeight: 100,
      },
    });
    await prisma.gradingSchemeItem.createMany({
      data: [
        {
          schemeId: scheme.id,
          offeringId: offering.id,
          criterionId: quiz.id,
          maxMark: 100,
          weight: 40,
        },
        {
          schemeId: scheme.id,
          offeringId: offering.id,
          criterionId: final.id,
          maxMark: 100,
          weight: 60,
        },
      ],
    });
    await prisma.gradingScheme.update({
      where: { id: scheme.id },
      data: { status: 'PUBLISHED', publishedAt: new Date() },
    });
    offeringIds.push(offering.id);
    criteria.push({ offeringId: offering.id, quiz: quiz.id, final: final.id });
  }

  const codes = Array.from({ length: opts.students }, (_, i) => fixtureCode(i));
  await prisma.user.createMany({
    data: codes.map((c) => ({ username: c.toLowerCase(), role: 'STUDENT', passwordHash: 'x' })),
  });
  const users = await prisma.user.findMany({
    where: { username: { in: codes.map((c) => c.toLowerCase()) } },
    select: { id: true, username: true },
  });
  const userByName = new Map(users.map((u) => [u.username, u.id]));
  await prisma.student.createMany({
    data: codes.map((c, i) => ({
      studentCode: c,
      userId: must(userByName.get(c.toLowerCase()), 'user'),
      generationId: generation.id,
      fullName: `Learner ${i + 1}`,
      firstName: 'Learner',
      lastName: String(i + 1),
      latestTermNumber: 1,
    })),
  });
  const students = await prisma.student.findMany({
    where: { generationId: generation.id },
    select: { id: true, studentCode: true },
  });
  const idByCode = new Map(students.map((s) => [s.studentCode, s.id]));
  const studentIds = codes.map((c) => must(idByCode.get(c), 'student'));

  await prisma.enrollment.createMany({
    data: studentIds.flatMap((studentId) =>
      offeringIds.map((offeringId) => ({ studentId, offeringId })),
    ),
  });
  const enrollments = await prisma.enrollment.findMany({
    where: { offeringId: { in: offeringIds } },
    select: { id: true, studentId: true, offeringId: true },
  });
  const indexOfStudent = new Map(studentIds.map((id, i) => [id, i]));
  const indexOfOffering = new Map(offeringIds.map((id, j) => [id, j]));
  const scores = enrollments.flatMap((e) => {
    const i = must(indexOfStudent.get(e.studentId), 'student index');
    const j = must(indexOfOffering.get(e.offeringId), 'offering index');
    const c = must(criteria[j], 'criteria');
    // Fail: 30 and 40 → 36.00 (E). Pass: 70 and 80 → 76.00 (B).
    const [q, f] = fails(i, j) ? [30, 40] : [70, 80];
    return [
      {
        enrollmentId: e.id,
        offeringId: e.offeringId,
        criterionId: c.quiz,
        status: 'RECORDED' as const,
        mark: q,
      },
      {
        enrollmentId: e.id,
        offeringId: e.offeringId,
        criterionId: c.final,
        status: 'RECORDED' as const,
        mark: f,
      },
    ];
  });
  for (let k = 0; k < scores.length; k += 5_000) {
    await prisma.assessmentScore.createMany({ data: scores.slice(k, k + 5_000) });
  }
  return { generationId: generation.id, termId, adminId, offeringIds, studentIds, codes };
}
