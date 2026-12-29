import type { Prisma } from '@ssrs/database';
import {
  computeCourseResult,
  gradeFor,
  isUsableGradeScale,
  levelFor,
  type FollowupFailedSubject,
  type GradedLevel,
} from '@ssrs/shared';

/**
 * Follow-up Part B (docs/integration/follow-up-api.md): which ACTIVE students failed a released
 * subject of a term. Read only; the worker's `followup.release` job calls it after the release
 * committed. Same shared calculation as the results views (`computeCourseResult` on the PUBLISHED
 * scheme, `gradeFor` + `levelFor` on the generation's confirmed grade bands). Failed = COMPLETE
 * and a band of level FAIL. There is no overall term score.
 */

/** A Prisma client or a transaction: only reads. */
type Db = Prisma.TransactionClient;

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

/** One student's subjects at send time: which are still released, and which still fail. */
export interface StudentFailures {
  noGradeScale: boolean;
  /** The asked-for subjects still released to the student (ENROLLED, offering ACTIVE + VISIBLE). */
  releasedSubjectCodes: string[];
  /** Those that still fail, with the score and grade computed now. */
  failedSubjects: FollowupFailedSubject[];
}

type Bands = { letter: string; minTotal: Prisma.Decimal | string | number; level: string }[];

/** The term and its generation's confirmed grade bands (null when none are usable). */
async function termGrading(db: Db, termId: string) {
  const term = await db.term.findUniqueOrThrow({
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
  return { term, bands };
}

/**
 * The failed subjects per student code among the given released offerings, restricted by
 * `enrollmentFilter` (one student at send time). The one calculation for release and send:
 * `computeCourseResult` on the PUBLISHED scheme, `gradeFor` + `levelFor` on the bands.
 */
async function failedByStudent(
  db: Db,
  bands: Bands,
  termId: string,
  enrollmentFilter: Prisma.EnrollmentWhereInput,
  subjectCodes?: readonly string[],
): Promise<{ released: Map<string, Set<string>>; failed: Map<string, FollowupFailedSubject[]> }> {
  const levels = bands.map((b) => ({ letter: b.letter, level: b.level as GradedLevel }));
  // Released = ENROLLED in an ACTIVE + VISIBLE offering of the term (results.service.ts).
  const offerings = await db.courseOffering.findMany({
    where: {
      termId,
      status: 'ACTIVE',
      visibility: 'VISIBLE',
      ...(subjectCodes ? { course: { code: { in: [...subjectCodes] } } } : {}),
    },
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
  const released = new Map<string, Set<string>>();
  const failed = new Map<string, FollowupFailedSubject[]>();
  if (offerings.length === 0) return { released, failed };
  const offeringIds = offerings.map((o) => o.id);
  const enrollmentWhere = {
    AND: [
      enrollmentFilter,
      {
        status: 'ENROLLED',
        offeringId: { in: offeringIds },
        student: { studyStatus: 'ACTIVE' },
      },
    ],
  } satisfies Prisma.EnrollmentWhereInput;

  // One after the other: a transaction is one connection.
  const enrollments = await db.enrollment.findMany({
    where: enrollmentWhere,
    select: { id: true, offeringId: true, student: { select: { studentCode: true } } },
  });
  const scores = await db.assessmentScore.findMany({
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
  const offeringById = new Map(offerings.map((o) => [o.id, o]));

  for (const e of enrollments) {
    const offering = offeringById.get(e.offeringId);
    if (!offering) continue;
    const code = e.student.studentCode;
    const seen = released.get(code) ?? new Set<string>();
    seen.add(offering.course.code);
    released.set(code, seen);
    const items = offering.schemes[0]?.items;
    if (!items || items.length === 0) continue;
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
    const list = failed.get(code) ?? [];
    list.push({
      subjectCode: offering.course.code,
      subjectName: offering.title,
      finalScore: result.finalScore,
      grade,
    });
    failed.set(code, list);
  }
  return { released, failed };
}

const bySubject = (list: FollowupFailedSubject[]) =>
  list.toSorted((a, b) => a.subjectCode.localeCompare(b.subjectCode));

/** The term's failing ACTIVE students and their failed released subjects. Read only. */
export async function computeTermFailures(tx: Db, termId: string): Promise<TermFailures> {
  const { term, bands } = await termGrading(tx, termId);
  const base = { generationId: term.generationId, termNumber: term.number };
  if (!bands) return { ...base, noGradeScale: true, students: [] };
  const { failed } = await failedByStudent(tx, bands, termId, {});
  const students = [...failed.entries()]
    .map(([studentCode, failedSubjects]) => ({
      studentCode,
      failedSubjects: bySubject(failedSubjects),
    }))
    .toSorted((a, b) => a.studentCode.localeCompare(b.studentCode));
  return { ...base, noGradeScale: false, students };
}

/**
 * At send time, for one student and the subjects of the job (without `subjectCodes`: every subject
 * of the term): which are still released to them
 * and which still fail, recomputed now with the same calculation as `computeTermFailures` (a
 * mark corrected since the release is taken into account). Read only.
 */
export async function computeStudentFailures(
  db: Db,
  termId: string,
  studentId: string,
  subjectCodes?: readonly string[],
): Promise<StudentFailures> {
  if (subjectCodes?.length === 0) {
    return { noGradeScale: false, releasedSubjectCodes: [], failedSubjects: [] };
  }
  const { bands } = await termGrading(db, termId);
  if (!bands) return { noGradeScale: true, releasedSubjectCodes: [], failedSubjects: [] };
  const { released, failed } = await failedByStudent(
    db,
    bands,
    termId,
    { studentId },
    subjectCodes,
  );
  const releasedCodes = [...released.values()].flatMap((set) => [...set]).toSorted();
  const failedSubjects = bySubject([...failed.values()].flat());
  return { noGradeScale: false, releasedSubjectCodes: releasedCodes, failedSubjects };
}

/** A student's highest `student_terms` row: term number, class and program. */
export interface LatestStudentTerm {
  termNumber: number;
  className: string;
  program: { code: string; name: string };
}

/**
 * The highest-term enrollment of each given student, in one query (Follow-up's student object:
 * `currentTerm`, `class`, `program`). Students without any `student_terms` row are absent.
 */
export async function latestStudentTerms(
  db: Db,
  studentIds: readonly string[],
): Promise<Map<string, LatestStudentTerm>> {
  if (studentIds.length === 0) return new Map();
  const rows = await db.$queryRaw<
    {
      student_id: string;
      term_number: number;
      class_name: string;
      program_code: string;
      program_name: string;
    }[]
  >`
    SELECT DISTINCT ON (st.student_id)
           st.student_id::text AS student_id, t.number AS term_number, c.name::text AS class_name,
           p.code::text AS program_code, p.name AS program_name
      FROM student_terms st
      JOIN terms t ON t.id = st.term_id
      JOIN term_classes c ON c.id = st.class_id
      JOIN programs p ON p.id = st.program_id
     WHERE st.student_id = ANY(${[...studentIds]}::uuid[])
     ORDER BY st.student_id, t.number DESC`;
  return new Map(
    rows.map((r) => [
      r.student_id,
      {
        termNumber: Number(r.term_number),
        className: r.class_name,
        program: { code: r.program_code, name: r.program_name },
      },
    ]),
  );
}
