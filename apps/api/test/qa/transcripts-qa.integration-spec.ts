import JSZip from 'jszip';
import type request from 'supertest';
import { testAdminPassword, testStudentPassword } from '../support/credentials.js';
import {
  api,
  createTestApp,
  login,
  resetState,
  seedUser,
  type TestContext,
} from '../support/test-app.js';

/** QA: transcript listing rules, header warnings and input validation. Invented data only. */

const ADMIN = { username: 'admin', password: testAdminPassword() };
const V1 = '/api/v1/admin';

function binary(res: request.Response, cb: (err: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}

const fakePdf = {
  available: () => Promise.resolve(true),
  convert: () => Promise.resolve(Buffer.from('%PDF-1.7 fake')),
};

describe('transcripts (QA)', () => {
  let ctx: TestContext;
  let admin: ReturnType<typeof api>;
  let generationId: string;
  let termId: string;
  let studentId: string;

  beforeAll(async () => {
    ctx = await createTestApp({ pdfConverter: fakePdf });
  });

  afterAll(async () => {
    await ctx.close();
  });

  async function offering(key: string, title: string, extra: Record<string, unknown> = {}) {
    const course = await ctx.prisma.course.create({ data: { code: key, name: `Course ${key}` } });
    return ctx.prisma.courseOffering.create({
      data: { termId, generationId, courseId: course.id, externalKey: key, title, ...extra },
    });
  }

  beforeEach(async () => {
    await resetState(ctx);
    await seedUser(ctx, { ...ADMIN, role: 'ADMIN' });
    admin = api(await login(ctx, ADMIN.username, ADMIN.password));
    // No end date: academic period "2096 - " and END_DATE_MISSING.
    generationId = (
      await admin
        .post(`${V1}/generations`, { code: 'GEN2099', name: 'Gen QA', startDate: '2096-01-02' })
        .expect(201)
    ).body.id;
    termId = (await admin.get(`${V1}/generations/${generationId}/terms`).expect(200)).body[0].id;
    const user = await ctx.prisma.user.create({
      data: {
        username: 'qa-trx-001',
        role: 'STUDENT',
        status: 'ACTIVE',
        passwordHash: await ctx.passwords.hash(testStudentPassword()),
      },
    });
    studentId = (
      await ctx.prisma.student.create({
        data: {
          studentCode: 'QA-TRX-001',
          userId: user.id,
          generationId,
          fullName: 'Invented Person',
          firstName: 'Invented',
          lastName: 'Person',
        },
      })
    ).id;
  });

  it('lists ENROLLED rows of ACTIVE offerings only; hidden offerings stay listed', async () => {
    const listed = await offering('QAL1', 'Listed Course');
    const hidden = await offering('QAL2', 'Hidden Course', { visibility: 'HIDDEN' });
    const archived = await offering('QAL3', 'Archived Course', { status: 'ARCHIVED' });
    const switched = await offering('QAL4', 'Switched Course');
    for (const o of [listed, hidden, archived])
      await ctx.prisma.enrollment.create({ data: { studentId, offeringId: o.id } });
    await ctx.prisma.enrollment.create({
      data: {
        studentId,
        offeringId: switched.id,
        status: 'WITHDRAWN',
        endedReason: 'PROGRAM_SWITCH',
      },
    });

    const res = await admin
      .post(`${V1}/students/${studentId}/transcript`, { format: 'DOCX', issueDate: '2099-01-15' })
      .buffer(true)
      .parse(binary)
      .expect(200);
    const xml = await (await JSZip.loadAsync(res.body as Buffer))
      .file('word/document.xml')!
      .async('string');
    expect(xml).toContain('Listed Course');
    expect(xml).toContain('Hidden Course');
    expect(xml).not.toContain('Archived Course');
    expect(xml).not.toContain('Switched Course');
    expect(xml).toContain('2096 - ');
    expect(xml).toContain('15 January 2099');

    const check = (await admin.get(`${V1}/students/${studentId}/transcript/check`).expect(200))
      .body;
    const codes = check.warnings.map((w: { code: string }) => w.code);
    expect(codes).toContain('END_DATE_MISSING');
    const offeringIds = check.warnings
      .filter((w: { offering?: { id: string } }) => w.offering)
      .map((w: { offering: { id: string } }) => w.offering.id);
    expect(offeringIds).not.toContain(archived.id);
    expect(offeringIds).not.toContain(switched.id);
  });

  it('rejects bad export input and an over-long status reason', async () => {
    for (const body of [
      { format: 'XLSX' },
      { format: 'DOCX', issueDate: '2026-02-30' },
      { format: 'DOCX', issueDate: '01/12/2026' },
    ])
      await admin.post(`${V1}/students/${studentId}/transcript`, body).expect(400);
    await admin.get(`${V1}/students/not-a-uuid/transcript/check`).expect((r) => {
      expect([400, 404]).toContain(r.status);
    });
    await admin
      .patch(`${V1}/students/${studentId}/study-status`, {
        status: 'WITHDRAWN',
        date: '2097-01-01',
        reason: 'x'.repeat(201),
      })
      .expect(400);
    await admin
      .patch(`${V1}/students/${studentId}/study-status`, {
        status: 'WITHDRAWN',
        date: '2097-01-01',
        reason: 'x'.repeat(200),
      })
      .expect(200);
    await admin
      .patch(`${V1}/students/${studentId}/study-status`, {
        status: 'WITHDRAWN',
        date: '2097-01-01',
        reason: '   ',
      })
      .expect((r) => expect([400, 422]).toContain(r.status));
  });

  it('flags a generation year that differs from the end year', async () => {
    await admin
      .patch(`${V1}/generations/${generationId}`, { endDate: '2098-07-31' })
      .expect(200);
    const check = (await admin.get(`${V1}/generations/${generationId}/transcript/check`).expect(200))
      .body;
    expect(check.warnings.map((w: { code: string }) => w.code)).toContain(
      'GENERATION_YEAR_MISMATCH',
    );
    expect(check).toMatchObject({ students: 1, exportable: 1 });
  });
});
