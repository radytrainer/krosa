import { randomUUID } from 'node:crypto';
import {
  PdfConversionError,
  runGenerationExport,
  sweepTranscriptExports,
  TRANSCRIPT_LEASE_MS,
  type ExportDb,
} from '@ssrs/transcript';
import jpeg from 'jpeg-js';
import JSZip from 'jszip';
import { PNG } from 'pngjs';
import request from 'supertest';
import { testAdminPassword, testStudentPassword } from './support/credentials.js';
import {
  WEB_ORIGIN,
  api,
  createTestApp,
  login,
  resetState,
  seedUser,
  type TestContext,
} from './support/test-app.js';

/** Transcript export (docs/plan-transcript-export.md). Invented names and data only. */

const ADMIN = { username: 'admin', password: testAdminPassword() };
const STUDENT = { username: 'pnc2026-951', password: testStudentPassword() };
const V1 = '/api/v1/admin';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function binary(res: request.Response, cb: (err: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}

function png(width: number, height: number): Buffer {
  const image = new PNG({ width, height });
  image.data.fill(90);
  return PNG.sync.write(image);
}

const fakePdf = {
  up: true,
  converted: 0,
  /** Throws for the conversion with this (1-based) number. */
  failAt: 0,
  /** Runs before each conversion (tests use it to sweep mid-run). */
  before: null as null | (() => Promise<void>),
  available() {
    return Promise.resolve(this.up);
  },
  async convert() {
    this.converted++;
    if (this.before) await this.before();
    if (this.converted === this.failAt) throw new PdfConversionError('soffice exited with 1');
    return Buffer.from('%PDF-1.7 fake');
  },
};

const quiet = { info: () => undefined, warn: () => undefined };

const routes = (u: string): [string, string][] => [
  ['get', '/transcript-settings'],
  ['put', '/transcript-settings'],
  ['put', '/transcript-settings/signature'],
  ['get', '/transcript-settings/signature'],
  ['delete', '/transcript-settings/signature'],
  ['get', `/terms/${u}/transcript-subjects`],
  ['post', `/terms/${u}/transcript-subjects/copy-previous`],
  ['patch', `/offerings/${u}/transcript`],
  ['patch', `/students/${u}/study-status`],
  ['get', `/students/${u}/transcript/check`],
  ['post', `/students/${u}/transcript`],
  ['get', `/generations/${u}/transcript/check`],
  ['post', `/generations/${u}/transcript-exports`],
  ['get', `/transcript-exports/${u}`],
  ['get', `/transcript-exports/${u}/download`],
];

describe('transcripts', () => {
  let ctx: TestContext;
  let admin: ReturnType<typeof api>;
  let adminSession: Awaited<ReturnType<typeof login>>;
  let generationId: string;
  let termId: string;
  let offeringId: string;
  let passwordHash: string;
  const students: Record<string, string> = {};

  beforeAll(async () => {
    ctx = await createTestApp({ pdfConverter: fakePdf });
    passwordHash = await ctx.passwords.hash(testStudentPassword());
  });

  afterAll(async () => {
    await ctx.close();
  });

  async function addStudent(
    code: string,
    names: { first: string | null; last: string | null },
    extra: { userStatus?: 'ACTIVE' | 'DISABLED'; studyStatus?: 'WITHDRAWN' | 'DROPPED_OUT' } = {},
  ) {
    const user = await ctx.prisma.user.create({
      data: {
        username: code.toLowerCase(),
        role: 'STUDENT',
        status: extra.userStatus ?? 'ACTIVE',
        passwordHash,
      },
    });
    const student = await ctx.prisma.student.create({
      data: {
        studentCode: code,
        userId: user.id,
        generationId,
        fullName: [names.first, names.last].filter(Boolean).join(' ') || code,
        firstName: names.first,
        lastName: names.last,
        ...(extra.studyStatus
          ? {
              studyStatus: extra.studyStatus,
              studyStatusDate: new Date('2026-06-01'),
              studyStatusReason: 'Invented reason',
            }
          : {}),
      },
    });
    await ctx.prisma.enrollment.create({ data: { studentId: student.id, offeringId } });
    students[code] = student.id;
    return student.id;
  }

  beforeEach(async () => {
    await resetState(ctx);
    fakePdf.up = true;
    fakePdf.converted = 0;
    await seedUser(ctx, { ...ADMIN, role: 'ADMIN' });
    adminSession = await login(ctx, ADMIN.username, ADMIN.password);
    admin = api(adminSession);
    generationId = (
      await admin
        .post(`${V1}/generations`, {
          code: 'GEN2098',
          name: 'Generation 2098',
          startDate: '2096-01-02',
          endDate: '2098-07-31',
        })
        .expect(201)
    ).body.id;
    termId = (await admin.get(`${V1}/generations/${generationId}/terms`).expect(200)).body[0].id;
    const course = await ctx.prisma.course.create({ data: { code: 'TRX1', name: 'Course TRX1' } });
    offeringId = (
      await ctx.prisma.courseOffering.create({
        data: {
          termId,
          generationId,
          courseId: course.id,
          externalKey: 'TRX1',
          title: 'Sheet & <Title>',
        },
      })
    ).id;
    await addStudent('TRX-001', { first: 'Dara', last: 'Example' });
    await addStudent('TRX-002', { first: 'Sok', last: 'Testing' }, { userStatus: 'DISABLED' });
    await addStudent('TRX-003', { first: null, last: 'Unsplit' });
    await addStudent('TRX-004', { first: 'Mony', last: 'Left' }, { studyStatus: 'WITHDRAWN' });
    await addStudent('TRX-005', { first: 'Vanna', last: 'Gone' }, { studyStatus: 'DROPPED_OUT' });
  });

  it('is admin-only on every route: 401 without a session, 403 for a student', async () => {
    await seedUser(ctx, { ...STUDENT, role: 'STUDENT' });
    const student = await login(ctx, STUDENT.username, STUDENT.password);
    const u = randomUUID();
    const results: string[] = [];
    for (const [method, path] of routes(u)) {
      const anon = await (
        request(ctx.app.getHttpServer()) as unknown as Record<string, (p: string) => request.Test>
      )[method]!(`${V1}${path}`).set('Origin', WEB_ORIGIN);
      const asStudent = await (
        student.agent as unknown as Record<string, (p: string) => request.Test>
      )[method]!(`${V1}${path}`)
        .set('Origin', WEB_ORIGIN)
        .set('X-CSRF-Token', student.csrf)
        .send({});
      results.push(`${method} ${path.replace(u, ':id')} ${anon.status} ${asStudent.status}`);
    }
    expect(results).toEqual(routes(':id').map(([m, p]) => `${m} ${p} 401 403`));
  });

  it('keeps settings and audits field names only', async () => {
    expect((await admin.get(`${V1}/transcript-settings`).expect(200)).body).toMatchObject({
      signerName: null,
      place: 'Phnom Penh',
      hasSignature: false,
    });
    const body = (
      await admin
        .put(`${V1}/transcript-settings`, { signerName: ' Test Signer ', signerTitle: 'Manager' })
        .expect(200)
    ).body;
    expect(body).toMatchObject({ signerName: 'Test Signer', signerTitle: 'Manager' });
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'transcript.settings_changed' },
    });
    expect(audit.metadata).toEqual({ fields: ['signerName', 'signerTitle'] });
    expect(JSON.stringify(audit.metadata)).not.toContain('Test Signer');
  });

  it('accepts PNG and JPEG signatures (stored as PNG) and rejects anything else', async () => {
    const upload = (bytes: Buffer, name: string) =>
      adminSession.agent
        .put(`${V1}/transcript-settings/signature`)
        .set('Origin', WEB_ORIGIN)
        .set('X-CSRF-Token', adminSession.csrf)
        .attach('file', bytes, name);

    const ok = await upload(png(40, 20), 'sig.png').expect(200);
    expect(ok.body).toMatchObject({ hasSignature: true, signatureWidth: 40, signatureHeight: 20 });

    const jpg = Buffer.from(
      jpeg.encode({ data: Buffer.alloc(16 * 8 * 4, 120), width: 16, height: 8 }, 80).data,
    );
    await upload(jpg, 'sig.jpg').expect(200);
    const preview = await admin
      .get(`${V1}/transcript-settings/signature`)
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect(preview.headers['content-type']).toBe('image/png');
    expect(preview.headers['cache-control']).toBe('no-store');
    expect((preview.body as Buffer).subarray(1, 4).toString()).toBe('PNG');

    const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
    expect((await upload(gif, 'sig.png').expect(422)).body.error.code).toBe('SIGNATURE_INVALID');
    await upload(Buffer.from('plain text pretending'), 'sig.png').expect(422);
    await upload(Buffer.alloc(1024 * 1024 + 10, 1), 'big.png').expect(413);

    const set = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'transcript.signature_set' },
    });
    expect(Object.keys(set.metadata as object).toSorted()).toEqual([
      'height',
      'sha256Prefix',
      'size',
      'width',
    ]);

    await admin.delete(`${V1}/transcript-settings/signature`).expect(200);
    await admin.get(`${V1}/transcript-settings/signature`).expect(404);
    expect((await admin.get(`${V1}/transcript-settings`).expect(200)).body.hasSignature).toBe(
      false,
    );
  });

  it('edits transcript details, confirms credits and copies blanks from the previous generation', async () => {
    let subjects = (await admin.get(`${V1}/terms/${termId}/transcript-subjects`).expect(200)).body;
    expect(subjects).toEqual([
      expect.objectContaining({
        offeringId,
        courseCode: 'TRX1',
        transcriptTitle: null,
        credits: '1.0',
        creditsConfirmed: false,
        category: null,
        suggestion: null,
      }),
    ]);
    // A previous generation with the same course in Term 1.
    const prevGen = (
      await admin
        .post(`${V1}/generations`, {
          code: 'GEN2095',
          name: 'Generation 2095',
          startDate: '2093-01-02',
        })
        .expect(201)
    ).body.id;
    const prevTerm = (await admin.get(`${V1}/generations/${prevGen}/terms`).expect(200)).body[0].id;
    const course = await ctx.prisma.course.findUniqueOrThrow({ where: { code: 'TRX1' } });
    await ctx.prisma.courseOffering.create({
      data: {
        termId: prevTerm,
        generationId: prevGen,
        courseId: course.id,
        externalKey: 'TRX1',
        title: 'Old',
        transcriptTitle: 'Official Title',
        transcriptCategory: 'IT_TRAINING',
        credits: '2.5',
        creditsConfirmedAt: new Date(),
      },
    });
    await admin
      .patch(`${V1}/offerings/${offeringId}/transcript`, { category: 'GENERAL_TRAINING' })
      .expect(200);
    subjects = (await admin.get(`${V1}/terms/${termId}/transcript-subjects`).expect(200)).body;
    expect(subjects[0].suggestion).toEqual({
      transcriptTitle: 'Official Title',
      credits: '2.5',
      category: 'IT_TRAINING',
    });
    const counts = (
      await admin.post(`${V1}/terms/${termId}/transcript-subjects/copy-previous`).expect(200)
    ).body;
    expect(counts).toEqual({ offerings: 1, titles: 1, credits: 1, categories: 0 });
    subjects = (await admin.get(`${V1}/terms/${termId}/transcript-subjects`).expect(200)).body;
    expect(subjects[0]).toMatchObject({
      transcriptTitle: 'Official Title',
      credits: '2.5',
      creditsConfirmed: true,
      category: 'GENERAL_TRAINING', // never overwritten
    });

    const patched = (
      await admin
        .patch(`${V1}/offerings/${offeringId}/transcript`, { credits: '1.5', transcriptTitle: '' })
        .expect(200)
    ).body;
    expect(patched).toMatchObject({
      credits: '1.5',
      creditsConfirmed: true,
      transcriptTitle: null,
    });
    await admin.patch(`${V1}/offerings/${offeringId}/transcript`, { credits: '0' }).expect(400);
    await admin
      .patch(`${V1}/offerings/${offeringId}/transcript`, { category: 'OTHER' })
      .expect(400);
    const audit = await ctx.prisma.auditLog.findMany({
      where: { action: 'offering.transcript_changed' },
    });
    expect(audit.map((a) => (a.metadata as { fields: string[] }).fields)).toContainEqual([
      'transcriptTitle',
      'credits',
    ]);
  });

  it('sets the study status (date and reason required unless ACTIVE) without auditing the reason', async () => {
    const id = students['TRX-001']!;
    await admin.patch(`${V1}/students/${id}/study-status`, { status: 'WITHDRAWN' }).expect(422);
    const body = (
      await admin
        .patch(`${V1}/students/${id}/study-status`, {
          status: 'DROPPED_OUT',
          date: '2097-03-01',
          reason: 'Secret invented reason',
        })
        .expect(200)
    ).body;
    expect(body).toEqual({
      studyStatus: 'DROPPED_OUT',
      studyStatusDate: '2097-03-01',
      studyStatusReason: 'Secret invented reason',
    });
    const view = (await admin.get(`${V1}/students/${id}`).expect(200)).body;
    expect(view).toMatchObject({ studyStatus: 'DROPPED_OUT', studyStatusDate: '2097-03-01' });
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'student.study_status_changed' },
    });
    expect(audit.metadata).toEqual({
      studentId: id,
      from: 'ACTIVE',
      to: 'DROPPED_OUT',
      date: '2097-03-01',
    });
    await admin.patch(`${V1}/students/${id}/study-status`, { status: 'ACTIVE' }).expect(200);
    expect((await admin.get(`${V1}/students/${id}`).expect(200)).body).toMatchObject({
      studyStatus: 'ACTIVE',
      studyStatusDate: null,
      studyStatusReason: null,
    });
  });

  it('checks and exports one student; skips are 409 with their code; a DISABLED account exports', async () => {
    const check = (
      await admin.get(`${V1}/students/${students['TRX-001']}/transcript/check`).expect(200)
    ).body;
    expect(check).toMatchObject({ exportable: true, skipReason: null, pdfAvailable: true });
    const codes = check.warnings.map((w: { code: string }) => w.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        'BATCH_MISSING',
        'SIGNER_MISSING',
        'SIGNATURE_MISSING',
        'TITLE_MISSING',
        'CREDITS_UNCONFIRMED',
        'CATEGORY_MISSING',
      ]),
    );

    const res = await admin
      .post(`${V1}/students/${students['TRX-001']}/transcript`, {
        format: 'DOCX',
        issueDate: '2098-08-01',
      })
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect(res.headers['content-type']).toContain(DOCX);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="TRX-001_EXAMPLE_DARA.docx"; filename*=UTF-8''TRX-001_EXAMPLE_DARA.docx`,
    );
    const xml = await (
      await JSZip.loadAsync(res.body as Buffer)
    )
      .file('word/document.xml')!
      .async('string');
    expect(xml).toContain('Sheet &amp; &lt;Title&gt;');
    expect(xml).toContain('01 August 2098');

    await admin
      .post(`${V1}/students/${students['TRX-002']}/transcript`, { format: 'DOCX' })
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect(
      (
        await admin
          .post(`${V1}/students/${students['TRX-003']}/transcript`, { format: 'DOCX' })
          .expect(409)
      ).body.error.code,
    ).toBe('NAME_NOT_SPLIT');
    const withdrawn = await admin
      .post(`${V1}/students/${students['TRX-004']}/transcript`, { format: 'DOCX' })
      .expect(409);
    expect(withdrawn.body.error.code).toBe('STUDENT_NOT_EXPORTABLE');

    const pdf = await admin
      .post(`${V1}/students/${students['TRX-001']}/transcript`, { format: 'PDF' })
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(fakePdf.converted).toBe(1);
    fakePdf.up = false;
    expect(
      (
        await admin
          .post(`${V1}/students/${students['TRX-001']}/transcript`, { format: 'PDF' })
          .expect(503)
      ).body.error.code,
    ).toBe('PDF_UNAVAILABLE');

    const exported = await ctx.prisma.auditLog.findMany({
      where: { action: 'transcript.exported' },
    });
    expect(exported).toHaveLength(3);
    const metadata = JSON.stringify(exported.map((a) => a.metadata));
    for (const secret of ['Dara', 'DARA', 'Example', 'EXAMPLE', 'Sok'])
      expect(metadata).not.toContain(secret);
  });

  it('exports a generation: counts, one running export, ZIP with README, expiry', async () => {
    await admin.patch(`${V1}/generations/${generationId}`, { batchNumber: 21 }).expect(200);
    expect(
      (await admin.get(`${V1}/generations/${generationId}`).expect(200)).body.batchNumber,
    ).toBe(21);

    const check = (
      await admin.get(`${V1}/generations/${generationId}/transcript/check`).expect(200)
    ).body;
    expect(check).toMatchObject({ students: 5, exportable: 2, running: null, pdfAvailable: true });
    expect(
      check.skipped.toSorted((a: { reason: string }, b: { reason: string }) =>
        a.reason.localeCompare(b.reason),
      ),
    ).toEqual([
      { reason: 'DROPPED_OUT', count: 1 },
      { reason: 'NAME_NOT_SPLIT', count: 1 },
      { reason: 'WITHDRAWN', count: 1 },
    ]);
    expect(check.warnings.map((w: { code: string }) => w.code)).not.toContain('BATCH_MISSING');

    const { id } = (
      await admin
        .post(`${V1}/generations/${generationId}/transcript-exports`, {
          format: 'DOCX',
          issueDate: '2098-08-01',
        })
        .expect(202)
    ).body;
    expect(
      (
        await admin
          .post(`${V1}/generations/${generationId}/transcript-exports`, { format: 'DOCX' })
          .expect(409)
      ).body.error.code,
    ).toBe('EXPORT_RUNNING');
    expect(
      (await admin.get(`${V1}/generations/${generationId}/transcript/check`).expect(200)).body
        .running,
    ).toMatchObject({
      id,
      status: 'QUEUED',
    });
    expect(
      (await admin.get(`${V1}/transcript-exports/${id}/download`).expect(409)).body.error.code,
    ).toBe('EXPORT_NOT_READY');

    // What the worker runs (apps/worker/src/transcripts/transcripts.processor.ts).
    const logs: string[] = [];
    const outcome = await runGenerationExport(ctx.prisma as unknown as ExportDb, id, fakePdf, {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(m),
    });
    expect(outcome).toMatchObject({ status: 'SUCCEEDED', exported: 2, skipped: 3 });
    for (const secret of ['Dara', 'DARA', 'EXAMPLE', 'Sok'])
      expect(logs.join('\n')).not.toContain(secret);

    const view = (await admin.get(`${V1}/transcript-exports/${id}`).expect(200)).body;
    expect(view).toMatchObject({
      status: 'SUCCEEDED',
      progressCurrent: 5,
      progressTotal: 5,
      exported: 2,
      skipped: 3,
    });
    expect(view.expiresAt).not.toBeNull();

    const zipRes = await admin
      .get(`${V1}/transcript-exports/${id}/download`)
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect(zipRes.headers['content-type']).toBe('application/zip');
    expect(zipRes.headers['cache-control']).toBe('no-store');
    const zip = await JSZip.loadAsync(zipRes.body as Buffer);
    expect(Object.keys(zip.files).toSorted()).toEqual([
      'README.txt',
      'TRX-001_EXAMPLE_DARA.docx',
      'TRX-002_TESTING_SOK.docx',
    ]);
    const readme = await zip.file('README.txt')!.async('string');
    expect(readme).toContain('TRX-003\tNAME_NOT_SPLIT');
    expect(readme).toContain('TRX-004\tWITHDRAWN');
    expect(readme).toContain('TRX-005\tDROPPED_OUT');
    for (const name of ['Mony', 'MONY', 'Vanna', 'Unsplit', 'UNSPLIT'])
      expect(readme).not.toContain(name);

    const audits = await ctx.prisma.auditLog.findMany({
      where: {
        action: {
          in: ['transcript.exported', 'transcript.export_downloaded', 'transcript.export_queued'],
        },
      },
    });
    expect(audits.map((a) => a.action).toSorted()).toEqual([
      'transcript.export_downloaded',
      'transcript.export_queued',
      'transcript.exported',
    ]);

    await ctx.prisma.transcriptExport.update({
      where: { id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(
      (await admin.get(`${V1}/transcript-exports/${id}/download`).expect(410)).body.error.code,
    ).toBe('EXPORT_EXPIRED');
    await admin.get(`${V1}/transcript-exports/${randomUUID()}`).expect(404);
  });

  it('maps a failed single conversion to 502 PDF_CONVERSION_FAILED', async () => {
    fakePdf.failAt = 1;
    expect(
      (
        await admin
          .post(`${V1}/students/${students['TRX-001']}/transcript`, { format: 'PDF' })
          .expect(502)
      ).body.error.code,
    ).toBe('PDF_CONVERSION_FAILED');
    fakePdf.failAt = 0;
  });

  it('fails the whole generation export when one conversion fails (student code only)', async () => {
    const { id } = (
      await admin
        .post(`${V1}/generations/${generationId}/transcript-exports`, { format: 'PDF' })
        .expect(202)
    ).body;
    fakePdf.failAt = 2; // the second exportable student, TRX-002
    const logs: string[] = [];
    const outcome = await runGenerationExport(ctx.prisma as unknown as ExportDb, id, fakePdf, {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(m),
    });
    fakePdf.failAt = 0;
    expect(outcome).toEqual({ status: 'FAILED', failureCode: 'PDF_CONVERSION_FAILED' });
    const view = (await admin.get(`${V1}/transcript-exports/${id}`).expect(200)).body;
    expect(view).toMatchObject({
      status: 'FAILED',
      failureCode: 'PDF_CONVERSION_FAILED',
      failureMessage: 'Student TRX-002',
      zipSize: null,
    });
    expect(logs.join('\n')).toContain('TRX-002');
    for (const name of ['Sok', 'SOK', 'Testing', 'TESTING']) {
      expect(`${logs.join('\n')} ${view.failureMessage}`).not.toContain(name);
    }
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'transcript.export_failed' },
    });
    expect(audit.metadata).toMatchObject({
      failureCode: 'PDF_CONVERSION_FAILED',
      studentCode: 'TRX-002',
    });
    await admin.get(`${V1}/transcript-exports/${id}/download`).expect(409);
  });

  it('a stale run is swept as INTERRUPTED and its late writes never flip it to SUCCEEDED', async () => {
    const { id } = (
      await admin
        .post(`${V1}/generations/${generationId}/transcript-exports`, { format: 'PDF' })
        .expect(202)
    ).body;
    // While the worker converts the first student, the sweep (an hour later) finds it stale.
    let swept = 0;
    fakePdf.before = async () => {
      if (swept) return;
      swept = (
        await sweepTranscriptExports(
          ctx.prisma,
          TRANSCRIPT_LEASE_MS,
          new Date(Date.now() + TRANSCRIPT_LEASE_MS + 60_000),
        )
      ).interrupted;
    };
    const outcome = await runGenerationExport(
      ctx.prisma as unknown as ExportDb,
      id,
      fakePdf,
      quiet,
    );
    fakePdf.before = null;
    expect(swept).toBe(1);
    expect(outcome).toEqual({ status: 'ABANDONED' });
    const row = await ctx.prisma.transcriptExport.findUniqueOrThrow({ where: { id } });
    expect({ status: row.status, failureCode: row.failureCode, zip: row.zip }).toEqual({
      status: 'FAILED',
      failureCode: 'INTERRUPTED',
      zip: null,
    });
    // A fresh run is not stale: the sweep leaves it alone.
    const second = (
      await admin
        .post(`${V1}/generations/${generationId}/transcript-exports`, { format: 'DOCX' })
        .expect(202)
    ).body.id;
    await ctx.prisma.transcriptExport.update({
      where: { id: second },
      data: { status: 'RUNNING', startedAt: new Date(), heartbeatAt: new Date() },
    });
    expect((await sweepTranscriptExports(ctx.prisma)).interrupted).toBe(0);
  });

  it('fails a PDF generation export when LibreOffice is unavailable', async () => {
    const { id } = (
      await admin
        .post(`${V1}/generations/${generationId}/transcript-exports`, { format: 'PDF' })
        .expect(202)
    ).body;
    fakePdf.up = false;
    const outcome = await runGenerationExport(ctx.prisma as unknown as ExportDb, id, fakePdf, {
      info: () => undefined,
      warn: () => undefined,
    });
    expect(outcome).toEqual({ status: 'FAILED', failureCode: 'PDF_UNAVAILABLE' });
    expect((await admin.get(`${V1}/transcript-exports/${id}`).expect(200)).body).toMatchObject({
      status: 'FAILED',
      failureCode: 'PDF_UNAVAILABLE',
    });
    // Up front, too.
    expect(
      (
        await admin
          .post(`${V1}/generations/${generationId}/transcript-exports`, { format: 'PDF' })
          .expect(503)
      ).body.error.code,
    ).toBe('PDF_UNAVAILABLE');
  });
});
