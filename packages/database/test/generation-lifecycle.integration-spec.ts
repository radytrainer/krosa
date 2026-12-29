import { createHash } from 'node:crypto';
import {
  applyGradeDefaults,
  applyTermDefaults,
  createPrismaClient,
  ownerFunctionErrorCode,
  type PrismaClient,
} from '../src/index.js';
import {
  assertTestAppDatabaseUrl,
  closeOwnerTestClient,
  createOwnerTestClient,
  truncateAllTables,
} from '../src/testing.js';

/**
 * Migration 20261204120000_generation_lifecycle: the owner deletion functions and their trigger
 * bypasses. The code under test runs as the application role, like the api.
 */
let app: PrismaClient;
let owner: PrismaClient;
let adminId: string;

interface Gen {
  id: string;
  termId: string;
  offeringId: string;
  studentId: string;
  studentUserId: string;
  sourceId: string;
  schemeId: string;
  revisionId: string;
}

async function seedGeneration(code: string, n: number): Promise<Gen> {
  const g = await app.generation.create({
    data: {
      code,
      name: `Generation ${code}`,
      startDate: new Date('2026-01-01'),
      terms: { create: [1, 2].map((t) => ({ number: t, name: `Term ${t}` })) },
    },
    include: { terms: { orderBy: { number: 'asc' } } },
  });
  await applyTermDefaults(app, g.id);
  await applyGradeDefaults(app, g.id);
  const term = g.terms[0]!;
  const course = await app.course.upsert({
    where: { code: 'MATH101' },
    update: {},
    create: { code: 'MATH101', name: 'Mathematics I' },
  });
  const offering = await app.courseOffering.create({
    data: {
      termId: term.id,
      generationId: g.id,
      courseId: course.id,
      externalKey: `T1-MATH101-${code}`,
      title: 'Mathematics I',
    },
  });
  const criterion = await app.assessmentCriterion.create({
    data: { offeringId: offering.id, key: 'Q1', name: 'Quiz 1', displayOrder: 1 },
  });
  const scheme = await app.gradingScheme.create({
    data: {
      offeringId: offering.id,
      version: 1,
      status: 'DRAFT',
      origin: 'ADMIN',
      totalWeight: 100,
      items: { create: [{ criterionId: criterion.id, maxMark: 10, weight: 100 }] },
    },
  });
  await app.gradingScheme.update({
    where: { id: scheme.id },
    data: { status: 'PUBLISHED', publishedAt: new Date() },
  });
  const user = await app.user.create({
    data: { username: `${code}-000${n}`, role: 'STUDENT', passwordHash: 'x' },
  });
  const student = await app.student.create({
    data: {
      studentCode: `${code}-000${n}`,
      userId: user.id,
      generationId: g.id,
      fullName: `Example Student ${n}`,
    },
  });
  await app.authSession.create({
    data: { userId: user.id, expiresAt: new Date(Date.now() + 3_600_000) },
  });
  const enrollment = await app.enrollment.create({
    data: { studentId: student.id, offeringId: offering.id, teacherComment: 'Good work' },
  });
  const score = await app.assessmentScore.create({
    data: {
      enrollmentId: enrollment.id,
      offeringId: offering.id,
      criterionId: criterion.id,
      status: 'RECORDED',
      mark: 7,
    },
  });
  const revision = await app.assessmentScoreRevision.create({
    data: { scoreId: score.id, newStatus: 'RECORDED', newMark: 7 },
  });
  const source = await app.googleSheetSource.create({
    data: {
      generationId: g.id,
      termId: term.id,
      spreadsheetId: `1AbCdEfGhIjKlMnOpQrStUvWxYz012345${code}`,
      label: 'Main',
      createdById: adminId,
    },
  });
  const job = await app.syncJob.create({
    data: {
      scope: 'SOURCE',
      sourceId: source.id,
      termId: term.id,
      generationId: g.id,
      status: 'SUCCEEDED',
      requestedById: adminId,
      finishedAt: new Date(),
    },
  });
  await app.syncError.create({
    data: { jobId: job.id, severity: 'WARNING', code: 'X', message: 'example' },
  });
  await app.chatLinkCode.create({
    data: {
      generationId: g.id,
      codeHash: createHash('sha256').update(code).digest('hex'),
      expiresAt: new Date(Date.now() + 60_000),
      createdById: adminId,
    },
  });
  await app.transcriptExport.create({
    data: {
      generationId: g.id,
      format: 'PDF',
      issueDate: new Date('2026-12-01'),
      status: 'SUCCEEDED',
    },
  });
  return {
    id: g.id,
    termId: term.id,
    offeringId: offering.id,
    studentId: student.id,
    studentUserId: user.id,
    sourceId: source.id,
    schemeId: scheme.id,
    revisionId: revision.id,
  };
}

