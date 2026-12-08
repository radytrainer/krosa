/* oxlint-disable unicorn/consistent-function-scoping -- the suites' helpers use their test app */
import { schoolToday } from '@ssrs/shared';
import {
  InMemorySheetsReader,
  TERM_FIXTURE_SPREADSHEET_ID,
  termWorkbookFixture,
} from '@ssrs/sheets/testing';
import { runSourceSync } from '@ssrs/sync';
import { runGenerationExport, type ExportDb } from '@ssrs/transcript';
import JSZip from 'jszip';
import request from 'supertest';
import { testAdminPassword, testStudentPassword } from '../support/credentials.js';
import {
  api,
  createTestApp,
  login,
  resetState,
  seedUser,
  WEB_ORIGIN,
  type TestContext,
} from '../support/test-app.js';

/**
 * QA: generation lifecycle (brief §4 and the later approved changes). Graduated read-only matrix,
 * allowed routes, transcripts identical for Active and Graduated, Phnom Penh end-date edge,
 * edit code on Archived, delete-generation and delete-student extras. Made-up IDs and names only.
 */
const ADMIN = { username: 'admin', password: testAdminPassword() };
const V1 = '/api/v1/admin';
const ID = TERM_FIXTURE_SPREADSHEET_ID;
const OTHER_ID = '1QaOtherTermWorkbook000000000000000000000';
const urlFor = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit#gid=0`;

const DAY = 86_400_000;
const today = () => schoolToday(new Date());
const yesterday = () => schoolToday(new Date(Date.now() - DAY));

