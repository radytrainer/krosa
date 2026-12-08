import type { Prisma, PrismaClient } from '@ssrs/database';
import type { ParsedCourse, ParsedCriterion, SubjectRow } from '@ssrs/sheets';
import type { StudentChange, StudentMarkValue } from '@ssrs/shared';
import { isNewOffering } from './promote.js';
import { sameSchemeItems } from './scheme-diff.js';
import {
  expectedInTab,
  filterRowsForTerm,
  type Audience,
  type TermConfig,
  type TermDecision,
} from './student-terms.js';
import type { SyncCounts, SyncDeps, SyncIssue } from './types.js';

export interface CourseContext {
  syncJobId: string;
  sourceId: string;
  generationId: string;
  /** The admin who started the sync. */
  requestedById: string;
  studentIdByCode: Map<string, string>;
  now: Date;
  hooks?: SyncDeps['hooks'];
  /** The term's enrollments and this tab's audience (term workbooks). */
  term?: CourseTerm;
  /**
   * Single-student sync (decisions.md SS1–SS9): only this student's rows, enrollment and marks;
   * the subject (offering, audience, criteria, scheme) is only compared, never changed. A
   * difference skips the tab (SUBJECT_NEEDS_FULL_SYNC). Must run in a shared transaction.
   */
  only?: StudentOnly;
}

export interface StudentOnly {
  studentCode: string;
  /** Receives every change written for the student. */
  collect: StudentChange[];
}

/** The tab is skipped by a student sync: its subject differs from what is stored. */
export const SUBJECT_NEEDS_FULL_SYNC = 'SUBJECT_NEEDS_FULL_SYNC';

export interface CourseTerm {
  config: TermConfig;
  /** null: the term has several programs and nobody confirmed who takes this tab. */
  audience: Audience | null;
  decisions: ReadonlyMap<string, TermDecision>;
}

/** Who should and who does appear in the tab, for "missing" warnings. */
interface TabPresence {
  expected: Set<string>;
  listed: Set<string>;
}

export interface CourseResult {
  rejected: boolean;
  issues: SyncIssue[];
  counts: Pick<SyncCounts, 'offerings' | 'criteria' | 'schemes' | 'enrollments' | 'scores'>;
}

type Tx = Prisma.TransactionClient;
const TX_OPTIONS = { maxWait: 30_000, timeout: 120_000 } as const;
const upper = (s: string) => s.toUpperCase();

function zeroCounts(): CourseResult['counts'] {
  return {
    offerings: { created: 0, updated: 0, unchanged: 0, rejected: 0, failed: 0 },
    criteria: { created: 0, updated: 0, unchanged: 0 },
    schemes: { published: 0, drafted: 0, unchanged: 0, skipped: 0 },
    enrollments: { created: 0, unchanged: 0, missingInSource: 0, commentsUpdated: 0 },
    scores: { created: 0, updated: 0, unchanged: 0, rejected: 0, clearedInSource: 0 },
  };
}

/** Thrown inside the transaction to roll back nothing-written rejections cleanly. */
class CourseRejected extends Error {
  constructor(readonly issue: SyncIssue) {
    super(issue.message);
  }
}

/**
 * Applies one confirmed subject tab in a single transaction: criteria, grading scheme,
 * enrollments and marks with revision history. Idempotent: unchanged data produces no writes
 * beyond "last seen" markers. Visibility is never touched: only a term release changes it.
 */
