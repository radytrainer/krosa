import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from '@ssrs/database';
import {
  countStudentChanges,
  generationStatus,
  type StudentChange,
  type StudentSyncCounts,
  type StudentSyncPreview,
  type StudentSyncSkippedTab,
  type StudentSyncWarning,
} from '@ssrs/shared';
import {
  isMetaIssueCode,
  readTermWorkbook,
  type ParsedCourse,
  type SheetsReader,
  type TermWorkbookRead,
} from '@ssrs/sheets';
import { applyCourse, SUBJECT_NEEDS_FULL_SYNC, type CourseTerm } from './apply-course.js';
import { audienceByCourseKey, confirmedTabs, TAB_MAPPINGS_INCLUDE } from './confirmed.js';
import { compareNames } from './names.js';
import { replacedSource } from './replacement.js';
import { screenRoster } from './roster-check.js';
import {
  loadTermConfig,
  planStudentTerms,
  tabAudience,
  type ExistingTerm,
  type TermDecision,
} from './student-terms.js';
import { addCounts, emptyCounts, type SyncCounts, type SyncIssue } from './types.js';

/**
 * "Sync this student" (docs/decisions.md SS1–SS9): one student's marks and comments of one term
 * from the term's ACTIVE sheet. It runs the full sync's own apply code (`applyCourse` with
 * `only`), filtered to the student, never writing a name, class, program, term enrollment,
 * subject, criterion or scheme. Everything after the sheet read runs in one transaction, which
 * first locks the student's term enrollment (FOR SHARE) and decides on it. The preview runs
 * exactly that transaction and rolls it back; the job commits it only when the change list hashes
 * to what the admin confirmed.
 */

type Db = PrismaClient | Prisma.TransactionClient;
type Tx = Prisma.TransactionClient;
const STUDENT_TX = { maxWait: 30_000, timeout: 120_000 } as const;

export const STUDENT_SOURCE_INCLUDE = {
  generation: true,
  term: true,
  tabMappings: { include: TAB_MAPPINGS_INCLUDE },
} satisfies Prisma.GoogleSheetSourceInclude;

export type StudentSyncSource = Prisma.GoogleSheetSourceGetPayload<{
  include: typeof STUDENT_SOURCE_INCLUDE;
}>;

export interface StudentSyncRefusal {
  failureCode: string;
  failureMessage: string;
}

const refuse = (failureCode: string, failureMessage: string): { refusal: StudentSyncRefusal } => ({
  refusal: { failureCode, failureMessage },
});

export const STUDENT_SHEET_CHANGED: StudentSyncRefusal = {
  failureCode: 'STUDENT_SHEET_CHANGED',
  failureMessage:
    'The sheet changed since the preview. Nothing was changed. Run the preview again.',
};

export const NOTHING_TO_SYNC: StudentSyncRefusal = {
  failureCode: 'NOTHING_TO_SYNC',
  failureMessage: 'Nothing to change: the sheet matches.',
};

export const STUDENT_DELETED: StudentSyncRefusal = {
  failureCode: 'STUDENT_DELETED',
  failureMessage: 'The student of this sync no longer exists. Nothing was changed.',
};

const FULL_SYNC = 'run a full term sync';

/** Code-unit order: the same in the API and the worker, whatever their locale. */
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Reads what a sync of this source applies (the same call for both sync kinds). */
export function readSourceWorkbook(
  reader: SheetsReader,
  source: StudentSyncSource,
  confirmed: ReturnType<typeof confirmedTabs> = confirmedTabs(source.tabMappings),
): Promise<TermWorkbookRead> {
  return readTermWorkbook(
    reader,
    source.spreadsheetId,
    {
      generationCode: source.generation.code,
      termNumber: source.term.number,
      rosterTab: source.rosterTab,
      ignoredTabs: [
        ...source.ignoredTabs,
        ...source.tabMappings.filter((t) => t.status === 'IGNORED').map((t) => t.tabName),
      ],
    },
    confirmed,
  );
}

export interface StudentSyncStudent {
  id: string;
  studentCode: string;
  generationId: string;
  fullName: string;
  firstName: string | null;
  lastName: string | null;
  gender: string;
}

