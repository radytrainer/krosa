import type { Prisma } from '@ssrs/database';
import {
  computeCourseResult,
  followupIdempotencyKey,
  gradeFor,
  isUsableGradeScale,
  levelFor,
  type FollowupFailedSubject,
  type FollowupTrigger,
  type GradedLevel,
} from '@ssrs/shared';

/**
 * Follow-up Part B outbox (decisions.md FU15–FU17). Called inside a release transaction, after a
 * non-null `setTermVisibility(..., true)`: computes which ACTIVE students failed a released
 * subject of the term and writes one `followup_releases` row plus one `followup_posts` row per
 * failing student. Reads with the same shared calculation as the results views
 * (`computeCourseResult` on the PUBLISHED scheme, `gradeFor` + `levelFor` on the generation's
 * confirmed grade bands). Failed = COMPLETE and a band of level FAIL.
 *
 * Writes nothing when the feature is off. The caller wraps it with `queueFollowupSafely` so an
 * error never fails the release.
 */

type Tx = Prisma.TransactionClient;

export interface QueueFollowupInput {
  termId: string;
  trigger: FollowupTrigger;
  /** The admin who released; null for none (audited as SYSTEM). */
  actorUserId: string | null;
  enabled: boolean;
  /** Extra audit metadata (e.g. sourceId, syncJobId). Ids and counts only. */
  auditMetadata?: Record<string, string | number | null>;
}

export interface QueueFollowupResult {
  releaseId: string;
  /** Posts written (failing ACTIVE students). */
  queued: number;
  noGradeScale: boolean;
  /** Post ids to enqueue after commit. */
  postIds: string[];
}

export interface FailingStudent {
  studentCode: string;
  failedSubjects: FollowupFailedSubject[];
}

export interface TermFailures {
  generationId: string;
  termNumber: number;
  noGradeScale: boolean;
  students: FailingStudent[];
}

/** The term's failing ACTIVE students and their failed released subjects. Read only. */
export async function computeTermFailures(tx: Tx, termId: string): Promise<TermFailures> {
  const term = await tx.term.findUniqueOrThrow({
    where: { id: termId },
    select: {
      number: true,
      generationId: true,
      generation: {
        select: {
          gradeScale: {
            select: {
              confirmed: true,
              bands: { select: { letter: true, minTotal: true, level: true } },
            },
          },
        },
      },
    },
  });
  const scale = term.generation.gradeScale;
  const bands = scale?.confirmed && isUsableGradeScale(scale.bands) ? scale.bands : null;
  if (!bands) {
    return {
      generationId: term.generationId,
      termNumber: term.number,
      noGradeScale: true,
      students: [],
    };
  }
  const levels = bands.map((b) => ({ letter: b.letter, level: b.level as GradedLevel }));

  // Released = ENROLLED in an ACTIVE + VISIBLE offering of the term (results.service.ts).
  const offerings = await tx.courseOffering.findMany({
    where: { termId, status: 'ACTIVE', visibility: 'VISIBLE' },
    select: {
      id: true,
      title: true,
      course: { select: { code: true } },
      schemes: {
        where: { status: 'PUBLISHED' },
        select: { items: { select: { criterionId: true, maxMark: true, weight: true } } },
      },
    },
  });
  const configured = offerings.filter((o) => (o.schemes[0]?.items.length ?? 0) > 0);
  if (configured.length === 0) {
    return {
      generationId: term.generationId,
      termNumber: term.number,
      noGradeScale: false,
      students: [],
    };
  }
  const offeringIds = configured.map((o) => o.id);
  const enrollmentWhere = {
    status: 'ENROLLED',
    offeringId: { in: offeringIds },
    student: { studyStatus: 'ACTIVE' },
  } satisfies Prisma.EnrollmentWhereInput;

  // One after the other: a transaction is one connection.
  const enrollments = await tx.enrollment.findMany({
    where: enrollmentWhere,
    select: { id: true, offeringId: true, student: { select: { studentCode: true } } },
  });
  const scores = await tx.assessmentScore.findMany({
    where: {
      offeringId: { in: offeringIds },
      status: { not: 'CLEARED' },
      enrollment: enrollmentWhere,
    },
    select: { enrollmentId: true, criterionId: true, status: true, mark: true },
  });

  const scoresByEnrollment = new Map<string, typeof scores>();
  for (const s of scores) {
    const list = scoresByEnrollment.get(s.enrollmentId);
    if (list) list.push(s);
    else scoresByEnrollment.set(s.enrollmentId, [s]);
  }
  const offeringById = new Map(configured.map((o) => [o.id, o]));
  const failedByStudent = new Map<string, FollowupFailedSubject[]>();

  for (const e of enrollments) {
    const offering = offeringById.get(e.offeringId);
    const items = offering?.schemes[0]?.items;
    if (!offering || !items) continue;
    const result = computeCourseResult(
      items,
      (scoresByEnrollment.get(e.id) ?? []).map((s) => ({
        criterionId: s.criterionId,
        status: s.status as 'RECORDED' | 'ABSENT',
        mark: s.mark,
      })),
    );
    if (result.status !== 'COMPLETE' || result.finalScore === null) continue;
    const grade = gradeFor(bands, result.finalScore);
    if (levelFor(result.status, grade, levels) !== 'FAIL' || grade === null) continue;
    const code = e.student.studentCode;
    const list = failedByStudent.get(code) ?? [];
    list.push({
      subjectCode: offering.course.code,
      subjectName: offering.title,
      finalScore: result.finalScore,
      grade,
    });
    failedByStudent.set(code, list);
  }

  const students = [...failedByStudent.entries()]
    .map(([studentCode, failedSubjects]) => ({
      studentCode,
      failedSubjects: failedSubjects.toSorted((a, b) => a.subjectCode.localeCompare(b.subjectCode)),
    }))
    .toSorted((a, b) => a.studentCode.localeCompare(b.studentCode));
  return {
    generationId: term.generationId,
    termNumber: term.number,
    noGradeScale: false,
    students,
  };
}