/** A follow-up card with a file, a label, history, an edited comment and one by System. Returns the file's id. */
const addCard = async (studentId: string): Promise<string> => {
  const card = await app.followupCard.create({
    data: {
      studentId,
      reason: 'Invented reason',
      richReason: { type: 'doc', content: [] },
      createdBy: adminId,
      events: { create: { type: 'ADDED', actorId: adminId } },
      comments: {
        create: { authorId: adminId, body: 'new', versions: { create: { body: 'old' } } },
      },
    },
  });
  // By System, after a release.
  const { generationId } = await app.student.findUniqueOrThrow({ where: { id: studentId } });
  const term = await app.term.findFirstOrThrow({ where: { generationId } });
  const run = await app.followupReleaseRun.create({ data: { termId: term.id } });
  await app.followupComment.create({
    data: { cardId: card.id, releaseRunId: run.id, body: '- Invented: 1.00' },
  });
  await app.followupCardEvent.create({ data: { type: 'MOVED_BACK', cardId: card.id } });
  const file = await app.followupAttachment.create({
    data: {
      cardId: card.id,
      kind: 'FILE',
      fileName: 'invented.pdf',
      contentType: 'application/pdf',
      sizeBytes: 1,
      uploadedBy: adminId,
      events: { create: { type: 'FILE_ADDED', actorId: adminId, cardId: card.id } },
    },
  });
  const label = await app.followupLabel.create({
    data: { name: studentId, color: 'red', createdBy: adminId },
  });
  await app.followupCardLabel.create({
    data: { cardId: card.id, labelId: label.id, addedBy: adminId },
  });
  await app.followupCardEvent.create({
    data: { type: 'LABEL_ADDED', actorId: adminId, cardId: card.id, labelId: label.id },
  });
  return file.id;
};

/** Every row of the tables a generation deletion touches, as JSON text, for one generation. */
async function snapshot(generationId: string): Promise<string> {
  const rows = await owner.$queryRaw<{ t: string }[]>`
    SELECT json_build_object(
      'g', (SELECT json_agg(x) FROM generations x WHERE id = ${generationId}::uuid),
      'terms', (SELECT json_agg(x ORDER BY id) FROM terms x WHERE generation_id = ${generationId}::uuid),
      'offerings', (SELECT json_agg(x ORDER BY id) FROM course_offerings x WHERE generation_id = ${generationId}::uuid),
      'students', (SELECT json_agg(x ORDER BY id) FROM students x WHERE generation_id = ${generationId}::uuid),
      'users', (SELECT json_agg(u ORDER BY u.id) FROM users u JOIN students s ON s.user_id = u.id WHERE s.generation_id = ${generationId}::uuid),
      'enrollments', (SELECT json_agg(e ORDER BY e.id) FROM enrollments e JOIN course_offerings o ON o.id = e.offering_id WHERE o.generation_id = ${generationId}::uuid),
      'scores', (SELECT json_agg(s ORDER BY s.id) FROM assessment_scores s JOIN course_offerings o ON o.id = s.offering_id WHERE o.generation_id = ${generationId}::uuid),
      'revisions', (SELECT json_agg(r ORDER BY r.id) FROM assessment_score_revisions r JOIN assessment_scores s ON s.id = r.score_id JOIN course_offerings o ON o.id = s.offering_id WHERE o.generation_id = ${generationId}::uuid),
      'schemes', (SELECT json_agg(x ORDER BY x.id) FROM grading_schemes x JOIN course_offerings o ON o.id = x.offering_id WHERE o.generation_id = ${generationId}::uuid),
      'sources', (SELECT json_agg(x ORDER BY id) FROM google_sheet_sources x WHERE generation_id = ${generationId}::uuid),
      'jobs', (SELECT json_agg(x ORDER BY id) FROM sync_jobs x WHERE generation_id = ${generationId}::uuid),
      'termPrograms', (SELECT json_agg(x ORDER BY x.term_id, x.program_id) FROM term_programs x JOIN terms t ON t.id = x.term_id WHERE t.generation_id = ${generationId}::uuid),
      'cards', (SELECT json_agg(c ORDER BY c.id) FROM followup_cards c JOIN students s ON s.id = c.student_id WHERE s.generation_id = ${generationId}::uuid),
      'releaseRuns', (SELECT json_agg(r ORDER BY r.id) FROM followup_release_runs r JOIN terms t ON t.id = r.term_id WHERE t.generation_id = ${generationId}::uuid),
      'comments', (SELECT json_agg(m ORDER BY m.id) FROM followup_comments m JOIN followup_cards c ON c.id = m.card_id JOIN students s ON s.id = c.student_id WHERE s.generation_id = ${generationId}::uuid),
      'commentVersions', (SELECT json_agg(v ORDER BY v.id) FROM followup_comment_versions v JOIN followup_comments m ON m.id = v.comment_id JOIN followup_cards c ON c.id = m.card_id JOIN students s ON s.id = c.student_id WHERE s.generation_id = ${generationId}::uuid),
      'cardEvents', (SELECT json_agg(e ORDER BY e.id) FROM followup_card_events e JOIN followup_cards c ON c.id = e.card_id JOIN students s ON s.id = c.student_id WHERE s.generation_id = ${generationId}::uuid),
      'files', (SELECT json_agg(a ORDER BY a.id) FROM followup_attachments a JOIN followup_cards c ON c.id = a.card_id JOIN students s ON s.id = c.student_id WHERE s.generation_id = ${generationId}::uuid),
      'cardLabels', (SELECT json_agg(l ORDER BY l.card_id, l.label_id) FROM followup_card_labels l JOIN followup_cards c ON c.id = l.card_id JOIN students s ON s.id = c.student_id WHERE s.generation_id = ${generationId}::uuid),
      'bands', (SELECT json_agg(b ORDER BY b.id) FROM grade_bands b JOIN grade_scales s ON s.id = b.scale_id WHERE s.generation_id = ${generationId}::uuid)
    )::text AS t`;
  return rows[0]!.t;
}