/**
 * The refusals that need no sheet (checked before Google is read): the sheet is not the term's
 * ACTIVE one, the generation is Archived or Graduated, a replacement of the term is pending, the
 * student is gone, not of the generation, or has no enrollment in the term.
 */
export async function studentSyncBlock(
  db: Db,
  source: StudentSyncSource,
  studentId: string,
  now: Date,
): Promise<{ refusal: StudentSyncRefusal } | { student: StudentSyncStudent }> {
  if (source.status !== 'ACTIVE') {
    return refuse('SOURCE_NOT_ACTIVE', 'The sheet is no longer the active sheet of this term.');
  }
  const lifecycle = generationStatus(source.generation, now);
  if (lifecycle === 'ARCHIVED') return refuse('GENERATION_ARCHIVED', 'The generation is archived.');
  if (lifecycle === 'GRADUATED') {
    return refuse(
      'GENERATION_GRADUATED',
      'The generation has graduated (its end date has passed).',
    );
  }
  const pending = await db.googleSheetSource.findMany({
    where: { termId: source.termId, status: 'PENDING' },
    select: { id: true, termId: true, spreadsheetId: true, status: true },
  });
  for (const p of pending) {
    if (await replacedSource(db, p)) {
      return refuse(
        'REPLACEMENT_PENDING',
        'A replacement sheet of this term is waiting. Finish or remove it first.',
      );
    }
  }
  const student = await db.student.findUnique({
    where: { id: studentId },
    select: {
      id: true,
      studentCode: true,
      generationId: true,
      fullName: true,
      firstName: true,
      lastName: true,
      gender: true,
    },
  });
  if (!student) return refuse('STUDENT_NOT_FOUND', 'The student no longer exists.');
  if (student.generationId !== source.generationId) {
    return refuse('STUDENT_NOT_IN_TERM_GENERATION', 'The student is not in this generation.');
  }
  const enrolled = await db.studentTerm.count({ where: { studentId, termId: source.termId } });
  if (enrolled === 0) return refuse(...noTermEnrollment(student.studentCode, source.term.number));
  return { student };
}

const noTermEnrollment = (code: string, termNumber: number): [string, string] => [
  'NO_TERM_ENROLLMENT',
  `${code} has no Term ${termNumber} enrollment. Run a full term sync.`,
];

/** The student's term enrollment, locked FOR SHARE until the transaction ends. */
async function lockedTerm(tx: Tx, studentId: string, termId: string): Promise<ExistingTerm | null> {
  const rows = await tx.$queryRaw<ExistingTerm[]>`
    SELECT id, program_id AS "programId", class_id AS "classId",
           program_source::text AS "programSource"
      FROM student_terms
     WHERE student_id = ${studentId}::uuid AND term_id = ${termId}::uuid
       FOR SHARE`;
  return rows[0] ?? null;
}

export interface PreparedStudentSync {
  source: StudentSyncSource;
  student: StudentSyncStudent;
  /** The subject tabs the student is in or enrolled in, by course key, with their term filter. */
  courses: { course: ParsedCourse; term: CourseTerm }[];
  /** Tab name → subject title, for the skipped tabs. */
  titles: Map<string, string>;
  skipped: SyncIssue[];
  /** Hashed: the admin confirms them. */
  warnings: SyncIssue[];
  /** Shown, not hashed: tabs the student's program takes that do not list them. */
  notices: SyncIssue[];
}

/**
 * A workbook issue as the student path reports it: identity mismatches name other students, so
 * their message becomes a count-free sentence without names.
 */
function withoutNames(issue: SyncIssue): SyncIssue {
  if (issue.code === 'IDENTITY_MISMATCH_TAB') {
    return {
      ...issue,
      message: `Rows in "${issue.sheetTab ?? ''}" carry other students' names under their IDs; nothing from this tab was read. Fix the tab, then ${FULL_SYNC}.`,
    };
  }
  if (issue.code === 'IDENTITY_MISMATCH') {
    return {
      ...issue,
      message: `Row ${issue.rowNumber ?? '?'} in "${issue.sheetTab ?? ''}" has ID ${issue.studentCode ?? ''} but another student's name in the roster. The row was not imported.`,
    };
  }
  return issue;
}