function binary(res: request.Response, cb: (err: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}
const fakePdf = {
  available: () => Promise.resolve(true),
  convert: () => Promise.resolve(Buffer.from('%PDF-1.7 fake')),
};

interface Column {
  columnIndex: number | null;
  missingFromSheet?: boolean;
  headerLabel: string;
  role: string;
  proposedName: string | null;
  proposedWeight: string | null;
}
interface Tab {
  id: string;
  tabName: string;
  columns: Column[];
}
function confirmBody(tab: Tab, subjectName: string) {
  return {
    subjectName,
    columns: tab.columns
      .filter((c) => !c.missingFromSheet)
      .map((c) => ({
        columnIndex: c.columnIndex,
        role: c.role,
        ...(c.role === 'CRITERION'
          ? { name: c.proposedName ?? c.headerLabel, weight: c.proposedWeight ?? undefined }
          : {}),
      })),
  };
}

describe('generation lifecycle (QA)', () => {
  let ctx: TestContext;
  let reader: InMemorySheetsReader;
  let admin: ReturnType<typeof api>;
  let adminId: string;

  beforeAll(async () => {
    reader = new InMemorySheetsReader(new Map(), 'qa-sync@example-project.iam.gserviceaccount.com');
    ctx = await createTestApp({
      sheetsReader: reader,
      pdfConverter: fakePdf,
      env: { TELEGRAM_BOT_USERNAME: 'qa_example_bot' },
    });
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetState(ctx);
    reader.set(ID, termWorkbookFixture()).set(OTHER_ID, termWorkbookFixture());
    adminId = (await seedUser(ctx, { ...ADMIN, role: 'ADMIN' })).id;
    admin = api(await login(ctx, ADMIN.username, ADMIN.password));
  });

  async function createGeneration(code: string, extra: object = {}) {
    const id = (
      await admin
        .post(`${V1}/generations`, { code, name: `Gen ${code}`, startDate: '2026-11-02', ...extra })
        .expect(201)
    ).body.id as string;
    const terms = (await admin.get(`${V1}/generations/${id}/terms`).expect(200)).body as {
      id: string;
      number: number;
    }[];
    return { id, termIds: Object.fromEntries(terms.map((t) => [t.number, t.id])) };
  }
  const setEndDate = (generationId: string, endDate: string | null) =>
    ctx.prisma.generation.update({
      where: { id: generationId },
      data: { endDate: endDate === null ? null : new Date(`${endDate}T00:00:00Z`) },
    });
  const codeOf = (res: request.Response) => res.body?.error?.code as string | undefined;

  describe('Graduated: end date in Phnom Penh time', () => {
    it('end date today is Active, yesterday is Graduated (via the API)', async () => {
      const g = await createGeneration('GEN2027');
      const t = await admin.patch(`${V1}/generations/${g.id}`, { endDate: today() }).expect(200);
      expect(t.body.status).toBe('ACTIVE');
      const y = await admin
        .patch(`${V1}/generations/${g.id}`, { endDate: yesterday() })
        .expect(200);
      expect(y.body.status).toBe('GRADUATED');
      // No end date: Active, flagged.
      await setEndDate(g.id, null);
      const none = await admin.get(`${V1}/generations/${g.id}`).expect(200);
      expect(none.body).toMatchObject({ status: 'ACTIVE', endDateMissing: true });
    });
  });

  describe('Graduated: every blocked write route answers 409 GENERATION_GRADUATED', () => {
    it('refuses all blocked writes and hides the generation from sync targets', async () => {
      const g = await createGeneration('GEN2027');
      const term1 = g.termIds[1]!;
      const term2 = g.termIds[2]!;
      // Active: connect Term 1, detect, confirm Logic, preview, sync, release.
      const source = (
        await admin
          .post(`${V1}/terms/${term1}/sources`, { url: urlFor(ID), label: 'Term 1 scores' })
          .expect(201)
      ).body as { id: string };
      await admin.post(`${V1}/sources/${source.id}/detect`).expect(200);
      const tabs = (await admin.get(`${V1}/sources/${source.id}/mappings`).expect(200))
        .body as Tab[];
      const logic = tabs.find((t) => t.tabName === 'Logic')!;
      await admin
        .post(`${V1}/sources/${source.id}/mappings/${logic.id}/confirm`, confirmBody(logic, 'Logic'))
        .expect(200);
      const { jobId } = (
        await admin.post(`${V1}/sync`, { scope: 'SOURCE', sourceId: source.id }).expect(202)
      ).body;
      await runSourceSync({ prisma: ctx.prisma, reader }, jobId, { attempt: 1, maxAttempts: 1 });
      const preview = (await admin.post(`${V1}/sources/${source.id}/preview`).expect(201)).body as {
        id: string;
      };
      const pending = await ctx.prisma.googleSheetSource.create({
        data: {
          generationId: g.id,
          termId: term2,
          spreadsheetId: OTHER_ID,
          label: 'Pending T2',
          status: 'PENDING',
          createdById: adminId,
        },
      });
      const student = await ctx.prisma.student.findFirstOrThrow({ where: { generationId: g.id } });
      const openSwitch = await ctx.prisma.studentTermIssue.create({
        data: {
          termId: term1,
          studentId: student.id,
          studentCode: student.studentCode,
          kind: 'PROGRAM_SWITCH',
          detail: { from: 'SNA', to: 'WEP', class: 'A' },
        },
      });
      const approved = await ctx.prisma.studentTermIssue.create({
        data: {
          termId: term2,
          studentId: student.id,
          studentCode: student.studentCode,
          kind: 'PROGRAM_SWITCH',
          detail: { from: 'SNA', to: 'WEP', previous: { program: 'SNA', class: 'A' } },
          resolvedAt: new Date(),
          resolution: 'APPROVED',
        },
      });
      await ctx.prisma.generationChat.create({
        data: {
          generationId: g.id,
          chatId: '-100123456789',
          linkedAt: new Date(),
          verifiedAt: new Date(),
          enabled: false,
        },
      });
      const offering = await ctx.prisma.courseOffering.findFirstOrThrow({
        where: { generationId: g.id },
      });

      // Graduate.
      await setEndDate(g.id, yesterday());
      expect((await admin.get(`${V1}/generations/${g.id}`).expect(200)).body.status).toBe(
        'GRADUATED',
      );

      const blocked: [string, () => request.Test][] = [
        ['term release', () => admin.post(`${V1}/terms/${term1}/release`, { visible: true })],
        ['term hide', () => admin.post(`${V1}/terms/${term1}/release`, { visible: false })],
        ['term PATCH', () => admin.patch(`${V1}/terms/${term1}`, { name: 'T1 renamed' })],
        [
          'sheet connect',
          () =>
            admin.post(`${V1}/terms/${term2}/sources`, { url: urlFor(OTHER_ID), label: 'Conn' }),
        ],
        [
          'sheet check',
          () => admin.post(`${V1}/terms/${term2}/sources/check`, { url: urlFor(OTHER_ID) }),
        ],
        [
          'sheet change',
          () =>
            admin.post(`${V1}/terms/${term1}/sources/change`, {
              url: urlFor(OTHER_ID),
              label: 'Change',
            }),
        ],
        ['sheet discard', () => admin.post(`${V1}/sources/${pending.id}/discard`)],
        ['source PATCH label', () => admin.patch(`${V1}/sources/${source.id}`, { label: 'X' })],
        [
          'source PATCH disable',
          () => admin.patch(`${V1}/sources/${source.id}`, { status: 'DISABLED' }),
        ],
        [
          'source release',
          () => admin.post(`${V1}/sources/release`, { sourceIds: [source.id], visible: true }),
        ],
        [
          'tab confirm',
          () =>
            admin.post(
              `${V1}/sources/${source.id}/mappings/${logic.id}/confirm`,
              confirmBody(logic, 'Logic'),
            ),
        ],
        ['tab ignore', () => admin.post(`${V1}/sources/${source.id}/mappings/${logic.id}/ignore`)],
        ['tab reopen', () => admin.post(`${V1}/sources/${source.id}/mappings/${logic.id}/reopen`)],
        ['tab detect', () => admin.post(`${V1}/sources/${source.id}/detect`)],
        ['preview', () => admin.post(`${V1}/sources/${source.id}/preview`)],
        [
          'preview confirm',
          () => admin.post(`${V1}/sources/${source.id}/preview/${preview.id}/confirm`),
        ],
        [
          'class lists',
          () =>
            admin.put(`${V1}/terms/${term1}/classes`, {
              programs: [{ program: 'SNA', classes: ['A'] }],
            }),
        ],
        [
          'term assignment',
          () =>
            admin.put(`${V1}/students/${student.id}/terms/${term1}`, {
              program: 'SNA',
              className: 'A',
            }),
        ],
        ['switch approve', () => admin.post(`${V1}/student-issues/${openSwitch.id}/approve`)],
        ['switch reverse', () => admin.post(`${V1}/student-issues/${approved.id}/reverse`)],
        ['telegram link code', () => admin.post(`${V1}/generations/${g.id}/chat/link-code`)],
        ['telegram enable', () => admin.put(`${V1}/generations/${g.id}/chat`, { enabled: true })],
        ['telegram test', () => admin.post(`${V1}/generations/${g.id}/chat/test`)],
        ['telegram term notice', () => admin.post(`${V1}/terms/${term1}/notice`)],
        ['sync SOURCE', () => admin.post(`${V1}/sync`, { scope: 'SOURCE', sourceId: source.id })],
        [
          'sync GENERATION',
          () => admin.post(`${V1}/sync`, { scope: 'GENERATION', generationId: g.id }),
        ],
        [
          'generation startDate',
          () => admin.patch(`${V1}/generations/${g.id}`, { startDate: '2026-11-03' }),
        ],
        ['edit code', () => admin.patch(`${V1}/generations/${g.id}/code`, { code: 'GEN2027B' })],
      ];
      const results: Record<string, string> = {};
      for (const [name, call] of blocked) {
        const res = await call();
        results[name] = `${res.status} ${codeOf(res) ?? ''}`.trim();
      }
      expect(results).toEqual(
        Object.fromEntries(blocked.map(([name]) => [name, '409 GENERATION_GRADUATED'])),
      );

      // TERM scope sync names no writable sheet.
      const termSync = await admin.post(`${V1}/sync`, {
        scope: 'TERM',
        generationId: g.id,
        termId: term1,
      });
      expect(termSync.status).toBeGreaterThanOrEqual(400);

      // Nothing changed.
      expect(
        await ctx.prisma.googleSheetSource.findUniqueOrThrow({ where: { id: source.id } }),
      ).toMatchObject({ label: 'Term 1 scores', status: 'ACTIVE' });
      expect(
        await ctx.prisma.googleSheetSource.count({ where: { id: pending.id, status: 'PENDING' } }),
      ).toBe(1);
      expect(
        await ctx.prisma.studentTermIssue.findUniqueOrThrow({ where: { id: openSwitch.id } }),
      ).toMatchObject({ resolvedAt: null });
      expect(await ctx.prisma.chatLinkCode.count()).toBe(0);
      expect(
        (await ctx.prisma.courseOffering.findUniqueOrThrow({ where: { id: offering.id } }))
          .visibility,
      ).toBe(offering.visibility);

      // Hidden from sync targets and term workbooks.
      const targets = (await admin.get(`${V1}/sync/targets`).expect(200)).body as { id: string }[];
      expect(targets.map((x) => x.id)).not.toContain(g.id);
      const workbooks = (await admin.get(`${V1}/term-workbooks`).expect(200)).body as {
        term: { id: string };
      }[];
      expect(workbooks.map((w) => w.term.id)).not.toContain(term1);
      // An ALL-scope sync does not include it.
      const all = await admin.post(`${V1}/sync`, { scope: 'ALL', termNumber: 1 });
      expect(await ctx.prisma.syncJob.count({ where: { sourceId: source.id } })).toBe(1);
      expect([202, 409, 422]).toContain(all.status);

      // Allowed on Graduated: Telegram disable and unlink.
      await admin.put(`${V1}/generations/${g.id}/chat`, { enabled: false }).expect(200);
      await admin.delete(`${V1}/generations/${g.id}/chat`).expect(200);

      // Moving the end date forward re-activates: the same route now works.
      await admin.patch(`${V1}/generations/${g.id}`, { endDate: today() }).expect(200);
      await admin.patch(`${V1}/sources/${source.id}`, { label: 'Renamed' }).expect(200);
    });
  });

  describe('Graduated: allowed routes', () => {
    it('study status, transcript settings, offering transcript details and student name work', async () => {
      const g = await createGeneration('GEN2027', { endDate: '2026-12-31' });
      const course = await ctx.prisma.course.create({ data: { code: 'QAG1', name: 'QAG1' } });
      const offering = await ctx.prisma.courseOffering.create({
        data: {
          termId: g.termIds[1]!,
          generationId: g.id,
          courseId: course.id,
          externalKey: 'QAG1',
          title: 'QAG1',
        },
      });
      const user = await ctx.prisma.user.create({
        data: {
          username: 'qa-grad-001',
          role: 'STUDENT',
          status: 'ACTIVE',
          passwordHash: await ctx.passwords.hash(testStudentPassword()),
        },
      });
      const student = await ctx.prisma.student.create({
        data: {
          studentCode: 'QA-GRAD-001',
          userId: user.id,
          generationId: g.id,
          fullName: 'Invented Person',
        },
      });
      await setEndDate(g.id, yesterday());

      await admin
        .patch(`${V1}/students/${student.id}/study-status`, {
          status: 'WITHDRAWN',
          date: '2026-11-30',
          reason: 'Invented reason',
        })
        .expect(200);
      await admin.put(`${V1}/transcript-settings`, { place: 'Phnom Penh' }).expect(200);
      await admin.patch(`${V1}/offerings/${offering.id}/transcript`, { credits: '2.0' }).expect(200);
      await admin
        .patch(`${V1}/students/${student.id}/name`, { fullName: 'Corrected Invented' })
        .expect(200);
      await admin
        .patch(`${V1}/generations/${g.id}`, { name: 'Renamed', batchNumber: 7 })
        .expect(200);
    });
  });

  describe('Graduated: students and transcripts', () => {
    /** Two invented students, 5 terms, one subject per term with a published scheme and marks. */
    async function seedFiveTerms() {
      const g = await createGeneration('GEN2027', { endDate: today() });
      await admin.patch(`${V1}/generations/${g.id}`, { batchNumber: 9 }).expect(200);
      const password = testStudentPassword();
      const students: { id: string; code: string }[] = [];
      for (const [i, code] of ['QA-T-001', 'QA-T-002'].entries()) {
        const user = await ctx.prisma.user.create({
          data: {
            username: code.toLowerCase(),
            role: 'STUDENT',
            status: 'ACTIVE',
            passwordHash: await ctx.passwords.hash(password),
          },
        });
        const s = await ctx.prisma.student.create({
          data: {
            studentCode: code,
            userId: user.id,
            generationId: g.id,
            fullName: `Invented${i} Person${i}`,
            firstName: `Invented${i}`,
            lastName: `Person${i}`,
          },
        });
        students.push({ id: s.id, code });
      }
      for (const n of [1, 2, 3, 4, 5]) {
        const key = `QAT${n}`;
        const course = await ctx.prisma.course.create({ data: { code: key, name: key } });
        const o = await ctx.prisma.courseOffering.create({
          data: {
            termId: g.termIds[n]!,
            generationId: g.id,
            courseId: course.id,
            externalKey: key,
            title: `Subject ${n}`,
            credits: 2,
            visibility: 'HIDDEN',
          },
        });
        const crit = await ctx.prisma.assessmentCriterion.create({
          data: { offeringId: o.id, key: 'FIN', name: 'Final', displayOrder: 1 },
        });
        const scheme = await ctx.prisma.gradingScheme.create({
          data: { offeringId: o.id, version: 1, origin: 'ADMIN', totalWeight: 100 },
        });
        await ctx.prisma.gradingSchemeItem.create({
          data: {
            schemeId: scheme.id,
            offeringId: o.id,
            criterionId: crit.id,
            maxMark: 100,
            weight: 100,
          },
        });
        await ctx.prisma.gradingScheme.update({
          where: { id: scheme.id },
          data: { status: 'PUBLISHED', publishedAt: new Date() },
        });
        for (const [i, s] of students.entries()) {
          const e = await ctx.prisma.enrollment.create({
            data: { studentId: s.id, offeringId: o.id, teacherComment: `Comment ${n}.${i}` },
          });
          await ctx.prisma.assessmentScore.create({
            data: {
              enrollmentId: e.id,
              offeringId: o.id,
              criterionId: crit.id,
              status: 'RECORDED',
              mark: 60 + n * 5 + i,
            },
          });
        }
        await admin.post(`${V1}/terms/${g.termIds[n]}/release`, { visible: true }).expect(200);
      }
      return { g, students, password };
    }

    async function transcriptXml(studentId: string) {
      const res = await admin
        .post(`${V1}/students/${studentId}/transcript`, { format: 'DOCX', issueDate: '2026-12-01' })
        .buffer(true)
        .parse(binary)
        .expect(200);
      return (await JSZip.loadAsync(res.body as Buffer)).file('word/document.xml')!.async('string');
    }
    async function generationZip(generationId: string) {
      const { id } = (
        await admin
          .post(`${V1}/generations/${generationId}/transcript-exports`, {
            format: 'DOCX',
            issueDate: '2026-12-01',
          })
          .expect(202)
      ).body;
      const quiet = { info: () => undefined, warn: () => undefined };
      const outcome = await runGenerationExport(ctx.prisma as unknown as ExportDb, id, fakePdf, quiet);
      expect(outcome.status).toBe('SUCCEEDED');
      const res = await admin
        .get(`${V1}/transcript-exports/${id}/download`)
        .buffer(true)
        .parse(binary)
        .expect(200);
      const zip = await JSZip.loadAsync(res.body as Buffer);
      const files = Object.keys(zip.files).toSorted();
      const docs: Record<string, string> = {};
      for (const f of files) {
        if (f.endsWith('.docx')) {
          const inner = await JSZip.loadAsync(await zip.file(f)!.async('uint8array'));
          docs[f] = await inner.file('word/document.xml')!.async('string');
        } else docs[f] = await zip.file(f)!.async('string');
      }
      return { files, docs };
    }

    it('transcripts are identical for Active and Graduated (individual + ZIP, 5 terms)', async () => {
      const { g, students } = await seedFiveTerms();
      expect((await admin.get(`${V1}/generations/${g.id}`).expect(200)).body.status).toBe('ACTIVE');
      const activeXml = await Promise.all(students.map((s) => transcriptXml(s.id)));
      const activeZip = await generationZip(g.id);
      for (const n of [1, 2, 3, 4, 5]) expect(activeXml[0]).toContain(`Subject ${n}`);

      // Graduated with the same end-date year: only the lifecycle differs.
      const end = yesterday();
      if (end.slice(0, 4) !== today().slice(0, 4)) return; // 1 January: years differ, skip
      await admin.patch(`${V1}/generations/${g.id}`, { endDate: end }).expect(200);
      expect((await admin.get(`${V1}/generations/${g.id}`).expect(200)).body.status).toBe(
        'GRADUATED',
      );
      const gradXml = await Promise.all(students.map((s) => transcriptXml(s.id)));
      const gradZip = await generationZip(g.id);
      expect(gradXml).toEqual(activeXml);
      expect(gradZip.files).toEqual(activeZip.files);
      expect(gradZip.files.filter((f) => f.endsWith('.docx'))).toHaveLength(2);
      expect(gradZip.docs).toEqual(activeZip.docs);
    });

    it('students of a Graduated generation sign in and see their released results', async () => {
      const { g, students, password } = await seedFiveTerms();
      await setEndDate(g.id, yesterday());
      const s = api(await login(ctx, students[0]!.code.toLowerCase(), password));
      const res = await s.get('/api/v1/student/me/results').expect(200);
      const text = JSON.stringify(res.body);
      for (const n of [1, 2, 3, 4, 5]) expect(text).toContain(`Subject ${n}`);
      // Never another student's comment.
      expect(text).not.toContain('Comment 1.1');
      expect(text).toContain('Comment 1.0');
    });
  });

  describe('Edit code on Archived', () => {
    it('is refused with GENERATION_ARCHIVED (check and save)', async () => {
      const g = await createGeneration('GEN2027');
      await admin.post(`${V1}/generations/${g.id}/archive`).expect(200);
      const save = await admin.patch(`${V1}/generations/${g.id}/code`, { code: 'GEN2027B' });
      expect(save.status).toBe(409);
      expect(codeOf(save)).toBe('GENERATION_ARCHIVED');
      const check = await admin.get(`${V1}/generations/${g.id}/code-change?code=GEN2027B`);
      expect(check.status).toBe(409);
      expect(codeOf(check)).toBe('GENERATION_ARCHIVED');
      expect((await ctx.prisma.generation.findUniqueOrThrow({ where: { id: g.id } })).code).toBe(
        'GEN2027',
      );
    });
  });

  describe('Delete a generation: extras', () => {
    async function studentIn(generationId: string, code: string) {
      const user = await ctx.prisma.user.create({
        data: {
          username: code.toLowerCase(),
          role: 'STUDENT',
          status: 'ACTIVE',
          passwordHash: await ctx.passwords.hash(testStudentPassword()),
        },
      });
      return ctx.prisma.student.create({
        data: { studentCode: code, userId: user.id, generationId, fullName: `Invented ${code}` },
      });
    }
    const loginStatus = async (username: string) =>
      (
        await request(ctx.app.getHttpServer())
          .post('/api/v1/auth/login')
          .set('Origin', WEB_ORIGIN)
          .send({ identifier: username, password: testStudentPassword() })
      ).status;

    it('a RUNNING export refuses; CROSS_GENERATION_DATA refuses; deleted students cannot sign in', async () => {
      const a = await createGeneration('GENQA1');
      const b = await createGeneration('GENQA2');
      const sa = await studentIn(a.id, 'QA-A-001');
      const sb = await studentIn(b.id, 'QA-B-001');
      expect(await loginStatus('qa-a-001')).toBe(200);
      await admin.post(`${V1}/generations/${a.id}/archive`).expect(200);
      const del = () =>
        admin
          .delete(`${V1}/generations/${a.id}`)
          .send({ confirmCode: 'GENQA1', password: ADMIN.password });

      const exp = await ctx.prisma.transcriptExport.create({
        data: {
          generationId: a.id,
          format: 'DOCX',
          issueDate: new Date('2026-12-01'),
          status: 'RUNNING',
        },
      });
      const running = await del();
      expect(running.status).toBe(409);
      expect(codeOf(running)).toBe('GENERATION_BUSY');
      await ctx.prisma.transcriptExport.update({
        where: { id: exp.id },
        data: { status: 'FAILED', finishedAt: new Date() },
      });

      const cls = await ctx.prisma.termClass.findFirstOrThrow({ where: { termId: b.termIds[1] } });
      const cross = await ctx.prisma.studentTerm.create({
        data: {
          studentId: sa.id,
          generationId: a.id,
          termId: b.termIds[1]!,
          programId: cls.programId,
          classId: cls.id,
        },
      });
      const shared = await del();
      expect(shared.status).toBe(409);
      expect(codeOf(shared)).toBe('CROSS_GENERATION_DATA');
      expect(await ctx.prisma.generation.count({ where: { id: a.id } })).toBe(1);
      await ctx.prisma.studentTerm.delete({ where: { id: cross.id } });

      const bBefore = JSON.stringify(
        await ctx.prisma.student.findMany({ where: { generationId: b.id }, orderBy: { id: 'asc' } }),
      );
      const ok = await del();
      expect(ok.status).toBe(200);
      expect(await loginStatus('qa-a-001')).toBe(401);
      expect(await loginStatus('qa-b-001')).toBe(200);
      expect(
        JSON.stringify(
          await ctx.prisma.student.findMany({
            where: { generationId: b.id },
            orderBy: { id: 'asc' },
          }),
        ),
      ).toBe(bBefore);
      expect(await ctx.prisma.student.count({ where: { id: sb.id } })).toBe(1);
    });
  });

  describe('Delete a student: lifecycle', () => {
    async function unusedStudent(generationId: string, code: string) {
      const user = await ctx.prisma.user.create({
        data: {
          username: code.toLowerCase(),
          role: 'STUDENT',
          status: 'ACTIVE',
          mustChangePassword: true,
          passwordHash: await ctx.passwords.hash(testStudentPassword()),
        },
      });
      return ctx.prisma.student.create({
        data: { studentCode: code, userId: user.id, generationId, fullName: `Invented ${code}` },
      });
    }

    it('allowed on Graduated, refused on Archived', async () => {
      const g = await createGeneration('GEN2027');
      const s1 = await unusedStudent(g.id, 'QA-D-001');
      const s2 = await unusedStudent(g.id, 'QA-D-002');
      await setEndDate(g.id, yesterday());
      const check = await admin.get(`${V1}/students/${s1.id}/deletion-check`).expect(200);
      expect(check.body).toMatchObject({ allowed: true, reason: null });
      await admin
        .delete(`${V1}/students/${s1.id}`)
        .send({ confirmStudentId: 'QA-D-001' })
        .expect(200);
      expect(await ctx.prisma.student.count({ where: { id: s1.id } })).toBe(0);

      await admin.post(`${V1}/generations/${g.id}/archive`).expect(200);
      const archived = await admin
        .delete(`${V1}/students/${s2.id}`)
        .send({ confirmStudentId: 'QA-D-002' });
      expect(archived.status).toBe(409);
      expect(codeOf(archived)).toBe('GENERATION_ARCHIVED');
      expect(await ctx.prisma.student.count({ where: { id: s2.id } })).toBe(1);
    });

    it('a cleared mark in a term with no ACTIVE sheet (only PENDING) is TERM_NO_SHEET', async () => {
      const g = await createGeneration('GEN2027');
      const s = await unusedStudent(g.id, 'QA-D-003');
      const course = await ctx.prisma.course.create({ data: { code: 'QAD3', name: 'QAD3' } });
      const o = await ctx.prisma.courseOffering.create({
        data: {
          termId: g.termIds[3]!,
          generationId: g.id,
          courseId: course.id,
          externalKey: 'QAD3',
          title: 'QAD3',
        },
      });
      const crit = await ctx.prisma.assessmentCriterion.create({
        data: { offeringId: o.id, key: 'Q1', name: 'Q1', displayOrder: 1 },
      });
      const e = await ctx.prisma.enrollment.create({ data: { studentId: s.id, offeringId: o.id } });
      await ctx.prisma.assessmentScore.create({
        data: {
          enrollmentId: e.id,
          offeringId: o.id,
          criterionId: crit.id,
          status: 'CLEARED',
          mark: 0,
        },
      });
      await ctx.prisma.googleSheetSource.create({
        data: {
          generationId: g.id,
          termId: g.termIds[3]!,
          spreadsheetId: OTHER_ID,
          label: 'Pending',
          status: 'PENDING',
          createdById: adminId,
        },
      });
      const res = await admin
        .delete(`${V1}/students/${s.id}`)
        .send({ confirmStudentId: 'QA-D-003' });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'STUDENT_PROTECTED',
        reason: 'TERM_NO_SHEET',
        termNumber: 3,
        message:
          'This student has data in Term 3, which has no connected sheet. Connect the correct sheet and sync, or use the Withdrawn status.',
      });
    });
  });
});