const deleteGeneration = (db: PrismaClient, id: string) =>
  db.$queryRaw<{ r: { counts: Record<string, number>; sessionIds: string[] } }[]>`
    SELECT ssrs_delete_generation(${id}::uuid, ${adminId}::uuid, '127.0.0.1', 'test', 'req-1') AS r`;
const deleteStudent = (db: PrismaClient, id: string) =>
  db.$queryRaw<{ r: { counts: Record<string, number>; sessionIds: string[] } }[]>`
    SELECT ssrs_delete_student(${id}::uuid, ${adminId}::uuid, '127.0.0.1', 'test', 'req-2') AS r`;

async function codeOf(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
  } catch (err) {
    return ownerFunctionErrorCode(err) ?? 'OTHER';
  }
  return null;
}

beforeAll(() => {
  app = createPrismaClient({ connectionString: assertTestAppDatabaseUrl(), poolMax: 2, log: [] });
  owner = createOwnerTestClient();
});

afterAll(async () => {
  await app.$disconnect();
  await owner.$disconnect();
  await closeOwnerTestClient();
});

let a: Gen;
let b: Gen;

beforeEach(async () => {
  await truncateAllTables(app);
  adminId = (
    await app.user.create({ data: { username: 'admin', role: 'ADMIN', passwordHash: 'x' } })
  ).id;
  a = await seedGeneration('GENA', 1);
  b = await seedGeneration('GENB', 2);
  await app.auditLog.create({
    data: { actorType: 'SYSTEM', action: 'test.before', entityType: 'generation', entityId: a.id },
  });
});