/** Every refusal that needs the sheet, then what the student sync applies. Writes nothing. */
export async function prepareStudentSync(
  db: Db,
  source: StudentSyncSource,
  student: StudentSyncStudent,
  stored: ExistingTerm,
  workbook: TermWorkbookRead,
): Promise<{ refusal: StudentSyncRefusal } | { prepared: PreparedStudentSync }> {
  const code = student.studentCode;
  if (workbook.fatal) {
    const meta = workbook.issues.find(
      (i) => i.severity === 'ERROR' && i.scope === 'FILE' && isMetaIssueCode(i.code),
    );
    return refuse(
      meta?.code ?? 'TEMPLATE_INVALID',
      meta?.message ?? 'The spreadsheet has file-level errors; nothing was imported.',
    );
  }
  const rosterTab = workbook.rosterTab ?? source.rosterTab;
  if (workbook.rosterDuplicates.some((copies) => copies.some((c) => c.studentCode === code))) {
    return refuse('DUPLICATE_IN_ROSTER', `${code} is listed more than once in ${rosterTab}.`);
  }
  const row = workbook.roster.find((s) => s.studentCode === code);
  if (!row) return refuse('STUDENT_NOT_IN_SHEET', `${code} is not in the ${rosterTab} tab.`);

  // The same per-student skips as the full sync (name, generation, login name).
  const screen = await screenRoster(db, { generationId: source.generationId, rosterTab }, [row]);
  if (screen.skipped.has(code)) {
    const issue = screen.issues.find((i) => i.studentCode === code && i.severity === 'ERROR');
    const failureCode = issue?.code ?? 'STUDENT_NAME_MISMATCH';
    return refuse(
      failureCode,
      failureCode === 'STUDENT_NAME_MISMATCH'
        ? `The name of ${code} in ${rosterTab} is not the stored name. Run a full term sync.`
        : `${code} is skipped by the sync (${failureCode}).`,
    );
  }

  const warnings: SyncIssue[] = [];
  const notices: SyncIssue[] = [];
  const skipped: SyncIssue[] = [];
  const config = await loadTermConfig(db, source.termId);
  const plan = planStudentTerms(config, [row], new Map([[code, stored]]), [], rosterTab);
  const planned = plan.decisions.get(code);
  // The stored (locked) enrollment decides, as it is: a student sync never writes student_terms.
  const decision: TermDecision = {
    studentCode: code,
    current: { programId: stored.programId, classId: stored.classId },
    write: null,
    pendingSwitch: planned?.pendingSwitch ?? false,
    issue: null,
  };
  // Another word order is the same name (decisions.md RP6).
  const nameDiffers = compareNames(row, student) === 'DIFFERENT';
  const genderDiffers = row.gender !== 'UNSPECIFIED' && row.gender !== student.gender;
  const termDiffers = !!planned && (planned.write !== null || planned.issue !== null);
  if (nameDiffers || genderDiffers || termDiffers) {
    const what = [
      nameDiffers ? 'name' : null,
      genderDiffers ? 'gender' : null,
      termDiffers ? 'class or program' : null,
    ].filter(Boolean);
    warnings.push({
      severity: 'WARNING',
      scope: 'ROW',
      code: 'STUDENT_PROFILE_DIFFERS',
      message: `The ${what.join(', ')} of ${code} in ${rosterTab} differs from the stored one. A student sync does not change it: ${FULL_SYNC}.`,
      sheetTab: rosterTab,
      rowNumber: row.rowNumber,
      studentCode: code,
    });
  }

  const enrolled = await db.enrollment.findMany({
    where: { studentId: student.id, offering: { termId: source.termId } },
    select: { offeringId: true, offering: { select: { sheetTab: true } } },
  });
  const enrolledIn = new Set(enrolled.map((e) => e.offeringId));
  const isListed = (course: ParsedCourse) =>
    course.rows.some((r) => r.studentCode === code) || course.duplicateStudents.includes(code);
  // Tabs that concern the student: listed in, or enrolled in (also when the tab was not read).
  const involvedTabs = new Set([
    ...enrolled.flatMap((e) => (e.offering.sheetTab ? [e.offering.sheetTab] : [])),
    ...workbook.courses
      .filter((c) => isListed(c) || enrolledIn.has(c.offeringId))
      .map((c) => c.worksheet),
  ]);
  // The sheet's own problems with this student, and those tabs' tab-level problems.
  for (const issue of workbook.issues) {
    const own = issue.studentCode === code && issue.scope !== 'COURSE';
    const tab = issue.scope === 'COURSE' && involvedTabs.has(issue.sheetTab ?? '');
    if (own || tab) warnings.push(withoutNames(issue));
  }

  const audiences = audienceByCourseKey(source.tabMappings);
  const decisions = new Map([[code, decision]]);
  const courses: PreparedStudentSync['courses'] = [];
  const ordered = workbook.courses.toSorted((a, b) =>
    byCodeUnit(a.courseKey.toUpperCase(), b.courseKey.toUpperCase()),
  );
  for (const course of ordered) {
    const tab = audiences.get(course.courseKey.toUpperCase());
    const audience = tab ? tabAudience(config, tab) : null;
    if (!isListed(course) && !enrolledIn.has(course.offeringId)) {
      const takes =
        audience?.kind === 'SHARED' ||
        (audience?.kind === 'PROGRAM' &&
          audience.programId === stored.programId &&
          !decision.pendingSwitch);
      if (takes) {
        notices.push({
          severity: 'WARNING',
          scope: 'ROW',
          code: 'STUDENT_MISSING_FROM_TAB',
          message: `Student ${code} takes this subject but is not listed in its tab.`,
          sheetTab: course.worksheet,
          courseKey: course.courseKey,
          studentCode: code,
        });
      }
      continue;
    }
    if (!audience) {
      skipped.push({
        severity: 'WARNING',
        scope: 'COURSE',
        code: SUBJECT_NEEDS_FULL_SYNC,
        message: `Nobody confirmed who takes "${course.worksheet}". This tab was skipped: ${FULL_SYNC}.`,
        sheetTab: course.worksheet,
        courseKey: course.courseKey,
      });
      continue;
    }
    courses.push({ course, term: { config, audience, decisions } });
  }
  const titles = new Map(workbook.courses.map((c) => [c.worksheet, c.title]));
  return { prepared: { source, student, courses, titles, skipped, warnings, notices } };
}

