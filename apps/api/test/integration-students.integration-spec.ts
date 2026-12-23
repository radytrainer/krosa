/* oxlint-disable unicorn/consistent-function-scoping -- the suites' helpers use their test app */
import { applyGradeDefaults } from '@ssrs/database';
import request from 'supertest';
import { generateApiKey, hashApiKey } from '../src/integration/integration-key.js';
import { testAdminPassword } from './support/credentials.js';
import {
  clearRateLimits,
  createTestApp,
  login,
  resetState,
  seedUser,
  type TestContext,
} from './support/test-app.js';

/**
 * Follow-up integration read routes (contract A2–A6) behind the shared API key. Invented
 * students only (made-up Latin and Khmer names). No database row is written for a read.
 */
const V1 = '/api/v1/integration';
const KEY = generateApiKey();
const NEXT_KEY = generateApiKey();
const KEY_ENV = {
  INTEGRATION_API_KEY_HASHES: `${hashApiKey(KEY)},${hashApiKey(NEXT_KEY)}`,
  INTEGRATION_STUDENT_RESULTS_ENABLED: 'true',
};
const ADMIN = { username: 'admin', password: testAdminPassword() };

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
const SYNC_KEYS = [...A3_KEYS, 'studyStatus'].toSorted();
const syncUrl = (query = '') => `${V1}/generations/GEN2027/students/sync${query}`;

interface Seeded {
  generationId: string;
  terms: { id: string }[];
  ids: Record<string, string>;
}