export async function applyCourse(
  prisma: PrismaClient,
  ctx: CourseContext,
  parsed: ParsedCourse,
  /** Runs inside this transaction instead of its own (all-or-nothing sheet changes). */
  shared?: Tx,
): Promise<CourseResult> {
  const counts = zeroCounts();
  const issues: SyncIssue[] = [];
  const only = ctx.only;
  if (only) {
    // Everything below sees this one student only, so the same code writes nothing else.
    parsed = {
      ...parsed,
      rows: parsed.rows.filter((r) => r.studentCode === only.studentCode),
      duplicateStudents: parsed.duplicateStudents.filter((c) => c === only.studentCode),
    };
  }
  let course = parsed;
  let presence: TabPresence | undefined;
  const audience = ctx.term?.audience;
  if (ctx.term) {
    if (!audience) {
      const rejected = zeroCounts();
      rejected.offerings.rejected = 1;
      const issue: SyncIssue = {
        severity: 'ERROR',
        scope: 'COURSE',
        code: 'AUDIENCE_REQUIRED',
        message: `Choose who takes "${parsed.worksheet}" (shared, or one program) and confirm the tab again; its scores were not synced.`,
        sheetTab: parsed.worksheet,
        courseKey: parsed.courseKey,
      };
      return { rejected: true, issues: [issue], counts: rejected };
    }
    const filtered = filterRowsForTerm(ctx.term.config, parsed, audience, ctx.term.decisions);
    issues.push(...filtered.issues);
    course = {
      ...parsed,
      rows: filtered.rows,
      duplicateStudents: [...parsed.duplicateStudents, ...filtered.held],
    };
    presence = {
      expected: expectedInTab(audience, ctx.term.decisions),
      listed: new Set([...parsed.rows.map((r) => r.studentCode), ...parsed.duplicateStudents]),
    };
  }

  const run = (work: (tx: Tx) => Promise<void>) =>
    shared ? work(shared) : prisma.$transaction(work, TX_OPTIONS);
  try {
    await run(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ssrs:sync:offering:${ctx.generationId}:${upper(course.courseKey)}`}))`;
      const { offeringId, restarted } = only
        ? await storedSubject(tx, ctx, course, audience, counts)
        : await upsertOffering(tx, ctx, course, counts);
      if (audience && !only) await syncAudience(tx, offeringId, audience);
      const criterionIdByKey = await syncCriteria(tx, offeringId, course, counts, issues, !!only);
      await syncScheme(tx, ctx, offeringId, course, criterionIdByKey, counts, !!only);
      const enrollmentIdByCode = await syncEnrollments(
        tx,
        ctx,
        offeringId,
        course,
        counts,
        issues,
        restarted,
        presence,
      );
      await syncScores(
        tx,
        ctx,
        offeringId,
        course,
        criterionIdByKey,
        enrollmentIdByCode,
        counts,
        issues,
      );
      await ctx.hooks?.beforeCourseCommit?.(course.courseKey);
    });
  } catch (err) {
    if (err instanceof CourseRejected) {
      const rejected = zeroCounts();
      rejected.offerings.rejected = 1;
      return { rejected: true, issues: [err.issue], counts: rejected };
    }
    throw err;
  }
  return { rejected: false, issues, counts };
}

// ---------------------------------------------------------------------------------------------

/**
 * An archived subject whose tab came back starts empty, as if it were new: its marks are cleared
 * and its enrollments withdrawn, so only what the sheet holds now is shown. Nothing is deleted:
 * the old marks stay in the history, and enrollments the tab lists are restored by this sync.
 */
async function restartSubject(
  tx: Tx,
  ctx: CourseContext,
  offering: { id: string; termId: string },
  course: ParsedCourse,
): Promise<void> {
  const scores = await tx.assessmentScore.findMany({
    where: { offeringId: offering.id, status: { not: 'CLEARED' } },
  });
  if (scores.length > 0) {
    await tx.assessmentScore.updateMany({
      where: { id: { in: scores.map((s) => s.id) } },
      data: { status: 'CLEARED', syncJobId: ctx.syncJobId },
    });
    await tx.assessmentScoreRevision.createMany({
      data: scores.map((s) => ({
        scoreId: s.id,
        oldStatus: s.status,
        oldMark: s.mark,
        newStatus: 'CLEARED' as const,
        newMark: s.mark,
        syncJobId: ctx.syncJobId,
        sourceTab: course.worksheet,
      })),
    });
  }
  await tx.enrollment.updateMany({
    where: { offeringId: offering.id },
    data: { status: 'WITHDRAWN', presentInSource: false },
  });
  await tx.auditLog.create({
    data: {
      actorType: 'USER',
      actorUserId: ctx.requestedById,
      action: 'subject.reactivated',
      entityType: 'offering',
      entityId: offering.id,
      metadata: {
        termId: offering.termId,
        sourceId: ctx.sourceId,
        syncJobId: ctx.syncJobId,
        subject: course.title,
        tab: course.worksheet,
        clearedScores: scores.length,
      },
    },
  });
}