export interface StudentSyncResult {
  changes: StudentChange[];
  counts: StudentSyncCounts;
  /** The job report's counts (same shape as a full sync's). */
  syncCounts: SyncCounts;
  skipped: SyncIssue[];
  warnings: SyncIssue[];
  notices: SyncIssue[];
  hash: string;
}

const KIND_ORDER = {
  ENROLLMENT_NEW: 0,
  ENROLLMENT_RELISTED: 1,
  ENROLLMENT_MISSING: 2,
  COMMENT: 3,
  MARK: 4,
} as const;

/**
 * Applies the prepared student sync inside `tx` with the full sync's apply code. The caller
 * commits (job) or rolls back (preview).
 */
export async function applyStudentSync(
  prisma: PrismaClient,
  tx: Tx,
  prepared: PreparedStudentSync,
  ctx: { syncJobId: string; requestedById: string; now: Date },
): Promise<StudentSyncResult> {
  const { source, student } = prepared;
  const collect: StudentChange[] = [];
  const syncCounts = emptyCounts();
  const skipped = [...prepared.skipped];
  const warnings = [...prepared.warnings];
  const studentIdByCode = new Map([[student.studentCode, student.id]]);
  for (const { course, term } of prepared.courses) {
    const result = await applyCourse(
      prisma,
      {
        syncJobId: ctx.syncJobId,
        sourceId: source.id,
        generationId: source.generationId,
        requestedById: ctx.requestedById,
        studentIdByCode,
        now: ctx.now,
        term,
        only: { studentCode: student.studentCode, collect },
      },
      course,
      tx,
    );
    if (result.rejected) {
      skipped.push(...result.issues);
      continue;
    }
    addCounts(syncCounts, result.counts);
    warnings.push(...result.issues);
  }
  // Courses ran in course-key order; changes are listed by subject, then as applied.
  const changes = collect
    .map((c, i) => ({ c, i }))
    .toSorted(
      (a, b) =>
        byCodeUnit(a.c.subject, b.c.subject) ||
        byCodeUnit(a.c.courseKey, b.c.courseKey) ||
        KIND_ORDER[a.c.kind] - KIND_ORDER[b.c.kind] ||
        a.i - b.i,
    )
    .map(({ c }) => c);
  const counts = countStudentChanges(changes);
  counts.unchanged = syncCounts.scores.unchanged;
  const scope = { studentId: student.id, termId: source.termId, sourceId: source.id };
  return {
    changes,
    counts,
    syncCounts,
    skipped,
    warnings,
    notices: prepared.notices,
    hash: changeHash(scope, changes, skipped, warnings),
  };
}

