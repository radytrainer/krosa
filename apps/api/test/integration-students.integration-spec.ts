/* oxlint-disable unicorn/consistent-function-scoping -- the suites' helpers use their test app */
import { applyGradeDefaults, type PrismaClient } from '@ssrs/database';
import { createOwnerTestClient } from '@ssrs/database/testing';
import request from 'supertest';
import { testPassword } from './support/credentials.js';
import {
  clearRateLimits,
  createTestApp,
  resetState,
  seedUser,
  type TestContext,
} from './support/test-app.js';

/**
 * Follow-up integration read routes (contract A3–A7, decisions.md FU5–FU13). Invented students
 * only (Latin and Khmer names are made up).
 */
const V1 = '/api/v1/integration';
const BOT = { username: 'followup', password: testPassword('followup-bot') };

const A3_KEYS = [
  'class',
  'currentTerm',
  'firstName',
  'fullName',
  'gender',
  'generationCode',
  'lastName',
  'program',
  'studentId',
].toSorted();
const SYNC_KEYS = [...A3_KEYS, 'studyStatus', 'updatedAt'].toSorted();
/** A generation row that no longer exists (student_deletions has no foreign key). */
const GONE_GENERATION_ID = '0193f6c2-0000-7000-8000-00000000dead';
const syncUrl = (query = '') => `${V1}/generations/GEN2027/students/sync${query}`;
const FORBIDDEN_FIELD =
  /"(teacherComment|comment|comments|marks|scores?|finalScore|grade|criteria)"/;

interface Seeded {
  generationId: string;
  otherGenerationId: string;
  programId: string;
  ids: Record<string, string>;
}