/** The offering exists since the tab was confirmed; only its sheet-derived fields can change. */
async function upsertOffering(
  tx: Tx,
  ctx: CourseContext,
  course: ParsedCourse,
  counts: CourseResult['counts'],
): Promise<{ offeringId: string; restarted: boolean }> {
  const existing = await tx.courseOffering.findUnique({ where: { id: course.offeringId } });
  if (!existing) {
    throw new CourseRejected({
      severity: 'ERROR',
      scope: 'COURSE',
      code: 'OFFERING_NOT_FOUND',
      message: `The subject for tab "${course.worksheet}" no longer exists. Confirm the tab again.`,
      sheetTab: course.worksheet,
      courseKey: course.courseKey,
    });
  }
  const data: Prisma.CourseOfferingUpdateInput = {};
  const restarted = existing.status === 'ARCHIVED';
  if (restarted) {
    await restartSubject(tx, ctx, existing, course);
    data.status = 'ACTIVE';
    data.archivedAt = null;
  }
  if (existing.title !== course.title) data.title = course.title;
  if (existing.sheetTab !== course.worksheet) data.sheetTab = course.worksheet;
  if (existing.sourceId !== ctx.sourceId) data.source = { connect: { id: ctx.sourceId } };
  if (Object.keys(data).length > 0) {
    await tx.courseOffering.update({ where: { id: existing.id }, data });
    counts.offerings.updated++;
  } else {
    counts.offerings.unchanged++;
  }
  return { offeringId: existing.id, restarted };
}

/** The tab skipped by a student sync, with the reason. Nothing was written for it. */
function needsFullSync(course: ParsedCourse, reason: string): CourseRejected {
  return new CourseRejected({
    severity: 'WARNING',
    scope: 'COURSE',
    code: SUBJECT_NEEDS_FULL_SYNC,
    message: `${reason} This tab was skipped: run a full term sync.`,
    sheetTab: course.worksheet,
    courseKey: course.courseKey,
  });
}

/**
 * Student sync: the stored subject, unchanged. A subject not yet saved, archived, or whose
 * title, tab, sheet or audience the full sync would change skips the tab.
 */
async function storedSubject(
  tx: Tx,
  ctx: CourseContext,
  course: ParsedCourse,
  audience: Audience | null | undefined,
  counts: CourseResult['counts'],
): Promise<{ offeringId: string; restarted: false }> {
  const existing = isNewOffering(course.offeringId)
    ? null
    : await tx.courseOffering.findUnique({ where: { id: course.offeringId } });
  if (!existing) throw needsFullSync(course, `"${course.title}" is not saved yet.`);
  if (existing.status === 'ARCHIVED') {
    throw needsFullSync(course, `"${course.title}" is archived.`);
  }
  if (
    existing.title !== course.title ||
    existing.sheetTab !== course.worksheet ||
    existing.sourceId !== ctx.sourceId
  ) {
    throw needsFullSync(course, `The subject of "${course.worksheet}" was renamed or moved.`);
  }
  if (audience) {
    const current = await tx.offeringProgram.findMany({ where: { offeringId: existing.id } });
    if (!sameAudience(current, audience)) {
      throw needsFullSync(course, `Who takes "${course.title}" changed.`);
    }
  }
  counts.offerings.unchanged++;
  return { offeringId: existing.id, restarted: false };
}

const audiencePrograms = (audience: Audience) =>
  audience.kind === 'PROGRAM' ? [audience.programId] : [];

function sameAudience(current: readonly { programId: string }[], audience: Audience): boolean {
  const wanted = audiencePrograms(audience);
  return current.length === wanted.length && current.every((c) => wanted.includes(c.programId));
}

/** Who takes the subject, as offering_programs rows: none = shared by every program. */
async function syncAudience(tx: Tx, offeringId: string, audience: Audience): Promise<void> {
  const current = await tx.offeringProgram.findMany({ where: { offeringId } });
  const wanted = audiencePrograms(audience);
  if (sameAudience(current, audience)) return;
  await tx.offeringProgram.deleteMany({ where: { offeringId } });
  if (wanted.length > 0) {
    await tx.offeringProgram.createMany({
      data: wanted.map((programId) => ({ offeringId, programId })),
    });
  }
}