/** Tuples as sorted JSON strings (code-unit order). */
const tuples = (rows: (string | null)[][]) =>
  rows.map((r) => JSON.stringify(r)).toSorted(byCodeUnit);

/** What the admin confirms: whose and which sync, the changes, skipped tabs and warning codes. */
export function changeHash(
  scope: { studentId: string; termId: string; sourceId: string },
  changes: readonly StudentChange[],
  skipped: readonly SyncIssue[],
  warnings: readonly SyncIssue[],
): string {
  const canonical = JSON.stringify({
    studentId: scope.studentId,
    termId: scope.termId,
    sourceId: scope.sourceId,
    changes: changes.map((c) => [
      c.kind,
      c.courseKey,
      c.sheetTab,
      c.criterionKey ?? null,
      c.old,
      c.new,
    ]),
    skipped: tuples(skipped.map((s) => [s.sheetTab ?? null, s.code])),
    warnings: tuples(warnings.map((w) => [w.code, w.sheetTab ?? null])),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

const toWarning = (i: SyncIssue): StudentSyncWarning =>
  i.sheetTab
    ? { code: i.code, message: i.message, sheetTab: i.sheetTab }
    : { code: i.code, message: i.message };

const toSkipped = (i: SyncIssue, titles: Map<string, string>): StudentSyncSkippedTab => ({
  sheetTab: i.sheetTab ?? '',
  subject: titles.get(i.sheetTab ?? '') ?? i.sheetTab ?? '',
  code: i.code,
  message: i.message,
});

/** Ends the transaction without writing anything, with the refusal. */
class StudentRefused extends Error {
  constructor(readonly refusal: StudentSyncRefusal) {
    super(refusal.failureCode);
  }
}

/**
 * The transaction body shared by the preview and the job: lock and read the student's term
 * enrollment, check the sheet, apply. Throws StudentRefused for a refusal.
 */
async function studentSyncTx(
  prisma: PrismaClient,
  tx: Tx,
  source: StudentSyncSource,
  student: StudentSyncStudent,
  workbook: TermWorkbookRead,
  ctx: { syncJobId: string; requestedById: string; now: Date },
): Promise<{ result: StudentSyncResult; titles: Map<string, string> }> {
  const term = await lockedTerm(tx, student.id, source.termId);
  if (!term) {
    const [failureCode, failureMessage] = noTermEnrollment(student.studentCode, source.term.number);
    throw new StudentRefused({ failureCode, failureMessage });
  }
  const ready = await prepareStudentSync(tx, source, student, term, workbook);
  if ('refusal' in ready) throw new StudentRefused(ready.refusal);
  const result = await applyStudentSync(prisma, tx, ready.prepared, ctx);
  return { result, titles: ready.prepared.titles };
}

/** Rolls the preview transaction back, carrying its result out. */
class PreviewRollback extends Error {
  constructor(readonly outcome: { result: StudentSyncResult; titles: Map<string, string> }) {
    super('student sync preview rollback');
  }
}

/**
 * The preview of a student sync: every refusal, then the student sync itself in a transaction
 * that is always rolled back, so nothing persists. Google access errors are thrown
 * (`SheetsAccessError`) for the caller to map.
 */
export async function previewStudentSync(
  prisma: PrismaClient,
  reader: SheetsReader,
  input: { sourceId: string; studentId: string; requestedById: string; now?: Date },
): Promise<{ ok: true; preview: StudentSyncPreview } | { ok: false; refusal: StudentSyncRefusal }> {
  const now = input.now ?? new Date();
  const source = await prisma.googleSheetSource.findUnique({
    where: { id: input.sourceId },
    include: STUDENT_SOURCE_INCLUDE,
  });
  if (!source) {
    return {
      ok: false,
      refusal: { failureCode: 'NO_ACTIVE_SHEET', failureMessage: 'The sheet no longer exists.' },
    };
  }
  const block = await studentSyncBlock(prisma, source, input.studentId, now);
  if ('refusal' in block) return { ok: false, refusal: block.refusal };
  const { student } = block;
  const workbook = await readSourceWorkbook(reader, source);

  let outcome: { result: StudentSyncResult; titles: Map<string, string> };
  try {
    await prisma.$transaction(async (tx) => {
      // Rows written by the apply code name a sync job; this one disappears with the rollback.
      const job = await tx.syncJob.create({
        data: {
          scope: 'SOURCE',
          sourceId: source.id,
          termId: source.termId,
          requestedById: input.requestedById,
          status: 'SUCCEEDED',
          phase: 'DONE',
          finishedAt: now,
        },
        select: { id: true },
      });
      const done = await studentSyncTx(prisma, tx, source, student, workbook, {
        syncJobId: job.id,
        requestedById: input.requestedById,
        now,
      });
      throw new PreviewRollback(done);
    }, STUDENT_TX);
    throw new Error('student sync preview was not rolled back');
  } catch (err) {
    if (err instanceof StudentRefused) return { ok: false, refusal: err.refusal };
    if (!(err instanceof PreviewRollback)) throw err;
    outcome = err.outcome;
  }
  const { result, titles } = outcome;
  return {
    ok: true,
    preview: {
      studentId: student.id,
      studentCode: student.studentCode,
      termId: source.termId,
      termNumber: source.term.number,
      changeHash: result.hash,
      changes: result.changes,
      counts: result.counts,
      skippedTabs: result.skipped.map((s) => toSkipped(s, titles)),
      warnings: [...result.warnings, ...result.notices].map(toWarning),
      canConfirm: result.changes.length > 0,
    },
  };
}

export interface StudentJobOutcome {
  status: 'SUCCEEDED' | 'SUCCEEDED_WITH_ERRORS' | 'FAILED';
  failureCode?: string;
  failureMessage?: string;
  counts?: SyncCounts;
  issues: SyncIssue[];
}

/**
 * The worker's student job, after `studentSyncBlock` passed and the workbook was read: one
 * transaction that applies the student's changes only when they hash to the confirmed preview
 * and are not empty, invalidates the term's sheet previews, bumps the generation's cache version
 * and writes `student.synced`. The source's last sync is not touched (a student sync is not a
 * full sync) and nothing is released.
 */
export async function runStudentSyncJob(
  prisma: PrismaClient,
  job: { id: string; studentChangeHash: string | null; requestedById: string },
  source: StudentSyncSource,
  student: StudentSyncStudent,
  workbook: TermWorkbookRead,
  now: Date,
): Promise<StudentJobOutcome> {
  let result: StudentSyncResult;
  try {
    result = await prisma.$transaction(async (tx) => {
      const { result: applied } = await studentSyncTx(prisma, tx, source, student, workbook, {
        syncJobId: job.id,
        requestedById: job.requestedById,
        now,
      });
      if (applied.hash !== job.studentChangeHash) throw new StudentRefused(STUDENT_SHEET_CHANGED);
      if (applied.changes.length === 0) throw new StudentRefused(NOTHING_TO_SYNC);
      await tx.sheetPreview.updateMany({
        where: { source: { termId: source.termId }, invalidatedAt: null },
        data: { invalidatedAt: now },
      });
      await tx.generation.update({
        where: { id: source.generationId },
        data: { cacheVersion: { increment: 1 } },
      });
      await tx.auditLog.create({
        data: {
          actorType: 'USER',
          actorUserId: job.requestedById,
          action: 'student.synced',
          entityType: 'student',
          entityId: student.id,
          metadata: {
            studentCode: student.studentCode,
            termId: source.termId,
            termNumber: source.term.number,
            sourceId: source.id,
            syncJobId: job.id,
            counts: { ...applied.counts },
            skippedTabs: applied.skipped.length,
          },
        },
      });
      return applied;
    }, STUDENT_TX);
  } catch (err) {
    if (err instanceof StudentRefused) return { status: 'FAILED', ...err.refusal, issues: [] };
    throw err;
  }
  const issues = [...result.skipped, ...result.warnings, ...result.notices];
  return {
    status: issues.some((i) => i.severity === 'ERROR') ? 'SUCCEEDED_WITH_ERRORS' : 'SUCCEEDED',
    counts: result.syncCounts,
    issues,
  };
}