describe('append-only protection still holds for the application role', () => {
  it('cannot delete a score revision, a published scheme or an audit row directly', async () => {
    await expect(
      app.assessmentScoreRevision.delete({ where: { id: a.revisionId } }),
    ).rejects.toThrow();
    await expect(app.gradingScheme.delete({ where: { id: a.schemeId } })).rejects.toThrow();
    await expect(app.$executeRaw`DELETE FROM audit_logs`).rejects.toThrow();
  });

  it('cannot use the bypasses by setting the flags itself', async () => {
    await app.generation.update({ where: { id: a.id }, data: { status: 'ARCHIVED' } });
    const attempt = (sql: 'revision' | 'scheme') =>
      app.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('ssrs.deleting_generation_id', ${a.id}, true)`;
        await tx.$executeRaw`SELECT set_config('ssrs.deleting_student_id', ${a.studentId}, true)`;
        if (sql === 'revision')
          await tx.$executeRaw`DELETE FROM assessment_score_revisions WHERE id = ${a.revisionId}::uuid`;
        else await tx.$executeRaw`DELETE FROM grading_schemes WHERE id = ${a.schemeId}::uuid`;
      });
    await expect(attempt('revision')).rejects.toThrow();
    await expect(attempt('scheme')).rejects.toThrow();
    expect(await app.assessmentScoreRevision.count({ where: { id: a.revisionId } })).toBe(1);
  });
});

/** The rule of ssrs_student_deletion_block for student A. */
const block = async () =>
  (
    await app.$queryRaw<
      { r: string | null }[]
    >`SELECT ssrs_student_deletion_block(${a.studentId}::uuid) AS r`
  )[0]!.r;
/** Removes a sheet (DISABLED), once synced or never synced. */
const removeSheet = (id: string, synced: boolean) =>
  app.googleSheetSource.update({
    where: { id },
    data: { status: 'DISABLED', lastSyncedAt: synced ? new Date() : null },
  });

/** A term enrollment (any class of the term), written as the owner like the sync does. */
async function studentTerm(
  studentId: string,
  generationId: string,
  termId: string,
  lastSeenSyncJobId: string | null = null,
) {
  const cls = await owner.termClass.findFirstOrThrow({ where: { termId } });
  await owner.studentTerm.create({
    data: {
      studentId,
      generationId,
      termId,
      programId: cls.programId,
      classId: cls.id,
      lastSeenSyncJobId,
    },
  });
}

describe('ssrs_delete_generation', () => {
  it('refuses a generation that is not archived', async () => {
    expect(await codeOf(deleteGeneration(app, a.id))).toBe('GENERATION_NOT_ARCHIVED');
  });

  it('refuses a missing generation', async () => {
    expect(await codeOf(deleteGeneration(app, '00000000-0000-7000-8000-000000000000'))).toBe(
      'NOT_FOUND',
    );
  });

  it('refuses while a sync job is unfinished or an export is queued', async () => {
    await app.generation.update({ where: { id: a.id }, data: { status: 'ARCHIVED' } });
    const job = await app.syncJob.create({
      data: { scope: 'SOURCE', sourceId: a.sourceId, termId: a.termId, requestedById: adminId },
    });
    expect(await codeOf(deleteGeneration(app, a.id))).toBe('GENERATION_BUSY');
    await app.syncJob.update({
      where: { id: job.id },
      data: { status: 'FAILED', finishedAt: new Date() },
    });
    await app.transcriptExport.create({
      data: { generationId: a.id, format: 'PDF', issueDate: new Date('2026-12-01') },
    });
    expect(await codeOf(deleteGeneration(app, a.id))).toBe('GENERATION_BUSY');
  });

  it('refuses data shared with another generation (term enrollments, student issues)', async () => {
    await app.generation.update({ where: { id: a.id }, data: { status: 'ARCHIVED' } });
    // One of A's students enrolled in a term of B.
    await studentTerm(a.studentId, a.id, b.termId);
    expect(await codeOf(deleteGeneration(app, a.id))).toBe('CROSS_GENERATION_DATA');
    await owner.studentTerm.deleteMany({});
    // A student issue of B's student in a term of A.
    await app.studentTermIssue.create({
      data: {
        termId: a.termId,
        studentId: b.studentId,
        studentCode: 'GENB-0002',
        kind: 'UNKNOWN_CLASS',
      },
    });
    expect(await codeOf(deleteGeneration(app, a.id))).toBe('CROSS_GENERATION_DATA');
    await app.studentTermIssue.deleteMany({});
    // A student issue of A's student in a term of B.
    await app.studentTermIssue.create({
      data: {
        termId: b.termId,
        studentId: a.studentId,
        studentCode: 'GENA-0001',
        kind: 'UNKNOWN_CLASS',
      },
    });
    expect(await codeOf(deleteGeneration(app, a.id))).toBe('CROSS_GENERATION_DATA');
    await app.studentTermIssue.deleteMany({});
    // B's student enrolled in a term of A (student_terms keeps the student's own generation).
    await studentTerm(b.studentId, b.id, a.termId);
    expect(await codeOf(deleteGeneration(app, a.id))).toBe('CROSS_GENERATION_DATA');
    expect(await app.generation.count({ where: { id: a.id } })).toBe(1);
  });

  it('deletes everything of an archived generation and nothing of another', async () => {
    const fileId = await addCard(a.studentId);
    await addCard(b.studentId);
    const before = await snapshot(b.id);
    await app.generation.update({ where: { id: a.id }, data: { status: 'ARCHIVED' } });

    const [{ r }] = (await deleteGeneration(app, a.id)) as [
      { r: { counts: Record<string, number>; sessionIds: string[] } },
    ];
    expect(r.counts).toMatchObject({
      terms: 2,
      offerings: 1,
      criteria: 1,
      schemes: 1,
      schemeItems: 1,
      students: 1,
      users: 1,
      sessions: 1,
      enrollments: 1,
      scores: 1,
      scoreRevisions: 1,
      sources: 1,
      syncJobs: 1,
      syncErrors: 1,
      gradeScales: 1,
      chatLinkCodes: 1,
      transcriptExports: 1,
      followupCards: 1,
      followupComments: 2,
      followupFiles: 1,
    });
    // Its bytes are removed later by the worker.
    expect((await app.followupFileDeletion.findMany()).map((d) => d.attachmentId)).toEqual([
      fileId,
    ]);
    expect(r.counts['termPrograms']).toBeGreaterThan(0);
    expect(r.sessionIds).toHaveLength(1);

    expect(JSON.parse(await snapshot(a.id))).toEqual(
      Object.fromEntries(Object.keys(JSON.parse(before)).map((k) => [k, null])),
    );
    expect(await app.user.count({ where: { id: a.studentUserId } })).toBe(0);
    expect(await app.authSession.count({ where: { userId: a.studentUserId } })).toBe(0);
    expect(await snapshot(b.id)).toBe(before);

    const audit = await app.auditLog.findMany({
      where: { entityId: a.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((x) => x.action)).toEqual(['test.before', 'generation.deleted']);
    expect(audit[1]).toMatchObject({ actorUserId: adminId, actorType: 'USER', requestId: 'req-1' });
    expect(audit[1]!.metadata).toMatchObject({ code: 'GENA', counts: r.counts });

    // The flag is cleared, so the protection is back within the same session.
    await expect(
      app.assessmentScoreRevision.delete({ where: { id: b.revisionId } }),
    ).rejects.toThrow();
  });
});

describe('ssrs_delete_student', () => {
  it('deletes an unused account (credentials issued, never used) and only it', async () => {
    await app.user.update({
      where: { id: a.studentUserId },
      data: { status: 'ACTIVE', mustChangePassword: true },
    });
    const before = await snapshot(b.id);
    const [{ r }] = (await deleteStudent(app, a.studentId)) as [
      { r: { counts: Record<string, number>; sessionIds: string[] } },
    ];
    expect(r.counts).toEqual({
      enrollments: 1,
      scores: 1,
      scoreRevisions: 1,
      studentTerms: 0,
      studentIssues: 0,
      sessions: 1,
    });
    expect(await app.student.count({ where: { id: a.studentId } })).toBe(0);
    expect(await app.user.count({ where: { id: a.studentUserId } })).toBe(0);
    expect(await app.gradingScheme.count({ where: { id: a.schemeId } })).toBe(1);
    expect(await snapshot(b.id)).toBe(before);
    const audit = await app.auditLog.findFirstOrThrow({ where: { action: 'student.deleted' } });
    expect(audit.metadata).toMatchObject({ studentCode: 'GENA-0001', generationId: a.id });
    expect(JSON.stringify(audit.metadata)).not.toContain('Example Student');
  });

  it('refuses a student whose card System added', async () => {
    await app.followupCard.create({
      data: { studentId: a.studentId, reason: 'Failed 1 subject in Term 1' },
    });
    expect(await block()).toBe('HAS_FOLLOWUP_CARD');
    expect(await codeOf(deleteStudent(app, a.studentId))).toBe('HAS_FOLLOWUP_CARD');
  });

  it('System only adds and moves back, comments once per run, and never edits', async () => {
    const card = await app.followupCard.create({
      data: { studentId: a.studentId, reason: 'Failed 1 subject in Term 1' },
    });
    const term = await app.term.findFirstOrThrow({ where: { generationId: a.id } });
    const run = await app.followupReleaseRun.create({ data: { termId: term.id } });
    const base = { cardId: card.id, body: 'x' };
    const comment = await app.followupComment.create({ data: { ...base, releaseRunId: run.id } });
    const refused = [
      () => app.followupCardEvent.create({ data: { cardId: card.id, type: 'MOVED_OUT' } }),
      () => app.followupComment.create({ data: base }),
      () => app.followupComment.create({ data: { ...base, releaseRunId: run.id } }),
      () =>
        app.followupComment.create({
          data: { ...base, releaseRunId: run.id, authorId: adminId },
        }),
      () =>
        app.followupComment.update({ where: { id: comment.id }, data: { editedAt: new Date() } }),
      () => app.followupReleaseRun.update({ where: { id: run.id }, data: { status: 'DONE' } }),
    ];
    for (const write of refused) await expect(write()).rejects.toThrow();
  });

  it('refuses a student with a follow-up card', async () => {
    expect(await block()).toBeNull();
    await addCard(a.studentId);
    expect(await block()).toBe('HAS_FOLLOWUP_CARD');
    expect(await codeOf(deleteStudent(app, a.studentId))).toBe('HAS_FOLLOWUP_CARD');
    expect(await app.student.count({ where: { id: a.studentId } })).toBe(1);
  });

  it('falls back to the last sync of a sheet with no recorded roster (student_terms)', async () => {
    const job = await app.syncJob.findFirstOrThrow({ where: { sourceId: a.sourceId } });
    await app.googleSheetSource.update({
      where: { id: a.sourceId },
      data: { lastRosterRecorded: false, lastSyncJobId: job.id },
    });
    await studentTerm(a.studentId, a.id, a.termId, job.id);
    expect(await codeOf(deleteStudent(app, a.studentId))).toBe('LISTED_IN_ROSTER');
    // Seen by an older sync only: no longer listed.
    await owner.studentTerm.updateMany({ data: { lastSeenSyncJobId: null } });
    const rows = await deleteStudent(app, a.studentId);
    expect(rows[0]?.r.counts['studentTerms']).toBe(1);
  });

  it('refuses data in a term whose synced sheet was removed (TERM_SHEET_REMOVED with the term)', async () => {
    // Term 1's only sheet, once synced, removed: the student's marks and comment are protected.
    await removeSheet(a.sourceId, true);
    expect(await block()).toBe('TERM_SHEET_REMOVED:1');
    expect(await codeOf(deleteStudent(app, a.studentId))).toBe('TERM_SHEET_REMOVED');

    // A PENDING sheet alone does not count as a sheet.
    await app.googleSheetSource.create({
      data: {
        generationId: a.id,
        termId: a.termId,
        spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWxYz012345PEND',
        label: 'Pending',
        status: 'PENDING',
        createdById: adminId,
      },
    });
    expect(await block()).toBe('TERM_SHEET_REMOVED:1');

    // Only a comment (the mark erased): still refused.
    await app.assessmentScore.updateMany({ data: { status: 'CLEARED' } });
    expect(await block()).toBe('TERM_SHEET_REMOVED:1');

    // Only CLEARED marks and no comment: still refused (their history holds real past marks).
    await app.enrollment.updateMany({ data: { teacherComment: null } });
    expect(await block()).toBe('TERM_SHEET_REMOVED:1');

    // A term enrollment in term 2 (no sheet at all): the lower term (1) is reported.
    const term2 = await app.term.findFirstOrThrow({ where: { generationId: a.id, number: 2 } });
    await studentTerm(a.studentId, a.id, term2.id);
    expect(await block()).toBe('TERM_SHEET_REMOVED:1');
    expect(await app.student.count({ where: { id: a.studentId } })).toBe(1);
  });

  it('refuses data in a term with no connected sheet (TERM_NO_SHEET with the term)', async () => {
    // A sheet that never synced, now DISABLED, and a PENDING one: no connected sheet.
    await removeSheet(a.sourceId, false);
    expect(await block()).toBe('TERM_NO_SHEET:1');
    expect(await codeOf(deleteStudent(app, a.studentId))).toBe('TERM_NO_SHEET');

    // Only a term enrollment, in term 2 (never connected), with a synced sheet removed there:
    // term 1 (no sheet) is lower, so it wins.
    const term2 = await app.term.findFirstOrThrow({ where: { generationId: a.id, number: 2 } });
    await studentTerm(a.studentId, a.id, term2.id);
    const s2 = await app.googleSheetSource.create({
      data: {
        generationId: a.id,
        termId: term2.id,
        spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWxYz012345TRM2',
        label: 'Term 2',
        createdById: adminId,
      },
    });
    await removeSheet(s2.id, true);
    expect(await block()).toBe('TERM_NO_SHEET:1');

    // Term 1 fed again: term 2 remains, its synced sheet removed.
    await app.googleSheetSource.update({ where: { id: a.sourceId }, data: { status: 'ACTIVE' } });
    expect(await block()).toBe('TERM_SHEET_REMOVED:2');
    // In one term, a removed synced sheet wins over a never-synced one.
    await app.googleSheetSource.create({
      data: {
        generationId: a.id,
        termId: term2.id,
        spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWxYz012345TRMX',
        label: 'Never synced',
        status: 'PENDING',
        createdById: adminId,
      },
    });
    expect(await block()).toBe('TERM_SHEET_REMOVED:2');
  });

  it('counts data in a term of another generation', async () => {
    // Student A's own term keeps its ACTIVE sheet; A also has a comment in generation B's term.
    await app.enrollment.create({
      data: { studentId: a.studentId, offeringId: b.offeringId, teacherComment: 'Example' },
    });
    expect(await block()).toBeNull();
    await removeSheet(b.sourceId, true);
    expect(await block()).toBe('TERM_SHEET_REMOVED:1');
  });

  it('a replaced sheet (a new ACTIVE sheet in the term) no longer blocks', async () => {
    // The old sheet is DISABLED by the replacement; the new one is ACTIVE and its roster
    // (recorded by the sync) no longer lists the student.
    await removeSheet(a.sourceId, true);
    await app.googleSheetSource.create({
      data: {
        generationId: a.id,
        termId: a.termId,
        spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWxYz012345REPL',
        label: 'Replacement',
        status: 'ACTIVE',
        createdById: adminId,
        lastRosterRecorded: true,
        lastRosterCodes: ['GENA-0009'],
      },
    });
    const rows = await deleteStudent(app, a.studentId);
    expect(rows[0]?.r.counts['scores']).toBe(1);
    expect(await app.student.count({ where: { id: a.studentId } })).toBe(0);
  });

  it('refuses a used account, a listed one, a running sync and an archived generation', async () => {
    const reason = () => codeOf(deleteStudent(app, a.studentId));

    await app.googleSheetSource.update({
      where: { id: a.sourceId },
      data: { lastRosterRecorded: true, lastRosterCodes: ['GENA-0001'] },
    });
    expect(await reason()).toBe('LISTED_IN_ROSTER');
    await app.googleSheetSource.update({
      where: { id: a.sourceId },
      data: { lastRosterCodes: [] },
    });
    expect(await block()).toBeNull();

    // Fallback for a sheet not synced since the migration: an unresolved issue in its term.
    await app.googleSheetSource.update({
      where: { id: a.sourceId },
      data: { lastRosterRecorded: false },
    });
    await app.studentTermIssue.create({
      data: { termId: a.termId, studentCode: 'GENA-0001', kind: 'UNKNOWN_CLASS' },
    });
    expect(await reason()).toBe('LISTED_IN_ROSTER');
    await app.studentTermIssue.updateMany({
      data: { resolvedAt: new Date(), resolution: 'FIXED_IN_SHEET' },
    });
    expect(await block()).toBeNull();

    const job = await app.syncJob.create({
      data: { scope: 'GENERATION', generationId: a.id, requestedById: adminId },
    });
    expect(await reason()).toBe('SYNC_RUNNING');
    await app.syncJob.update({
      where: { id: job.id },
      data: { finishedAt: new Date(), status: 'FAILED' },
    });

    await app.user.update({
      where: { id: a.studentUserId },
      data: { passwordChangedAt: new Date() },
    });
    expect(await reason()).toBe('PASSWORD_CHANGED');
    await app.user.update({ where: { id: a.studentUserId }, data: { lastLoginAt: new Date() } });
    expect(await reason()).toBe('SIGNED_IN');
    await app.student.update({ where: { id: a.studentId }, data: { nameEditedAt: new Date() } });
    expect(await reason()).toBe('NAME_EDITED');

    await app.generation.update({ where: { id: a.id }, data: { status: 'ARCHIVED' } });
    expect(await reason()).toBe('GENERATION_ARCHIVED');
    expect(await app.student.count({ where: { id: a.studentId } })).toBe(1);
  });
});