/**
 * Writes the release row, its posts and the `followup.release.queued` audit entry. Null when the
 * feature is off (nothing written).
 */
export async function queueFollowupFailures(
  tx: Tx,
  input: QueueFollowupInput,
): Promise<QueueFollowupResult | null> {
  if (!input.enabled) return null;
  const failures = await computeTermFailures(tx, input.termId);
  const queued = failures.students.length;
  const release = await tx.followupRelease.create({
    data: {
      termId: input.termId,
      generationId: failures.generationId,
      requestedById: input.actorUserId,
      trigger: input.trigger,
      queuedCount: queued,
      noGradeScale: failures.noGradeScale,
      // Nothing to deliver: complete at once.
      ...(queued === 0 ? { completedAt: new Date() } : {}),
    },
    select: { id: true },
  });
  let postIds: string[] = [];
  if (queued > 0) {
    const posts = await tx.followupPost.createManyAndReturn({
      data: failures.students.map((s) => ({
        releaseId: release.id,
        studentCode: s.studentCode,
        idempotencyKey: followupIdempotencyKey(release.id, s.studentCode),
        failedSubjects: s.failedSubjects as unknown as Prisma.InputJsonValue,
      })),
      select: { id: true },
    });
    postIds = posts.map((p) => p.id);
  }
  await tx.auditLog.create({
    data: {
      actorType: input.actorUserId ? 'USER' : 'SYSTEM',
      actorUserId: input.actorUserId,
      action: 'followup.release.queued',
      entityType: 'term',
      entityId: input.termId,
      metadata: {
        ...input.auditMetadata,
        releaseId: release.id,
        termId: input.termId,
        termNumber: failures.termNumber,
        queued,
        noGradeScale: failures.noGradeScale,
        trigger: input.trigger,
      },
    },
  });
  return { releaseId: release.id, queued, noGradeScale: failures.noGradeScale, postIds };
}

export interface FollowupLogger {
  error(message: string, meta?: Record<string, unknown>): void;
}

/**
 * `queueFollowupFailures` under a SAVEPOINT: an error rolls back only the Follow-up rows, is
 * logged with ids only, and the release transaction goes on (FU17). Null when off or failed.
 */
export async function queueFollowupSafely(
  tx: Tx,
  input: QueueFollowupInput,
  logger: FollowupLogger,
): Promise<QueueFollowupResult | null> {
  if (!input.enabled) return null;
  try {
    await tx.$executeRaw`SAVEPOINT followup_queue`;
  } catch {
    logger.error('Follow-up posts could not be queued; the release goes on', {
      termId: input.termId,
      trigger: input.trigger,
      error: 'SAVEPOINT',
    });
    return null;
  }
  try {
    const result = await queueFollowupFailures(tx, input);
    await tx.$executeRaw`RELEASE SAVEPOINT followup_queue`;
    return result;
  } catch (err) {
    try {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT followup_queue`;
    } catch {
      // The transaction itself is gone; the caller's commit reports it. Never thrown from here.
    }
    logger.error('Follow-up posts could not be queued; the release goes on', {
      termId: input.termId,
      trigger: input.trigger,
      error: err instanceof Error ? err.name : 'unknown',
      code: (err as { code?: unknown } | null)?.code ?? null,
    });
    return null;
  }
}