describe('Follow-up integration: students', () => {
  let ctx: TestContext;
  /** Owner connection: deletion history older than the test run is seeded directly (the app role
   * cannot write student_deletions; the students trigger does). */
  let owner: PrismaClient;
  let token: string;
  let seeded: Seeded;

  beforeAll(async () => {
    ctx = await createTestApp();
    owner = createOwnerTestClient();
  });
  afterAll(async () => {
    await owner.$disconnect();
    await ctx.close();
  });

  const http = () => request(ctx.app.getHttpServer());
  const get = (path: string) => http().get(path).set('Authorization', `Bearer ${token}`);

  async function student(
    generationId: string,
    code: string,
    data: {
      fullName: string;
      firstName?: string | null;
      lastName?: string | null;
      gender?: 'FEMALE' | 'MALE' | 'OTHER' | 'UNSPECIFIED';
      className?: string | null;
      programId?: string | null;
      latestTermNumber?: number | null;
      status?: 'ACTIVE' | 'WITHDRAWN' | 'DROPPED_OUT';
    },
  ): Promise<{ id: string; userId: string }> {
    const user = await ctx.prisma.user.create({
      data: { username: code, role: 'STUDENT', status: 'PENDING', passwordHash: 'x' },
    });
    const status = data.status ?? 'ACTIVE';
    return ctx.prisma.student.create({
      data: {
        studentCode: code,
        userId: user.id,
        generationId,
        fullName: data.fullName,
        firstName: data.firstName ?? null,
        lastName: data.lastName ?? null,
        gender: data.gender ?? 'UNSPECIFIED',
        className: data.className ?? null,
        programId: data.programId ?? null,
        latestTermNumber: data.latestTermNumber ?? null,
        studyStatus: status,
        ...(status === 'ACTIVE'
          ? {}
          : { studyStatusDate: new Date('2027-02-01'), studyStatusReason: 'Invented reason' }),
      },
      select: { id: true, userId: true },
    });
  }

  async function seed(): Promise<Seeded> {
    await resetState(ctx);
    await seedUser(ctx, { ...BOT, role: 'BOT' });
    const generation = await ctx.prisma.generation.create({
      data: { code: 'GEN2027', name: 'Generation 2027', startDate: new Date('2027-01-01') },
    });
    await applyGradeDefaults(ctx.prisma, generation.id);
    const other = await ctx.prisma.generation.create({
      data: { code: 'GEN2028', name: 'Generation 2028', startDate: new Date('2028-01-01') },
    });
    const program = await ctx.prisma.program.create({
      data: { code: 'WEB', name: 'Web Development' },
    });
    const g = generation.id;
    const ids: Record<string, string> = {};
    const add = async (code: string, data: Parameters<typeof student>[2], gen = g) => {
      ids[code] = (await student(gen, code, data)).id;
    };
    await add('PNC2027-001', {
      fullName: 'Dara Sok',
      firstName: 'Dara',
      lastName: 'Sok',
      gender: 'FEMALE',
      className: 'WEB 2027 A',
      programId: program.id,
      latestTermNumber: 2,
    });
    await add('PNC2027-002', { fullName: 'សុខ ដារា', gender: 'MALE' });
    await add('PNC2027-003', { fullName: 'Dara Withdrawn', status: 'WITHDRAWN' });
    await add('PNC2027-004', { fullName: 'Vanna Left', status: 'DROPPED_OUT' });
    await add('X10', { fullName: 'Exact Match' });
    await add('AX10', { fullName: 'Before Exact' });
    await add('PNC2027-050', { fullName: 'Percent 50% Underscore_Name' });
    for (let i = 0; i < 22; i++) {
      await add(`PNC2027-${String(100 + i)}`, { fullName: `Bulk Student ${i}` });
    }
    await add('PNC2028-001', { fullName: 'Dara Elsewhere' }, other.id);
    return { generationId: g, otherGenerationId: other.id, programId: program.id, ids };
  }

  async function botToken(): Promise<string> {
    await clearRateLimits(ctx);
    const res = await http().post(`${V1}/auth/login`).send(BOT).expect(200);
    return (res.body as { token: string }).token;
  }

  beforeEach(async () => {
    seeded = await seed();
    token = await botToken();
  });

  describe('search (A4)', () => {
    it('matches part of the ID or name, ACTIVE students of that generation only', async () => {
      const res = await get(`${V1}/generations/GEN2027/students?q=dara`).expect(200);
      const students = (res.body as { students: Record<string, unknown>[] }).students;
      // Withdrawn and another generation's student are not listed.
      expect(students.map((s) => s.studentId)).toEqual(['PNC2027-001']);
      expect(Object.keys(students[0]!).toSorted()).toEqual(A3_KEYS);
      expect(students[0]).toEqual({
        studentId: 'PNC2027-001',
        fullName: 'Dara Sok',
        firstName: 'Dara',
        lastName: 'Sok',
        gender: 'FEMALE',
        generationCode: 'GEN2027',
        currentTerm: { number: 2 },
        class: 'WEB 2027 A',
        program: { code: 'WEB', name: 'Web Development' },
      });
      const byId = await get(`${V1}/generations/gen2027/students?q=pnc2027-00`).expect(200);
      expect(byId.body.students.map((s: { studentId: string }) => s.studentId)).toEqual([
        'PNC2027-001',
        'PNC2027-002',
      ]);
    });

    it('finds Khmer names, with nulls for missing term, class and program', async () => {
      const res = await get(`${V1}/generations/GEN2027/students?q=${encodeURIComponent('ដារា')}`);
      expect(res.status).toBe(200);
      expect(res.body.students).toEqual([
        {
          studentId: 'PNC2027-002',
          fullName: 'សុខ ដារា',
          firstName: null,
          lastName: null,
          gender: 'MALE',
          generationCode: 'GEN2027',
          currentTerm: null,
          class: null,
          program: null,
        },
      ]);
    });

    it('puts the exact student ID first, then orders by student ID', async () => {
      const res = await get(`${V1}/generations/GEN2027/students?q=x10`).expect(200);
      expect(res.body.students.map((s: { studentId: string }) => s.studentId)).toEqual([
        'X10',
        'AX10',
      ]);
    });

    it('treats % and _ literally', async () => {
      const pct = await get(`${V1}/generations/GEN2027/students?q=${encodeURIComponent('50%')}`);
      expect(pct.body.students.map((s: { studentId: string }) => s.studentId)).toEqual([
        'PNC2027-050',
      ]);
      const under = await get(`${V1}/generations/GEN2027/students?q=e_N`).expect(200);
      expect(under.body.students.map((s: { studentId: string }) => s.studentId)).toEqual([
        'PNC2027-050',
      ]);
    });

    it('returns at most 20 (or limit) and validates q and limit', async () => {
      expect((await get(`${V1}/generations/GEN2027/students?q=bulk`)).body.students).toHaveLength(
        20,
      );
      expect(
        (await get(`${V1}/generations/GEN2027/students?q=bulk&limit=5`)).body.students,
      ).toHaveLength(5);
      for (const query of [
        'q=a',
        'q=%20a%20',
        '',
        `q=${'a'.repeat(101)}`,
        'q=bulk&limit=21',
        'q=bulk&limit=0',
      ]) {
        const res = await get(`${V1}/generations/GEN2027/students?${query}`);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
    });

    it('404 GENERATION_NOT_FOUND for an unknown generation; audits without the search text', async () => {
      const res = await get(`${V1}/generations/NOPE/students?q=dara`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('GENERATION_NOT_FOUND');
      await get(`${V1}/generations/GEN2027/students?q=dara`).expect(200);
      const audits = await ctx.prisma.auditLog.findMany({
        where: { action: 'integration.request' },
      });
      expect(audits).toHaveLength(2);
      const text = JSON.stringify(audits);
      expect(text).not.toMatch(/dara/i);
      const ok = audits.find((a) => (a.metadata as { status: number }).status === 200)!;
      expect(ok.metadata).toMatchObject({
        route: 'GET /api/v1/integration/generations/:generationCode/students',
        generationCode: 'GEN2027',
        resultCount: 1,
      });
    });
  });

  describe('get one with released marks (A5)', () => {
    async function marks() {
      const g = seeded.generationId;
      const terms = await Promise.all(
        [1, 2].map((number) =>
          ctx.prisma.term.create({ data: { generationId: g, number, name: `Term ${number}` } }),
        ),
      );
      async function offering(
        term: number,
        code: string,
        visibility: 'VISIBLE' | 'HIDDEN',
        weights: number[],
      ) {
        const course = await ctx.prisma.course.create({ data: { code, name: code } });
        const o = await ctx.prisma.courseOffering.create({
          data: {
            termId: terms[term - 1]!.id,
            generationId: g,
            courseId: course.id,
            externalKey: `T${term}-${code}`,
            title: `${code} title`,
            credits: 2,
            visibility,
          },
        });
        const criteria = [];
        for (const [i] of weights.entries()) {
          criteria.push(
            await ctx.prisma.assessmentCriterion.create({
              data: { offeringId: o.id, key: `C${i}`, name: `C${i}`, displayOrder: i + 1 },
            }),
          );
        }
        const scheme = await ctx.prisma.gradingScheme.create({
          data: { offeringId: o.id, version: 1, origin: 'ADMIN', totalWeight: 100 },
        });
        await ctx.prisma.gradingSchemeItem.createMany({
          data: criteria.map((c, i) => ({
            schemeId: scheme.id,
            offeringId: o.id,
            criterionId: c.id,
            maxMark: 100,
            weight: weights[i]!,
          })),
        });
        await ctx.prisma.gradingScheme.update({
          where: { id: scheme.id },
          data: { status: 'PUBLISHED', publishedAt: new Date() },
        });
        return { id: o.id, criteria: criteria.map((c) => c.id) };
      }
      async function enroll(
        o: { id: string; criteria: string[] },
        values: number[],
        status: 'ENROLLED' | 'WITHDRAWN' = 'ENROLLED',
      ) {
        const e = await ctx.prisma.enrollment.create({
          data: {
            studentId: seeded.ids['PNC2027-001']!,
            offeringId: o.id,
            status,
            teacherComment: 'Invented private comment',
          },
        });
        for (const [i, mark] of values.entries()) {
          await ctx.prisma.assessmentScore.create({
            data: {
              enrollmentId: e.id,
              offeringId: o.id,
              criterionId: o.criteria[i]!,
              status: 'RECORDED',
              mark,
            },
          });
        }
      }
      await enroll(await offering(1, 'ENG1', 'VISIBLE', [50, 50]), [80, 65]);
      await enroll(await offering(1, 'ALG1', 'VISIBLE', [100]), [30]);
      await enroll(await offering(1, 'PRJ1', 'VISIBLE', [50, 50]), [70]);
      await enroll(await offering(1, 'ART1', 'HIDDEN', [100]), [90]);
      await enroll(await offering(1, 'OLD1', 'VISIBLE', [100]), [90], 'WITHDRAWN');
      await enroll(await offering(2, 'NEW2', 'HIDDEN', [100]), [90]);
    }

    it('lists released subjects only, with status, final score and grade, and no comments', async () => {
      await marks();
      const res = await get(`${V1}/students/pnc2027-001`).expect(200);
      const body = res.body as {
        terms: { termNumber: number; subjects: Record<string, unknown>[] }[];
      };
      expect(Object.keys(body).toSorted()).toEqual([...A3_KEYS, 'terms'].toSorted());
      expect(body.terms.map((t) => t.termNumber)).toEqual([1]);
      const subjects = Object.fromEntries(body.terms[0]!.subjects.map((s) => [s.subjectCode, s]));
      expect(Object.keys(subjects).toSorted()).toEqual(['ALG1', 'ENG1', 'PRJ1']);
      expect(subjects['ENG1']).toMatchObject({
        subjectName: 'ENG1 title',
        status: 'COMPLETE',
        finalScore: '72.50',
      });
      expect(typeof subjects['ENG1']!.grade).toBe('string');
      expect(subjects['ALG1']).toMatchObject({
        status: 'COMPLETE',
        finalScore: '30.00',
        grade: 'E',
      });
      expect(subjects['PRJ1']).toEqual({
        subjectCode: 'PRJ1',
        subjectName: 'PRJ1 title',
        status: 'INCOMPLETE',
        finalScore: null,
        grade: null,
      });
      expect(JSON.stringify(body)).not.toContain('Invented private comment');
      expect(JSON.stringify(body)).not.toMatch(/teacherComment|criteria/);
    });

    it('404 STUDENT_NOT_FOUND for non-ACTIVE, unknown and malformed IDs', async () => {
      for (const id of ['PNC2027-003', 'PNC2027-004', 'PNC2027-999', 'bad%20id']) {
        const res = await get(`${V1}/students/${id}`);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('STUDENT_NOT_FOUND');
      }
      const active = await get(`${V1}/students/PNC2027-002`).expect(200);
      expect(active.body.terms).toEqual([]);
    });
  });

  describe('sync a generation (A6)', () => {
    type Page = {
      students: Record<string, unknown>[];
      deleted: { studentId: string; deletedAt: string }[];
      nextCursor: string | null;
      syncedAt: string;
    };

    async function pageAll(updatedSince: string | null, limit: number): Promise<Page[]> {
      const pages: Page[] = [];
      let cursor: string | null = null;
      do {
        const params = new URLSearchParams({ limit: String(limit) });
        if (updatedSince) params.set('updatedSince', updatedSince);
        if (cursor) params.set('cursor', cursor);
        const res = await get(syncUrl(`?${params.toString()}`)).expect(200);
        const page = res.body as Page;
        pages.push(page);
        cursor = page.nextCursor;
      } while (cursor && pages.length < 50);
      return pages;
    }

    it('pages through the whole generation, every status, the same syncedAt on every page', async () => {
      await owner.studentDeletion.create({
        data: {
          studentCode: 'PNC2027-099',
          generationId: seeded.generationId,
          generationCode: 'GEN2027',
          deletedAt: new Date(Date.now() - 86_400_000),
        },
      });
      const pages = await pageAll(null, 10);
      expect(pages.length).toBe(3); // 29 students of GEN2027
      const all = pages.flatMap((p) => p.students);
      const codes = all.map((s) => s.studentId);
      expect(new Set(codes).size).toBe(codes.length);
      expect(codes).toHaveLength(29);
      expect(codes).not.toContain('PNC2028-001');
      expect(new Set(pages.map((p) => p.syncedAt)).size).toBe(1);
      // syncedAt: 15 minutes before the read.
      const lag = Date.now() - new Date(pages[0]!.syncedAt).getTime();
      expect(lag).toBeGreaterThan(14 * 60_000);
      expect(lag).toBeLessThan(16 * 60_000);
      expect(pages[0]!.deleted.map((d) => d.studentId)).toEqual(['PNC2027-099']);
      expect(pages.slice(1).every((p) => p.deleted.length === 0)).toBe(true);
      expect(pages.at(-1)!.nextCursor).toBeNull();
      for (const s of all) expect(Object.keys(s).toSorted()).toEqual(SYNC_KEYS);
      const statuses = Object.fromEntries(all.map((s) => [s.studentId, s.studyStatus]));
      expect(statuses['PNC2027-003']).toBe('WITHDRAWN');
      expect(statuses['PNC2027-004']).toBe('DROPPED_OUT');
      expect(statuses['PNC2027-001']).toBe('ACTIVE');
      // Ordered by updatedAt.
      const times = all.map((s) => s.updatedAt as string);
      expect(times).toEqual(times.toSorted());
      // No score or comment field anywhere.
      expect(JSON.stringify(pages)).not.toMatch(FORBIDDEN_FIELD);
    });

    it('incremental: only students whose returned fields changed after updatedSince', async () => {
      // Age every profile, as if seeded a day ago.
      await ctx.prisma
        .$executeRaw`UPDATE students SET profile_updated_at = now() - interval '1 day'`;
      const since = new Date(Date.now() - 3_600_000).toISOString();
      const empty = await pageAll(since, 200);
      expect(empty.flatMap((p) => p.students)).toEqual([]);

      // "Last seen" style writes do not count; a name and a class change do.
      await ctx.prisma.student.update({
        where: { id: seeded.ids['PNC2027-002']! },
        data: { lastSeenSyncJobId: null, updatedAt: new Date() },
      });
      await ctx.prisma.student.update({
        where: { id: seeded.ids['PNC2027-001']! },
        data: { fullName: 'Dara Sokha' },
      });
      await ctx.prisma.student.update({
        where: { id: seeded.ids['PNC2027-004']! },
        data: { className: 'WEB 2027 B' },
      });
      const changed = (await pageAll(since, 200)).flatMap((p) => p.students);
      expect(changed.map((s) => s.studentId)).toEqual(['PNC2027-001', 'PNC2027-004']);
      expect(changed[0]).toMatchObject({ fullName: 'Dara Sokha' });
      expect(changed[1]).toMatchObject({ class: 'WEB 2027 B', studyStatus: 'DROPPED_OUT' });
      expect(new Date(changed[0]!.updatedAt as string).getTime()).toBeGreaterThan(
        new Date(since).getTime(),
      );
    });

    it('a student withdrawn after the last sync comes with its new status', async () => {
      await ctx.prisma
        .$executeRaw`UPDATE students SET profile_updated_at = now() - interval '1 day'`;
      const since = new Date(Date.now() - 3_600_000).toISOString();
      await ctx.prisma.student.update({
        where: { id: seeded.ids['PNC2027-002']! },
        data: {
          studyStatus: 'WITHDRAWN',
          studyStatusDate: new Date('2027-03-01'),
          studyStatusReason: 'Invented reason',
        },
      });
      const page = (await pageAll(since, 200))[0]!;
      expect(page.students).toEqual([
        expect.objectContaining({ studentId: 'PNC2027-002', studyStatus: 'WITHDRAWN' }),
      ]);
    });

    it('400 INVALID_CURSOR for a forged cursor or another updatedSince; 400 for a bad limit', async () => {
      const first = (await get(syncUrl('?limit=2')).expect(200)).body as Page;
      expect(first.nextCursor).not.toBeNull();
      const cursor = encodeURIComponent(first.nextCursor!);
      await get(syncUrl(`?limit=2&cursor=${cursor}`)).expect(200);
      for (const query of [
        `?limit=2&cursor=${cursor}&updatedSince=2027-01-01T00:00:00.000Z`,
        `?limit=2&cursor=${cursor.slice(0, -3)}abc`,
        '?cursor=nonsense',
      ]) {
        const res = await get(syncUrl(query));
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_CURSOR');
      }
      // A cursor of GEN2027 is refused on another generation.
      const other = await get(`${V1}/generations/GEN2028/students/sync?cursor=${cursor}`);
      expect(other.body.error.code).toBe('INVALID_CURSOR');
      for (const query of ['?limit=201', '?limit=0', '?updatedSince=yesterday']) {
        expect((await get(syncUrl(query))).status).toBe(400);
      }
    });

    it('410 GENERATION_DELETED within a year of its deletion, then 404', async () => {
      await owner.studentDeletion.createMany({
        data: [
          {
            studentCode: 'PNC2024-001',
            generationId: GONE_GENERATION_ID,
            generationCode: 'GEN2024',
            deletedAt: new Date('2027-01-15T02:00:00.000Z'),
          },
          {
            studentCode: 'PNC2024-002',
            generationId: GONE_GENERATION_ID,
            generationCode: 'GEN2024',
            deletedAt: new Date(Date.now() - 86_400_000),
          },
          {
            studentCode: 'PNC2020-001',
            generationId: GONE_GENERATION_ID,
            generationCode: 'GEN2020',
            deletedAt: new Date(Date.now() - 400 * 86_400_000),
          },
        ],
      });
      const gone = await get(`${V1}/generations/gen2024/students/sync`);
      expect(gone.status).toBe(410);
      expect(gone.body.error).toMatchObject({
        code: 'GENERATION_DELETED',
        message: 'This generation was deleted.',
        generationCode: 'GEN2024',
      });
      expect(new Date(gone.body.error.deletedAt).getTime()).toBeGreaterThan(
        Date.now() - 2 * 86_400_000,
      );
      for (const code of ['GEN2020', 'GEN1999']) {
        const res = await get(`${V1}/generations/${code}/students/sync`);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('GENERATION_NOT_FOUND');
      }
    });
  });

  describe('sync review fixes', () => {
    it('a real deletion is recorded by the trigger and reported; a re-created ID is not', async () => {
      // Deleted by the application role, as a sheet replacement does: the trigger records it.
      const gone = await ctx.prisma.student.findUniqueOrThrow({
        where: { studentCode: 'PNC2027-121' },
      });
      await ctx.prisma.student.delete({ where: { id: gone.id } });
      await ctx.prisma.user.delete({ where: { id: gone.userId } });
      // A deletion record for an ID that has a live account again.
      await owner.studentDeletion.create({
        data: {
          studentCode: 'PNC2027-001',
          generationId: seeded.generationId,
          generationCode: 'GEN2027',
        },
      });
      const page = (await get(`${V1}/generations/GEN2027/students/sync`).expect(200)).body as {
        deleted: { studentId: string }[];
      };
      expect(page.deleted.map((d) => d.studentId)).toEqual(['PNC2027-121']);
      const one = await get(`${V1}/students/PNC2027-121/sync`);
      expect(one.status).toBe(410);
    });

    it('a renamed generation code answers 404 under the old code, never 410', async () => {
      const gone = await ctx.prisma.student.findUniqueOrThrow({
        where: { studentCode: 'PNC2027-121' },
      });
      await ctx.prisma.student.delete({ where: { id: gone.id } });
      await ctx.prisma.generation.update({
        where: { id: seeded.generationId },
        data: { code: 'GEN2027X' },
      });
      const old = await get(`${V1}/generations/GEN2027/students/sync`);
      expect(old.status).toBe(404);
      expect(old.body.error.code).toBe('GENERATION_NOT_FOUND');
      // The history follows the generation, not the code.
      const renamed = await get(`${V1}/generations/GEN2027X/students/sync`).expect(200);
      expect(renamed.body.deleted.map((d: { studentId: string }) => d.studentId)).toEqual([
        'PNC2027-121',
      ]);
    });

    it('updatedSince needs Z or an offset (400 otherwise)', async () => {
      for (const since of ['2027-01-01T00:00:00', '2027-01-01']) {
        const res = await get(
          `${V1}/generations/GEN2027/students/sync?updatedSince=${encodeURIComponent(since)}`,
        );
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
      for (const since of ['2027-01-01T00:00:00Z', '2027-01-01T07:00:00+07:00']) {
        await get(
          `${V1}/generations/GEN2027/students/sync?updatedSince=${encodeURIComponent(since)}`,
        ).expect(200);
      }
    });
  });

  describe('sync one (A7)', () => {
    it('returns any study status, with exactly the sync fields', async () => {
      for (const [id, status] of [
        ['PNC2027-001', 'ACTIVE'],
        ['PNC2027-003', 'WITHDRAWN'],
        ['pnc2027-004', 'DROPPED_OUT'],
      ] as const) {
        const res = await get(`${V1}/students/${id}/sync`).expect(200);
        expect(Object.keys(res.body).toSorted()).toEqual(SYNC_KEYS);
        expect(res.body.studyStatus).toBe(status);
        expect(res.body.studentId).toBe(id.toUpperCase());
        expect(JSON.stringify(res.body)).not.toMatch(FORBIDDEN_FIELD);
      }
    });

    it('410 STUDENT_DELETED within a year; 404 for unknown or older deletions', async () => {
      await owner.studentDeletion.createMany({
        data: [
          {
            studentCode: 'PNC2027-099',
            generationId: seeded.generationId,
            generationCode: 'GEN2027',
            deletedAt: new Date('2027-02-20T03:00:00.000Z'),
          },
          {
            studentCode: 'PNC2027-099',
            generationId: seeded.generationId,
            generationCode: 'GEN2027',
            deletedAt: new Date(Date.now() - 3_600_000),
          },
          {
            studentCode: 'PNC2027-098',
            generationId: seeded.generationId,
            generationCode: 'GEN2027',
            deletedAt: new Date(Date.now() - 400 * 86_400_000),
          },
        ],
      });
      const gone = await get(`${V1}/students/PNC2027-099/sync`);
      expect(gone.status).toBe(410);
      expect(gone.body.error).toMatchObject({
        code: 'STUDENT_DELETED',
        message: 'This student was deleted.',
        studentId: 'PNC2027-099',
      });
      expect(new Date(gone.body.error.deletedAt).getTime()).toBeGreaterThan(
        Date.now() - 2 * 3_600_000,
      );
      for (const id of ['PNC2027-098', 'PNC2027-777']) {
        const res = await get(`${V1}/students/${id}/sync`);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('STUDENT_NOT_FOUND');
      }
      // A live student with a deletion record (re-created account) wins.
      await owner.studentDeletion.create({
        data: {
          studentCode: 'PNC2027-001',
          generationId: seeded.generationId,
          generationCode: 'GEN2027',
        },
      });
      await get(`${V1}/students/PNC2027-001/sync`).expect(200);
    });
  });
});