interface StoredCriterion {
  id: string;
  key: string;
  name: string;
  category: ParsedCriterion['category'];
  displayOrder: number;
  isActive: boolean;
}

export interface CriteriaDiff {
  /** Upper-cased key → id of the stored criteria the sheet still maps. */
  ids: Map<string, string>;
  create: ParsedCriterion[];
  update: { id: string; data: Prisma.AssessmentCriterionUpdateInput }[];
  unchanged: number;
  /** Active criteria the tab no longer maps (kept, with their marks). */
  removed: StoredCriterion[];
}

/** What the sheet's criteria change in the stored ones. Pure: shared by both sync kinds. */
export function diffCriteria(
  existing: readonly StoredCriterion[],
  criteria: readonly ParsedCriterion[],
): CriteriaDiff {
  const byKey = new Map(existing.map((c) => [upper(c.key), c]));
  const sheetKeys = new Set(criteria.map((c) => upper(c.key)));
  const diff: CriteriaDiff = { ids: new Map(), create: [], update: [], unchanged: 0, removed: [] };
  for (const parsed of criteria) {
    const current = byKey.get(upper(parsed.key));
    if (!current) {
      diff.create.push(parsed);
      continue;
    }
    diff.ids.set(upper(parsed.key), current.id);
    const data: Prisma.AssessmentCriterionUpdateInput = {};
    if (current.name !== parsed.name) data.name = parsed.name;
    if (current.category !== parsed.category) data.category = parsed.category;
    if (current.displayOrder !== parsed.order) data.displayOrder = parsed.order;
    if (Object.keys(data).length > 0) diff.update.push({ id: current.id, data });
    else diff.unchanged++;
  }
  diff.removed = existing.filter((c) => c.isActive && !sheetKeys.has(upper(c.key)));
  return diff;
}

/**
 * Creates new criteria and applies cosmetic changes (name, category, order). `readOnly` (student
 * sync): any difference skips the tab instead.
 */
async function syncCriteria(
  tx: Tx,
  offeringId: string,
  course: ParsedCourse,
  counts: CourseResult['counts'],
  issues: SyncIssue[],
  readOnly = false,
): Promise<Map<string, string>> {
  const existing = await tx.assessmentCriterion.findMany({ where: { offeringId } });
  const diff = diffCriteria(existing, course.criteria);
  if (readOnly) {
    if (diff.create.length > 0 || diff.update.length > 0 || diff.removed.length > 0) {
      throw needsFullSync(course, `The columns of "${course.worksheet}" changed.`);
    }
    counts.criteria.unchanged += diff.unchanged;
    return diff.ids;
  }
  const result = diff.ids;

  const toCreate: Prisma.AssessmentCriterionCreateManyInput[] = diff.create.map((parsed) => ({
    offeringId,
    key: parsed.key,
    name: parsed.name,
    category: parsed.category,
    displayOrder: parsed.order,
  }));
  for (const { id, data } of diff.update) {
    await tx.assessmentCriterion.update({ where: { id }, data });
    counts.criteria.updated++;
  }
  counts.criteria.unchanged += diff.unchanged;
  if (toCreate.length > 0) {
    const created = await tx.assessmentCriterion.createManyAndReturn({
      data: toCreate,
      select: { id: true, key: true },
    });
    for (const c of created) result.set(upper(c.key), c.id);
    counts.criteria.created += created.length;
  }
  for (const c of diff.removed) {
    issues.push({
      severity: 'WARNING',
      scope: 'CELL',
      code: 'CRITERION_REMOVED_IN_SOURCE',
      message: `Column "${c.name}" is no longer mapped in this tab. It is kept with its marks but does not count towards the total.`,
      sheetTab: course.worksheet,
      courseKey: course.courseKey,
      criterionKey: c.key,
    });
  }
  return result;
}

/**
 * The weights confirmed on the mapping screen are authoritative: when they differ from the
 * published scheme, a new version is published and the old one archived. Results always use
 * the newest confirmed weights, and past versions stay on record.
 */
