import { createPrismaClient, type PrismaClient } from '../src/index.js';
import {
  assertTestAppDatabaseUrl,
  closeOwnerTestClient,
  createOwnerTestClient,
  truncateAllTables,
} from '../src/testing.js';

/**
 * Migration 20261210120000_followup_integration: the profile timestamp trigger, the
 * student_deletions rows written by the owner deletion functions, and the application role's
 * read-only access to them; the AFTER DELETE trigger writes the rows for every deletion path.
 * Code under test runs as the application role, like the api.
 * Invented names only.
 */
let app: PrismaClient;
let owner: PrismaClient;
let adminId: string;

interface Seeded {
  generationId: string;
  termIds: string[];
  studentId: string;
  userId: string;
}

async function seed(code: string, students = 1): Promise<Seeded & { studentIds: string[] }> {
  const g = await app.generation.create({
    data: {
      code,
      name: `Generation ${code}`,
      startDate: new Date('2026-01-01'),
      terms: { create: [1, 2].map((t) => ({ number: t, name: `Term ${t}` })) },
    },
    include: { terms: { orderBy: { number: 'asc' } } },
  });
  const studentIds: string[] = [];
  let first: { id: string; userId: string } | undefined;
  for (let n = 1; n <= students; n++) {
    const studentCode = `${code}-00${n}`;
    const user = await app.user.create({
      data: { username: studentCode, role: 'STUDENT', passwordHash: 'x', status: 'PENDING' },
    });
    const s = await app.student.create({
      data: { studentCode, userId: user.id, generationId: g.id, fullName: `Test Person ${n}` },
    });
    studentIds.push(s.id);
    first ??= { id: s.id, userId: user.id };
  }
  return {
    generationId: g.id,
    termIds: g.terms.map((t) => t.id),
    studentId: first!.id,
    userId: first!.userId,
    studentIds,
  };
}

const profileAt = async (id: string): Promise<number> =>
  (await owner.student.findUniqueOrThrow({ where: { id } })).profileUpdatedAt.getTime();