describe('Follow-up integration: students', () => {
  let ctx: TestContext;
  let seeded: Seeded;

  beforeAll(async () => {
    ctx = await createTestApp({ env: KEY_ENV });
  });
  afterAll(async () => {
    await ctx.close();
  });

  const http = () => request(ctx.app.getHttpServer());
  const get = (path: string, key = KEY) => http().get(path).set('Authorization', `Bearer ${key}`);

  async function student(
    generationId: string,
    code: string,
    data: {
      fullName: string;
      firstName?: string | null;
      lastName?: string | null;
      gender?: 'FEMALE' | 'MALE' | 'OTHER' | 'UNSPECIFIED';
      className?: string | null;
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
    const generation = await ctx.prisma.generation.create({
      data: { code: 'GEN2027', name: 'Generation 2027', startDate: new Date('2027-01-01') },
    });
    await applyGradeDefaults(ctx.prisma, generation.id);
    const other = await ctx.prisma.generation.create({
      data: { code: 'GEN2028', name: 'Generation 2028', startDate: new Date('2028-01-01') },
    });
    const g = generation.id;
    const terms = [];
    for (const number of [1, 2]) {
      terms.push(
        await ctx.prisma.term.create({ data: { generationId: g, number, name: `Term ${number}` } }),
      );
    }
    const web = await ctx.prisma.program.create({ data: { code: 'WEB', name: 'Web Development' } });
    const net = await ctx.prisma.program.create({ data: { code: 'NET', name: 'Networking' } });
    const classes: Record<string, { id: string; termId: string; programId: string }> = {};
    for (const [t, programId, name] of [
      [0, web.id, 'WEB 2027 A'],
      [1, web.id, 'WEB 2027 B'],
      [1, net.id, 'NET 2027 A'],
    ] as const) {
      const termId = terms[t]!.id;
      await ctx.prisma.termProgram.upsert({
        where: { termId_programId: { termId, programId } },
        create: { termId, programId },
        update: {},
      });
      classes[name] = await ctx.prisma.termClass.create({
        data: { termId, programId, name },
        select: { id: true, termId: true, programId: true },
      });
    }
    const ids: Record<string, string> = {};
    const add = async (code: string, data: Parameters<typeof student>[2], gen = g) => {
      ids[code] = (await student(gen, code, data)).id;
    };
    const enrol = (code: string, cls: string) =>
      ctx.prisma.studentTerm.create({
        data: {
          studentId: ids[code]!,
          generationId: g,
          termId: classes[cls]!.termId,
          programId: classes[cls]!.programId,
          classId: classes[cls]!.id,
        },
      });
    // The mirror column says something else: the integration reads student_terms only.
    await add('TEST27-001', {
      fullName: 'Alpha Testone',
      firstName: 'Alpha',
      lastName: 'Testone',
      gender: 'FEMALE',
      className: 'MIRROR ONLY',
    });
    await enrol('TEST27-001', 'WEB 2027 A');
    await enrol('TEST27-001', 'WEB 2027 B');
    await add('TEST27-002', { fullName: 'សិស្ស សាកល្បង', gender: 'MALE' });
    await add('TEST27-003', { fullName: 'Alpha Withdrawn', status: 'WITHDRAWN' });
    await enrol('TEST27-003', 'NET 2027 A');
    await add('TEST27-004', { fullName: 'Beta Left', status: 'DROPPED_OUT' });
    await add('X10', { fullName: 'Exact Match' });
    await add('AX10', { fullName: 'Before Exact' });
    await add('TEST27-050', { fullName: 'Percent 50% Underscore_Name' });
    for (let i = 0; i < 22; i++) {
      await add(`TEST27-${String(100 + i)}`, { fullName: `Bulk Student ${i}` });
    }
    await add('TEST28-001', { fullName: 'Alpha Elsewhere' }, other.id);
    return { generationId: g, terms, ids };
  }

  beforeEach(async () => {
    seeded = await seed();
    await clearRateLimits(ctx);
  });

  describe('API key', () => {
    it('401 without a key or with a wrong one; audited without the key', async () => {
      const none = await http().get(`${V1}/students/TEST27-001`);
      expect(none.status).toBe(401);
      expect(none.body.error.code).toBe('UNAUTHENTICATED');
      const wrong = await get(`${V1}/students/TEST27-001`, generateApiKey());
      expect(wrong.status).toBe(401);
      const hash = await get(`${V1}/students/TEST27-001`, hashApiKey(KEY));
      expect(hash.status).toBe(401);
      const audits = await ctx.prisma.auditLog.findMany({
        where: { action: 'integration.auth.failed' },
      });
      expect(audits).toHaveLength(3);
      expect(audits[0]).toMatchObject({ actorType: 'SYSTEM', actorUserId: null });
      expect(audits[0]!.metadata).toEqual({
        status: 401,
        route: 'GET /api/v1/integration/students/:studentId',
      });
      expect(JSON.stringify(audits)).not.toContain(KEY.slice(6));
    });

    it('accepts the current and the next key; a read writes no database row', async () => {
      const before = await ctx.prisma.auditLog.count();
      await get(`${V1}/students/TEST27-001`).expect(200);
      await get(`${V1}/students/TEST27-001`, NEXT_KEY).expect(200);
      expect(await ctx.prisma.auditLog.count()).toBe(before);
    });

    it('refuses a website session on integration routes', async () => {
      await seedUser(ctx, { ...ADMIN, role: 'ADMIN' });
      const session = await login(ctx, ADMIN.username, ADMIN.password);
      const res = await session.agent.get(`${V1}/students/TEST27-001`);
      expect(res.status).toBe(401);
      // Both together: the key authenticates, the cookie is never read.
      const both = await session.agent
        .get(`${V1}/students/TEST27-001`)
        .set('Authorization', `Bearer ${KEY}`);
      expect(both.status).toBe(200);
    });

    it('refuses the key on every other route', async () => {
      for (const path of [
        '/api/v1/admin/students',
        '/api/v1/admin/dashboard',
        '/api/v1/auth/me',
        '/api/v1/student/me/results',
      ]) {
        const res = await get(path);
        expect(res.status).toBe(401);
      }
    });

    it('answers 429 with Retry-After after 10 failures a minute from one IP, audited once', async () => {
      for (let i = 0; i < 10; i++) {
        expect((await get(`${V1}/students/TEST27-001`, generateApiKey())).status).toBe(401);
      }
      const limited = await get(`${V1}/students/TEST27-001`, generateApiKey());
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect((await get(`${V1}/students/TEST27-001`, generateApiKey())).status).toBe(429);
      const audits = await ctx.prisma.auditLog.findMany({
        where: { action: { startsWith: 'integration.' } },
      });
      expect(audits.filter((a) => a.action === 'integration.auth.failed')).toHaveLength(10);
      const limitedAudits = audits.filter((a) => a.action === 'integration.rate_limited');
      expect(limitedAudits).toHaveLength(1);
      expect(limitedAudits[0]!.metadata).toMatchObject({ status: 429, reason: 'AUTH_FAILURES' });
      // The right key still works.
      await get(`${V1}/students/TEST27-001`).expect(200);
    });

    it('404 on get-one unless its switch is on; search and both syncs still work', async () => {
      for (const value of ['', 'false']) {
        const off = await createTestApp({
          env: { ...KEY_ENV, INTEGRATION_STUDENT_RESULTS_ENABLED: value },
        });
        try {
          const call = (path: string, key?: string) => {
            const req = request(off.app.getHttpServer()).get(path);
            return key ? req.set('Authorization', `Bearer ${key}`) : req;
          };
          const known = await call(`${V1}/students/TEST27-001`, KEY);
          const unknown = await call(`${V1}/students/NOBODY-1`, KEY);
          for (const res of [known, unknown]) {
            expect(res.status).toBe(404);
            expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
          }
          expect((await call(`${V1}/students/TEST27-001`)).status).toBe(401);
          await call(`${V1}/students/TEST27-001/sync`, KEY).expect(200);
          await call(syncUrl(), KEY).expect(200);
          await call(`${V1}/generations/GEN2027/students?q=TEST27`, KEY).expect(200);
        } finally {
          await off.close();
        }
      }
    });

    it('404 NOT_FOUND on every integration route when no key is configured', async () => {
      const off = await createTestApp({ env: { INTEGRATION_API_KEY_HASHES: '' } });
      try {
        for (const path of [
          `${V1}/students/TEST27-001`,
          `${V1}/students/TEST27-001/sync`,
          `${V1}/generations/GEN2027/students?q=alpha`,
          `${V1}/generations/GEN2027/students/sync`,
        ]) {
          const res = await request(off.app.getHttpServer())
            .get(path)
            .set('Authorization', `Bearer ${KEY}`);
          expect(res.status).toBe(404);
          expect(res.body.error.code).toBe('NOT_FOUND');
        }
      } finally {
        await off.close();
      }
    });
  });

  describe('search (A3)', () => {
    it('matches part of the ID or name, ACTIVE students of that generation only', async () => {
      const res = await get(`${V1}/generations/GEN2027/students?q=alpha`).expect(200);
      const students = (res.body as { students: Record<string, unknown>[] }).students;
      // Withdrawn and another generation's student are not listed.
      expect(students.map((s) => s.studentId)).toEqual(['TEST27-001']);
      expect(Object.keys(students[0]!).toSorted()).toEqual(A3_KEYS);
      expect(students[0]).toEqual({
        studentId: 'TEST27-001',
        fullName: 'Alpha Testone',
        firstName: 'Alpha',
        lastName: 'Testone',
        gender: 'FEMALE',
        generationCode: 'GEN2027',
        currentTerm: { number: 2 },
        class: 'WEB 2027 B',
        program: { code: 'WEB', name: 'Web Development' },
      });
      const byId = await get(`${V1}/generations/gen2027/students?q=test27-00`).expect(200);
      expect(byId.body.students.map((s: { studentId: string }) => s.studentId)).toEqual([
        'TEST27-001',
        'TEST27-002',
      ]);
    });

    it('finds Khmer names, with nulls for missing term, class and program', async () => {
      const res = await get(
        `${V1}/generations/GEN2027/students?q=${encodeURIComponent('សាកល្បង')}`,
      );
      expect(res.status).toBe(200);
      expect(res.body.students).toEqual([
        {
          studentId: 'TEST27-002',
          fullName: 'សិស្ស សាកល្បង',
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
        'TEST27-050',
      ]);
      const under = await get(`${V1}/generations/GEN2027/students?q=e_N`).expect(200);
      expect(under.body.students.map((s: { studentId: string }) => s.studentId)).toEqual([
        'TEST27-050',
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

    it('404 GENERATION_NOT_FOUND for an unknown generation', async () => {
      const res = await get(`${V1}/generations/NOPE/students?q=alpha`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('GENERATION_NOT_FOUND');
    });
  });

  describe('get one with released marks (A4)', () => {
    async function marks() {
      const g = seeded.generationId;
      const terms = seeded.terms;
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
            studentId: seeded.ids['TEST27-001']!,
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
      const res = await get(`${V1}/students/test27-001`).expect(200);
      const body = res.body as {
        terms: { termNumber: number; subjects: Record<string, unknown>[] }[];
      };
      expect(Object.keys(body).toSorted()).toEqual([...A3_KEYS, 'terms'].toSorted());
      expect(body).toMatchObject({ currentTerm: { number: 2 }, class: 'WEB 2027 B' });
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
      for (const id of ['TEST27-003', 'TEST27-004', 'TEST27-999', 'bad%20id']) {
        const res = await get(`${V1}/students/${id}`);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('STUDENT_NOT_FOUND');
      }
      const active = await get(`${V1}/students/TEST27-002`).expect(200);
      expect(active.body.terms).toEqual([]);
    });
  });

  describe('full sync of a generation (A5)', () => {
    type Page = { students: Record<string, unknown>[]; nextCursor: string | null };

    async function pageAll(limit: number): Promise<Page[]> {
      const pages: Page[] = [];
      let cursor: string | null = null;
      do {
        const query: string = `?limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`;
        const res = await get(syncUrl(query)).expect(200);
        const page = res.body as Page;
        expect(Object.keys(page).toSorted()).toEqual(['nextCursor', 'students']);
        pages.push(page);
        cursor = page.nextCursor;
      } while (cursor);
      return pages;
    }

    it('pages through every student of the generation, any status, by student ID', async () => {
      const pages = await pageAll(10);
      const all = pages.flatMap((p) => p.students);
      const codes = all.map((s) => s.studentId as string);
      expect(codes).toHaveLength(29);
      expect(codes).toEqual(codes.toSorted());
      expect(new Set(codes).size).toBe(codes.length);
      expect(codes).not.toContain('TEST28-001');
      expect(pages.map((p) => p.students.length)).toEqual([10, 10, 9]);
      expect(pages.at(-1)!.nextCursor).toBeNull();
      for (const s of all) expect(Object.keys(s).toSorted()).toEqual(SYNC_KEYS);
      const byId = Object.fromEntries(all.map((s) => [s.studentId, s]));
      expect(byId['TEST27-001']).toMatchObject({
        studyStatus: 'ACTIVE',
        currentTerm: { number: 2 },
        class: 'WEB 2027 B',
        program: { code: 'WEB', name: 'Web Development' },
      });
      expect(byId['TEST27-003']).toMatchObject({
        studyStatus: 'WITHDRAWN',
        currentTerm: { number: 2 },
        class: 'NET 2027 A',
        program: { code: 'NET', name: 'Networking' },
      });
      expect(byId['TEST27-004']).toMatchObject({
        studyStatus: 'DROPPED_OUT',
        currentTerm: null,
        class: null,
        program: null,
      });
      // The default page holds everything here (limit 200).
      const one = (await get(syncUrl()).expect(200)).body as Page;
      expect(one.students).toHaveLength(29);
      expect(one.nextCursor).toBeNull();
    });

    it('400 VALIDATION_FAILED "Invalid cursor" for a forged cursor; 400 for a bad limit', async () => {
      for (const cursor of [
        '%%%',
        'bm90IGFuIGlk',
        Buffer.from('test27-001').toString('base64url'),
        'A'.repeat(201),
      ]) {
        const res = await get(syncUrl(`?cursor=${cursor}`));
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
      const forged = await get(syncUrl('?cursor=bm90IGFuIGlk'));
      expect(forged.body.error.message).toBe('Invalid cursor');
      for (const limit of ['0', '201', 'x']) {
        expect((await get(syncUrl(`?limit=${limit}`))).status).toBe(400);
      }
      // A valid cursor of another student ID just continues after it.
      const after = await get(
        syncUrl(`?cursor=${Buffer.from('TEST27-121').toString('base64url')}`),
      ).expect(200);
      expect(after.body.students.map((s: { studentId: string }) => s.studentId)).toEqual(['X10']);
    });

    it('404 GENERATION_NOT_FOUND for an unknown code, also after a code change', async () => {
      expect((await get(`${V1}/generations/NOPE/students/sync`)).status).toBe(404);
      await ctx.prisma.generation.update({
        where: { id: seeded.generationId },
        data: { code: 'GEN2027X' },
      });
      const res = await get(syncUrl());
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('GENERATION_NOT_FOUND');
      await get(`${V1}/generations/GEN2027X/students/sync`).expect(200);
    });
  });

  describe('sync one (A6)', () => {
    it('returns any study status, with exactly the sync fields', async () => {
      for (const [id, status] of [
        ['TEST27-001', 'ACTIVE'],
        ['test27-003', 'WITHDRAWN'],
        ['TEST27-004', 'DROPPED_OUT'],
      ]) {
        const res = await get(`${V1}/students/${id}/sync`).expect(200);
        expect(Object.keys(res.body).toSorted()).toEqual(SYNC_KEYS);
        expect(res.body.studyStatus).toBe(status);
      }
      const one = await get(`${V1}/students/TEST27-001/sync`).expect(200);
      expect(one.body).toMatchObject({ currentTerm: { number: 2 }, class: 'WEB 2027 B' });
    });

    it('404 STUDENT_NOT_FOUND for unknown or malformed IDs', async () => {
      for (const id of ['TEST27-999', 'bad%20id']) {
        const res = await get(`${V1}/students/${id}/sync`);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('STUDENT_NOT_FOUND');
      }
    });
  });
});