async function syncScheme(
  tx: Tx,
  ctx: CourseContext,
  offeringId: string,
  course: ParsedCourse,
  criteria: Map<string, string>,
  counts: CourseResult['counts'],
  readOnly = false,
): Promise<void> {
  const items = course.criteria.map((c) => {
    const criterionId = criteria.get(upper(c.key));
    if (!criterionId) throw new Error(`Criterion ${c.key} missing after sync`);
    return { criterionId, maxMark: c.maxMark, weight: c.weight };
  });
  const published = await tx.gradingScheme.findFirst({
    where: { offeringId, status: 'PUBLISHED' },
    include: { items: true },
  });
  if (published && sameSchemeItems(published.items, items)) {
    counts.schemes.unchanged++;
    return;
  }
  if (readOnly)
    throw needsFullSync(course, `The weights or maximum marks of "${course.worksheet}" changed.`);
  if (published) {
    await tx.gradingScheme.update({ where: { id: published.id }, data: { status: 'ARCHIVED' } });
  }
  const last = await tx.gradingScheme.aggregate({ where: { offeringId }, _max: { version: true } });
  const version = (last._max.version ?? 0) + 1;
  // Follow the DB-enforced lifecycle: items can only be written while the scheme is a DRAFT.
  const draft = await tx.gradingScheme.create({
    data: {
      offeringId,
      version,
      status: 'DRAFT',
      origin: 'SHEET',
      totalWeight: '100',
      syncJobId: ctx.syncJobId,
      items: { create: items },
    },
  });
  await tx.gradingScheme.update({
    where: { id: draft.id },
    data: { status: 'PUBLISHED', publishedAt: ctx.now },
  });
  await tx.auditLog.create({
    data: {
      actorType: 'SYSTEM',
      action: 'scheme.published',
      entityType: 'grading_scheme',
      entityId: draft.id,
      metadata: { offeringId, version, origin: 'SHEET', syncJobId: ctx.syncJobId },
    },
  });
  counts.schemes.published++;
}

const fixedTotal = (row: SubjectRow) => row.sheetTotal?.toFixed(3) ?? null;

const markValue = (m: {
  status: string;
  mark: { toString(): string } | null;
}): StudentMarkValue => ({
  status: m.status,
  mark: m.mark === null ? null : m.mark.toString(),
});

/** Where a student sync's change happened. */
const changeAt = (course: ParsedCourse) => ({
  courseKey: course.courseKey,
  subject: course.title,
  sheetTab: course.worksheet,
});