/** Lets the clock move a few milliseconds (the column keeps ms), so a bump is visible. */
async function tick(): Promise<void> {
  await new Promise((r) => setTimeout(r, 5));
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

beforeEach(async () => {
  await truncateAllTables(app);
  adminId = (
    await app.user.create({ data: { username: 'admin', role: 'ADMIN', passwordHash: 'x' } })
  ).id;
});

describe('ssrs_student_profile_touch', () => {
  it('moves profile_updated_at on each listed field', async () => {
    const s = await seed('GENP');
    const other = await seed('GENQ');
    const program = await app.program.create({ data: { code: 'TPRG', name: 'Test Program' } });
    const changes: Record<string, object> = {
      fullName: { fullName: 'Test Person Renamed' },
      firstName: { firstName: 'Test' },
      lastName: { lastName: 'Person' },
      gender: { gender: 'FEMALE' },
      studyStatus: {
        studyStatus: 'WITHDRAWN',
        studyStatusDate: new Date('2026-12-01'),
        studyStatusReason: 'test',
      },
      className: { className: 'T1' },
      programId: { programId: program.id },
      latestTermNumber: { latestTermNumber: 2 },
      generationId: { generationId: other.generationId },
    };
    for (const [field, data] of Object.entries(changes)) {
      const before = await profileAt(s.studentId);
      await tick();
      await app.student.update({ where: { id: s.studentId }, data });
      expect([field, (await profileAt(s.studentId)) > before]).toEqual([field, true]);
    }
  });

  it('does not move on last_seen_sync_job_id / source_id only, nor on a no-op write', async () => {
    const s = await seed('GENP');
    const source = await app.googleSheetSource.create({
      data: {
        generationId: s.generationId,
        termId: s.termIds[0]!,
        spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWxYz012345GENP',
        label: 'Main',
        createdById: adminId,
      },
    });
    const job = await app.syncJob.create({
      data: {
        scope: 'SOURCE',
        sourceId: source.id,
        termId: s.termIds[0]!,
        generationId: s.generationId,
        status: 'SUCCEEDED',
        requestedById: adminId,
        finishedAt: new Date(),
      },
    });
    const before = await profileAt(s.studentId);
    const updatedBefore = (await owner.student.findUniqueOrThrow({ where: { id: s.studentId } }))
      .updatedAt;
    await tick();
    await app.student.update({
      where: { id: s.studentId },
      data: { lastSeenSyncJobId: job.id, sourceId: source.id },
    });
    // The same value written again (as a re-sync of unchanged data does).
    await app.student.update({
      where: { id: s.studentId },
      data: { fullName: 'Test Person 1', className: null },
    });
    const after = await owner.student.findUniqueOrThrow({ where: { id: s.studentId } });
    expect(after.profileUpdatedAt.getTime()).toBe(before);
    // updated_at does move: that is why the integration cannot use it.
    expect(after.updatedAt.getTime()).toBeGreaterThan(updatedBefore.getTime());
  });
});

const deleteGeneration = (id: string) =>
  app.$queryRaw`SELECT ssrs_delete_generation(${id}::uuid, ${adminId}::uuid, '127.0.0.1', 'test', 'req-1')`;
const deleteStudent = (id: string) =>
  app.$queryRaw`SELECT ssrs_delete_student(${id}::uuid, ${adminId}::uuid, '127.0.0.1', 'test', 'req-2')`;

describe('student_deletions', () => {
  it('ssrs_delete_student writes one row with the student and generation codes', async () => {
    const s = await seed('GENS');
    const keep = await seed('GENT');
    const t0 = Date.now();
    await deleteStudent(s.studentId);
    const rows = await app.studentDeletion.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      studentCode: 'GENS-001',
      generationId: s.generationId,
      generationCode: 'GENS',
    });
    expect(rows[0]!.deletedAt.getTime()).toBeGreaterThan(t0 - 60_000);
    expect(await app.student.count({ where: { id: s.studentId } })).toBe(0);
    expect(await app.student.count({ where: { id: keep.studentId } })).toBe(1);
  });

  it('ssrs_delete_generation writes one row per student and removes its Follow-up history', async () => {
    const g = await seed('GENU', 3);
    const keep = await seed('GENV');
    const mkRelease = async (generationId: string, termId: string, studentCode: string) => {
      const release = await app.followupRelease.create({
        data: { termId, generationId, trigger: 'TERM', queuedCount: 1 },
      });
      await app.followupPost.create({
        data: {
          releaseId: release.id,
          studentCode,
          idempotencyKey: `${release.id}.${studentCode}`,
          failedSubjects: [],
        },
      });
    };
    await mkRelease(g.generationId, g.termIds[0]!, 'GENU-001');
    await mkRelease(keep.generationId, keep.termIds[0]!, 'GENV-001');
    await app.generation.update({ where: { id: g.generationId }, data: { status: 'ARCHIVED' } });

    await deleteGeneration(g.generationId);

    const rows = await app.studentDeletion.findMany({ orderBy: { studentCode: 'asc' } });
    expect(rows.map((r) => [r.studentCode, r.generationId, r.generationCode])).toEqual([
      ['GENU-001', g.generationId, 'GENU'],
      ['GENU-002', g.generationId, 'GENU'],
      ['GENU-003', g.generationId, 'GENU'],
    ]);
    expect(await app.generation.count({ where: { id: g.generationId } })).toBe(0);
    expect(await app.followupRelease.count({ where: { generationId: g.generationId } })).toBe(0);
    expect(await app.followupPost.count({ where: { studentCode: 'GENU-001' } })).toBe(0);
    // Another generation's history stays.
    expect(await app.followupRelease.count({ where: { generationId: keep.generationId } })).toBe(1);
    expect(await app.followupPost.count({ where: { studentCode: 'GENV-001' } })).toBe(1);
    // Audit entries untouched by the change.
    expect(await app.auditLog.count({ where: { action: 'generation.deleted' } })).toBe(1);
  });

  it('a delete by the application role (as a sheet replacement does) is recorded by the trigger', async () => {
    const s = await seed('GENR', 2);
    const second = s.studentIds[1]!;
    await app.student.delete({ where: { id: second } });
    const rows = await app.studentDeletion.findMany();
    expect(rows.map((r) => [r.studentCode, r.generationId, r.generationCode])).toEqual([
      ['GENR-002', s.generationId, 'GENR'],
    ]);
  });

  it('the application role can read rows but not insert, update or delete them', async () => {
    const s = await seed('GENW');
    await deleteStudent(s.studentId);
    expect(await app.studentDeletion.count()).toBe(1);
    await expect(
      app.$executeRaw`INSERT INTO student_deletions (id, student_code, generation_id, generation_code)
                      VALUES (gen_random_uuid(), 'X-1', gen_random_uuid(), 'GENX')`,
    ).rejects.toThrow(/permission denied/);
    await expect(
      app.$executeRaw`UPDATE student_deletions SET student_code = 'X-2'`,
    ).rejects.toThrow(/permission denied/);
    await expect(app.$executeRaw`DELETE FROM student_deletions`).rejects.toThrow(
      /permission denied/,
    );
    const privileges = await owner.$queryRaw<{ p: string; ok: boolean }[]>`
      SELECT p, has_table_privilege(current_database() || '_app', 'student_deletions', p) AS ok
        FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p`;
    expect(Object.fromEntries(privileges.map((r) => [r.p, r.ok]))).toEqual({
      SELECT: true,
      INSERT: false,
      UPDATE: false,
      DELETE: false,
      TRUNCATE: false,
    });
    // The trigger function is not callable by anyone but its owner.
    const [fn] = await owner.$queryRaw<{ ok: boolean; definer: boolean }[]>`
      SELECT has_function_privilege(current_database() || '_app',
                                    'ssrs_student_deletion_record()', 'EXECUTE') AS ok,
             prosecdef AS definer
        FROM pg_proc WHERE proname = 'ssrs_student_deletion_record'`;
    expect(fn).toEqual({ ok: false, definer: true });
    expect(await app.studentDeletion.count()).toBe(1);
  });

  it('the application role keeps full access to the other new tables', async () => {
    // One privilege per call: with a list, has_table_privilege is true when ANY is held.
    const privileges = await owner.$queryRaw<{ t: string; p: string; ok: boolean }[]>`
      SELECT t, p, has_table_privilege(current_database() || '_app', t, p) AS ok
        FROM unnest(ARRAY['integration_tokens', 'followup_releases', 'followup_posts']) AS t,
             unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p`;
    expect(privileges).toHaveLength(12);
    expect(privileges.filter((r) => !r.ok)).toEqual([]);
  });
});