async function syncEnrollments(
  tx: Tx,
  ctx: CourseContext,
  offeringId: string,
  course: ParsedCourse,
  counts: CourseResult['counts'],
  issues: SyncIssue[],
  restarted: boolean,
  presence?: TabPresence,
): Promise<Map<string, string>> {
  const only = ctx.only;
  const existing = await tx.enrollment.findMany({
    where: { offeringId, ...(only ? { student: { studentCode: only.studentCode } } : {}) },
    include: { student: { select: { studentCode: true } } },
  });
  const byStudentId = new Map(existing.map((e) => [e.studentId, e]));
  const enrollmentIdByCode = new Map<string, string>();
  const seenIds: string[] = [];
  const toCreate: { studentId: string; code: string; row: SubjectRow }[] = [];

  for (const row of course.rows) {
    const studentId = ctx.studentIdByCode.get(row.studentCode);
    if (!studentId) continue; // rejected while applying the roster (already reported)
    const current = byStudentId.get(studentId);
    if (current) {
      seenIds.push(current.id);
      if (only && !current.presentInSource) {
        // Flagged missing by an earlier sync; listed again (the update below restores it).
        only.collect.push({
          kind: 'ENROLLMENT_RELISTED',
          ...changeAt(course),
          old: null,
          new: null,
        });
      }
      enrollmentIdByCode.set(row.studentCode, current.id);
      counts.enrollments.unchanged++;
      const sheetTotal = fixedTotal(row);
      const stored = current.teacherComment ?? null;
      // A comment over the length limit was reported by the parser; the stored one stays.
      const comment = row.commentRejected ? stored : row.comment;
      if (comment !== stored || (current.sheetTotal?.toFixed(3) ?? null) !== sheetTotal) {
        await tx.enrollment.update({
          where: { id: current.id },
          data: { teacherComment: comment, sheetTotal },
        });
      }
      if (comment !== stored) {
        counts.enrollments.commentsUpdated++;
        only?.collect.push({ kind: 'COMMENT', ...changeAt(course), old: stored, new: comment });
      }
    } else {
      toCreate.push({ studentId, code: row.studentCode, row });
    }
  }
  if (toCreate.length > 0) {
    const created = await tx.enrollment.createManyAndReturn({
      data: toCreate.map((c) => ({
        studentId: c.studentId,
        offeringId,
        lastSeenSyncJobId: ctx.syncJobId,
        teacherComment: c.row.commentRejected ? null : c.row.comment,
        sheetTotal: fixedTotal(c.row),
      })),
      select: { id: true, studentId: true },
    });
    for (const c of toCreate) {
      if (!only) break;
      only.collect.push({ kind: 'ENROLLMENT_NEW', ...changeAt(course), old: null, new: null });
      const comment = c.row.commentRejected ? null : c.row.comment;
      if (comment !== null) {
        only.collect.push({ kind: 'COMMENT', ...changeAt(course), old: null, new: comment });
      }
    }
    const codeById = new Map(toCreate.map((c) => [c.studentId, c.code]));
    for (const e of created) {
      const code = codeById.get(e.studentId);
      if (code) enrollmentIdByCode.set(code, e.id);
    }
    counts.enrollments.created += created.length;
  }
  if (seenIds.length > 0) {
    await tx.enrollment.updateMany({
      where: { id: { in: seenIds } },
      data: {
        presentInSource: true,
        lastSeenSyncJobId: ctx.syncJobId,
        ...(restarted ? { status: 'ENROLLED' as const } : {}),
      },
    });
  }

  // Never delete on disappearance (SYNC-08): flag, report, keep marks.
  const seen = new Set(seenIds);
  const duplicates = new Set(course.duplicateStudents);
  // A subject ended by a program switch is not expected in the tab any more.
  const missing = existing.filter(
    (e) =>
      !seen.has(e.id) &&
      e.presentInSource &&
      e.endedReason === null &&
      !duplicates.has(e.student.studentCode),
  );
  if (presence) {
    const enrolled = new Set(existing.map((e) => e.student.studentCode));
    for (const code of presence.expected) {
      if (presence.listed.has(code) || enrolled.has(code)) continue;
      // Students of other programs are absent from a program's subject by design: no warning.
      issues.push({
        severity: 'WARNING',
        scope: 'ROW',
        code: 'STUDENT_MISSING_FROM_TAB',
        message: `Student ${code} takes this subject but is not listed in its tab.`,
        sheetTab: course.worksheet,
        courseKey: course.courseKey,
        studentCode: code,
      });
    }
  }
  if (missing.length > 0) {
    await tx.enrollment.updateMany({
      where: { id: { in: missing.map((e) => e.id) } },
      data: { presentInSource: false },
    });
    counts.enrollments.missingInSource += missing.length;
    for (const e of missing) {
      only?.collect.push({ kind: 'ENROLLMENT_MISSING', ...changeAt(course), old: null, new: null });
      issues.push({
        severity: 'WARNING',
        scope: 'ROW',
        code: 'ENROLLMENT_MISSING_IN_SOURCE',
        message: `Student ${e.student.studentCode} is no longer listed in this course's tab. The enrollment and marks are kept.`,
        sheetTab: course.worksheet,
        courseKey: course.courseKey,
        studentCode: e.student.studentCode,
      });
    }
  }
  return enrollmentIdByCode;
}

async function syncScores(
  tx: Tx,
  ctx: CourseContext,
  offeringId: string,
  course: ParsedCourse,
  criteria: Map<string, string>,
  enrollmentIdByCode: Map<string, string>,
  counts: CourseResult['counts'],
  issues: SyncIssue[],
): Promise<void> {
  const only = ctx.only;
  const existing = await tx.assessmentScore.findMany({
    where: {
      offeringId,
      ...(only ? { enrollment: { student: { studentCode: only.studentCode } } } : {}),
    },
  });
  const byKey = new Map(existing.map((s) => [`${s.enrollmentId}:${s.criterionId}`, s]));
  const keyByCriterionId = new Map(course.criteria.map((c) => [criteria.get(upper(c.key)), c.key]));
  const markChange = (keyUpper: string, old: StudentMarkValue | null, next: StudentMarkValue) => {
    const criterion = course.criteria.find((c) => upper(c.key) === keyUpper);
    only?.collect.push({
      kind: 'MARK',
      ...changeAt(course),
      criterionKey: criterion?.key ?? keyUpper,
      criterionLabel: criterion?.name ?? keyUpper,
      old,
      new: next,
    });
  };

  const creates: Prisma.AssessmentScoreCreateManyInput[] = [];
  const revisions: Prisma.AssessmentScoreRevisionCreateManyInput[] = [];

  for (const row of course.rows) {
    const enrollmentId = enrollmentIdByCode.get(row.studentCode);
    if (!enrollmentId) continue;
    for (const [keyUpper, value] of row.marks) {
      const criterionId = criteria.get(keyUpper);
      if (!criterionId) continue;
      const current = byKey.get(`${enrollmentId}:${criterionId}`);
      const cellAt = {
        sheetTab: course.worksheet,
        rowNumber: row.rowNumber,
        courseKey: course.courseKey,
        studentCode: row.studentCode,
        criterionKey: keyByCriterionId.get(criterionId) ?? keyUpper,
        columnKey: keyByCriterionId.get(criterionId) ?? keyUpper,
      };

      if (value === 'BLANK') {
        // Blank means not entered (D3), also for a mark that was erased. It stays in the history.
        if (current && current.status !== 'CLEARED') {
          await tx.assessmentScore.update({
            where: { id: current.id },
            data: {
              status: 'CLEARED',
              sourceId: ctx.sourceId,
              sourceTab: course.worksheet,
              sourceRow: row.rowNumber,
              syncJobId: ctx.syncJobId,
            },
          });
          revisions.push({
            scoreId: current.id,
            oldStatus: current.status,
            oldMark: current.mark,
            newStatus: 'CLEARED',
            newMark: current.mark,
            syncJobId: ctx.syncJobId,
            sourceTab: course.worksheet,
            sourceRow: row.rowNumber,
          });
          counts.scores.clearedInSource++;
          markChange(keyUpper, markValue(current), { status: 'CLEARED', mark: null });
          issues.push({
            severity: 'WARNING',
            scope: 'CELL',
            code: 'MARK_CLEARED_IN_SOURCE',
            message: `The cell is now empty, so the mark (${current.mark.toString()}) no longer counts. It stays in the history.`,
            ...cellAt,
          });
        }
        continue;
      }

      if (current) {
        if (current.status === value.status && current.mark.equals(value.mark)) {
          counts.scores.unchanged++;
          continue;
        }
        await tx.assessmentScore.update({
          where: { id: current.id },
          data: {
            status: value.status,
            mark: value.mark,
            sourceId: ctx.sourceId,
            sourceTab: course.worksheet,
            sourceRow: row.rowNumber,
            syncJobId: ctx.syncJobId,
          },
        });
        revisions.push({
          scoreId: current.id,
          oldStatus: current.status,
          oldMark: current.mark,
          newStatus: value.status,
          newMark: value.mark,
          syncJobId: ctx.syncJobId,
          sourceTab: course.worksheet,
          sourceRow: row.rowNumber,
        });
        counts.scores.updated++;
        markChange(keyUpper, markValue(current), markValue(value));
      } else {
        markChange(keyUpper, null, markValue(value));
        creates.push({
          enrollmentId,
          offeringId,
          criterionId,
          status: value.status,
          mark: value.mark,
          sourceId: ctx.sourceId,
          sourceTab: course.worksheet,
          sourceRow: row.rowNumber,
          syncJobId: ctx.syncJobId,
        });
      }
    }
  }

  if (creates.length > 0) {
    const created = await tx.assessmentScore.createManyAndReturn({
      data: creates,
      select: { id: true, status: true, mark: true, sourceTab: true, sourceRow: true },
    });
    for (const s of created) {
      revisions.push({
        scoreId: s.id,
        newStatus: s.status,
        newMark: s.mark,
        syncJobId: ctx.syncJobId,
        sourceTab: s.sourceTab,
        sourceRow: s.sourceRow,
      });
    }
    counts.scores.created += created.length;
  }
  if (revisions.length > 0) await tx.assessmentScoreRevision.createMany({ data: revisions });
}
