/* eslint-disable -- QA suite: uses expect messages, console evidence and supertest .expect() */
import { termWorkbookFixture } from '@ssrs/sheets/testing';
import type { FollowupBoard, FollowupCard, FollowupComment } from '@ssrs/shared';
import request, { type Response } from 'supertest';
import {
  accountAdmin,
  api,
  insertSession,
  seedUser,
  WEB_ORIGIN,
  type LoggedIn,
  type SeedUserOptions,
} from '../support/test-app.js';
import { textDoc } from '../support/comment-doc.js';
import {
  ADMIN_V1,
  call,
  createHarness,
  liveRoutes,
  localFiles,
  seedPhoto,
  SHEET_A,
  type Api,
  type Harness,
} from './support.js';

/**
 * QA: Follow-up boards and cards (decisions.md FC1-FC10, SF7, RO9, RO10, RO12) beyond the builders'
 * specs: what a Trainer may view and is refused (RO12), refusals leave no trace, Admin and student on every follow-up route
 * with real ids, no hint in the Admin's responses, a Trainer's student sync followed to the end,
 * invalid input. The API log: followup-log-qa.integration-spec.ts. Invented texts only.
 */
const URL = `${ADMIN_V1}/followup`;
const S1 = 'PNC2027-001';
const S2 = 'PNC2027-002';
const REASON = 'Zq-qa-reason-51c2';
const COMMENT = 'Zq-qa-comment-88de';
const LABEL = 'Zq-qa-label-30f7';
const ZERO = '00000000-0000-4000-8000-000000000000';

const codeOf = (r: Response) => [r.status, (r.body as { error?: { code?: string } }).error?.code];

/** A staff account, signed in without a password. */
async function staff(h: Harness, username: string, staffRole: SeedUserOptions['staffRole']) {
  const user = await seedUser(h.ctx, {
    username,
    password: '',
    passwordHash: 'unused',
    role: 'STAFF',
    staffRole,
  });
  const session = await insertSession(h.ctx, user.id);
  return { id: user.id, session, as: api(session) };
}
const studentId = async (h: Harness, studentCode: string) =>
  (await h.ctx.prisma.student.findUniqueOrThrow({ where: { studentCode } })).id;

describe('QA follow-up cards', () => {
  let h: Harness;
  let trainer: Awaited<ReturnType<typeof staff>>;
  let coordinator: Awaited<ReturnType<typeof staff>>;
  let s1: string;
  let s2: string;
  let card: FollowupCard;
  let comment: FollowupComment;
  let photo: string;
  let label: string;
  let files: Awaited<ReturnType<typeof localFiles>>;

  /** Everything a refused call could have written. */
  const state = async () => {
    const p = h.ctx.prisma;
    return JSON.stringify([
      await p.followupCard.findMany({ orderBy: { id: 'asc' } }),
      await p.followupComment.findMany({ orderBy: { id: 'asc' } }),
      await p.followupCommentVersion.count(),
      await p.followupLabel.findMany({ orderBy: { id: 'asc' } }),
      await p.followupCardLabel.findMany({ orderBy: { cardId: 'asc' } }),
      await p.followupAttachment.findMany({ orderBy: { id: 'asc' } }),
      await p.followupCardEvent.count(),
      await p.auditLog.count({ where: { action: { startsWith: 'followup.' } } }),
      await p.syncJob.count(),
    ]);
  };

  beforeAll(async () => {
    files = await localFiles();
    h = await createHarness({ env: files.env });
  });
  afterAll(async () => {
    await h.close();
    await files.remove();
  });
  beforeEach(async () => {
    await h.reset();
    await h.importSheet(undefined, { release: false });
    trainer = await staff(h, 'q-trainer', 'TRAINER');
    coordinator = await staff(h, 'q-coordinator', 'COORDINATOR');
    s1 = await studentId(h, S1);
    s2 = await studentId(h, S2);
    card = (
      await trainer.as.post(`${URL}/cards`, { studentId: s1, doc: textDoc(REASON) }).expect(201)
    ).body;
    comment = (await trainer.as.post(`${URL}/cards/${card.id}/comments`, { doc: textDoc(COMMENT) }))
      .body;
    expect(comment.id).toBeTruthy();
    photo = await seedPhoto(h.ctx, card.id, trainer.id);
    label = (await trainer.as.post(`${URL}/labels`, { name: LABEL, color: 'blue' }).expect(201))
      .body.id;
    await trainer.as.put(`${URL}/cards/${card.id}/labels/${label}`).expect(204);
  });

  /** Every live follow-up route with real ids and a valid body. */
  const everyRoute = () => {
    const bodies: Record<string, object> = {
      'post /cards': { studentId: s2, doc: textDoc('x') },
      'patch /cards/:id': { doc: textDoc('x') },
      'post /cards/:id/move': { to: 'MOVED_OUT' },
      'put /cards/:id/tutor': { tutorId: trainer.id },
      'post /cards/:id/comments': { doc: textDoc('x') },
      'patch /comments/:id': { doc: textDoc('x') },
      'post /labels': { name: 'Zq-new', color: 'red' },
    };
    return liveRoutes(h.ctx)
      .filter((r) => r.path.startsWith(`${URL}/`))
      .map(({ method, path }) => ({
        method,
        route: path.slice(URL.length),
        body: bodies[`${method} ${path.slice(URL.length)}`],
        path:
          path
            .replace(':generationId', h.generationId)
            .replace('cards/:id', `cards/${card.id}`)
            .replace('comments/:id', `comments/${comment.id}`)
            .replace('files/:id', `files/${photo}`)
            .replace(':labelId', label)
            .replace('labels/:id', `labels/${label}`)
            .replace('students/:id', `students/${s1}`)
            .replace(':jobId', ZERO) +
          (method === 'delete' && path.endsWith('/labels/:id') ? '?cards=1' : '') +
          (path.endsWith('/students') ? '?q=PNC2027' : '') +
          (method === 'post' && path.endsWith('/files') ? '?kind=FILE' : ''),
      }));
  };
  const send = (session: LoggedIn, method: string, path: string, body?: object) => {
    const req = call(session.agent, method, path)
      .set('Origin', WEB_ORIGIN)
      .set('X-CSRF-Token', session.csrf);
    return method === 'get' ? req : req.send(body ?? {});
  };

  it('FC/FUP-04: a Trainer cannot move, assign or list tutors, on a real card; a Coordinator can', async () => {
    const before = await state();
    for (const res of [
      await trainer.as.post(`${URL}/cards/${card.id}/move`, { to: 'MOVED_OUT' }),
      await trainer.as.put(`${URL}/cards/${card.id}/tutor`, { tutorId: trainer.id }),
      await trainer.as.put(`${URL}/cards/${card.id}/tutor`, { tutorId: null }),
      await trainer.as.get(`${URL}/tutors`),
    ]) {
      expect(codeOf(res)).toEqual([403, 'FORBIDDEN']);
    }
    // No way round through the edit or create body.
    for (const extra of [{ status: 'MOVED_OUT' }, { tutorId: trainer.id }, { createdBy: s1 }]) {
      const patch = await trainer.as.patch(`${URL}/cards/${card.id}`, {
        doc: textDoc('y'),
        ...extra,
      });
      const post = await trainer.as.post(`${URL}/cards`, {
        studentId: s2,
        doc: textDoc('y'),
        ...extra,
      });
      expect([patch.status, post.status], JSON.stringify(extra)).toEqual([400, 400]);
    }
    expect(await state()).toBe(before);

    const c = coordinator.as;
    await c.put(`${URL}/cards/${card.id}/tutor`, { tutorId: trainer.id }).expect(200);
    const moved = await c.post(`${URL}/cards/${card.id}/move`, { to: 'MOVED_OUT' }).expect(200);
    expect(moved.body).toMatchObject({ status: 'MOVED_OUT', tutor: { id: trainer.id } });
    const back = await c.post(`${URL}/cards/${card.id}/move`, { to: 'OPEN' }).expect(200);
    expect(back.body.status).toBe('OPEN');
  });

  it('RO12: a Trainer views the academic pages, unreleased marks included; follow-up stays released only', async () => {
    const offering = await h.ctx.prisma.courseOffering.findFirstOrThrow({
      where: { title: 'Logic' },
    });
    const source = await h.ctx.prisma.googleSheetSource.findFirstOrThrow();
    const job = await h.ctx.prisma.syncJob.findFirstOrThrow();
    const q = `generationId=${h.generationId}&termNumber=1&subjectId=${offering.courseId}`;
    const withLastSync: string[] = [];
    // The same answer as the Manager's, but for the dashboard's jobs and the
    // sheet and job of the last sync.
    for (const path of [
      'dashboard',
      'generations',
      `generations/${h.generationId}`,
      `generations/${h.generationId}/terms`,
      'programs',
      `terms/${h.termId}/classes`,
      `terms/${h.termId}/student-issues`,
      'students',
      `students?q=${S1}`,
      `students/${s1}`,
      `students/${s1}/results`,
      'monitoring/generations',
      `monitoring/terms/${h.generationId}/1/subjects`,
      `monitoring/subjects/summary?${q}`,
      `monitoring/subjects/students?${q}`,
    ]) {
      const manager = await h.admin.get(`${ADMIN_V1}/${path}`).expect(200);
      const res = await trainer.as.get(`${ADMIN_V1}/${path}`);
      expect(res.status, path).toBe(200);
      if (path === 'dashboard') {
        expect(manager.body.recentJobs).not.toEqual([]);
        expect(res.body.recentJobs).toHaveLength(manager.body.recentJobs.length);
        expect(res.text).not.toMatch(/spreadsheetId|requestedBy|studentCode|failureMessage|counts/);
        delete manager.body.recentJobs;
        delete res.body.recentJobs;
      }
      if (manager.body.lastSync) {
        const { lastSyncedAt, jobStatus, errorCount, warningCount } = manager.body.lastSync;
        expect(manager.body.lastSync).toMatchObject({ sourceId: source.id, label: 'Sheet A' });
        expect(manager.body.lastSync.jobId).toEqual(expect.any(String));
        expect(lastSyncedAt).toEqual(expect.any(String));
        expect(res.body.lastSync, path).toEqual({
          sourceId: null,
          label: null,
          spreadsheetTitle: null,
          lastSyncedAt,
          jobId: null,
          jobStatus,
          errorCount,
          warningCount,
        });
        expect(res.text, path).not.toContain(source.id);
        expect(res.headers['cache-control'], path).toContain('no-store');
        // Asked again after the Trainer: the Manager still gets the whole answer.
        expect((await h.admin.get(`${ADMIN_V1}/${path}`)).body, path).toEqual(manager.body);
        withLastSync.push(path.split(/[/?]/)[1]!);
        delete manager.body.lastSync;
        delete res.body.lastSync;
      }
      expect(res.body, path).toEqual(manager.body);
      // Nothing on these pages tells that a follow-up card exists.
      expect(res.text, path).not.toMatch(/follow|cardId|Zq-/i);
    }
    expect(withLastSync).toEqual(['terms', 'subjects']);
    // Nothing is released, and the marks are there.
    expect(await h.ctx.prisma.courseOffering.count({ where: { visibility: 'VISIBLE' } })).toBe(0);
    const results = (await trainer.as.get(`${ADMIN_V1}/students/${s1}/results`)).body;
    const courses = results.terms.flatMap((t: { courses: unknown[] }) => t.courses);
    expect(courses).toContainEqual(
      expect.objectContaining({ title: 'Logic', finalScore: expect.any(String) }),
    );
    const marks = (await trainer.as.get(`${ADMIN_V1}/monitoring/subjects/students?${q}`)).body;
    expect(JSON.stringify(marks.data)).toContain('"mark"');

    // Sheets, syncs, transcripts, accounts and the audit log stay closed.
    for (const path of [
      `students/${s1}/deletion-check`,
      `students/${s1}/transcript/check`,
      `terms/${h.termId}/transcript-subjects`,
      'transcript-settings',
      `generations/${h.generationId}/sources`,
      `generations/${h.generationId}/deletion-preview`,
      `generations/${h.generationId}/chat`,
      `sources/${source.id}`,
      `sources/${source.id}/mappings`,
      `sources/${source.id}/sync-history`,
      'sync',
      `sync/${job.id}`,
      `sync/${job.id}/errors`,
      'audit-logs',
    ]) {
      expect((await h.admin.get(`${ADMIN_V1}/${path}`)).status, `manager ${path}`).toBeLessThan(
        400,
      );
      expect(codeOf(await trainer.as.get(`${ADMIN_V1}/${path}`)), path).toEqual([403, 'FORBIDDEN']);
    }
    // Unreleased subjects and marks appear in nothing the Trainer may read.
    for (const path of [
      `cards/${card.id}`,
      `boards/${h.generationId}`,
      `students/${s1}`,
      `students/${s1}/results`,
      `students?q=${S1}`,
    ]) {
      const res = await trainer.as.get(`${URL}/${path}`).expect(200);
      expect(res.text, path).not.toMatch(/Logic|finalScore|finalGrade|"mark/);
    }
  });

  it('RO12: every write of a Trainer on the viewed pages is refused and changes nothing', async () => {
    const p = h.ctx.prisma;
    const gen = `generations/${h.generationId}`;
    const issue = await p.studentTermIssue.create({
      data: {
        termId: h.termId,
        studentId: s1,
        studentCode: S1,
        kind: 'PROGRAM_SWITCH',
        detail: { from: 'WEP', to: 'SNAC', class: 'A' },
      },
    });
    const { code } = await p.generation.findUniqueOrThrow({ where: { id: h.generationId } });
    const { programs } = (await h.admin.get(`${ADMIN_V1}/terms/${h.termId}/classes`).expect(200))
      .body as { programs: { code: string; classes: { name: string }[] }[] };
    const classes = programs.map((x) => ({
      program: x.code,
      classes: x.classes.map((c) => c.name),
    }));
    /** Route, path and a body for it. */
    const writes: [route: string, path: string, body: object][] = [
      [
        'post generations',
        'generations',
        { code: 'GENQA1', name: 'QA', startDate: '2027-01-05', endDate: '2029-01-05' },
      ],
      ['patch generations/:id', gen, { name: 'Changed' }],
      ['patch generations/:id/code', `${gen}/code`, { code: 'GENQA2' }],
      ['post generations/:id/archive', `${gen}/archive`, {}],
      ['post generations/:id/activate', `${gen}/activate`, {}],
      ['delete generations/:id', gen, { confirmCode: code, password: 'x' }],
      ['post terms/:id/release', `terms/${h.termId}/release`, { visible: true }],
      ['patch terms/:id', `terms/${h.termId}`, { name: 'Changed' }],
      ['put terms/:id/classes', `terms/${h.termId}/classes`, { programs: classes }],
      ['post student-issues/:id/approve', `student-issues/${issue.id}/approve`, {}],
      ['post student-issues/:id/reverse', `student-issues/${issue.id}/reverse`, {}],
      [
        'put students/:id/terms/:termId',
        `students/${s1}/terms/${h.termId}`,
        { program: classes[0]!.program, className: classes[0]!.classes[0] },
      ],
      ['patch students/:id/name', `students/${s1}/name`, { fullName: 'Changed Name' }],
      ['patch students/:id/status', `students/${s1}/status`, { status: 'DISABLED' }],
      [
        'patch students/:id/study-status',
        `students/${s1}/study-status`,
        { status: 'WITHDRAWN', date: '2027-02-01', reason: 'x' },
      ],
      ['post students/:id/reset-password', `students/${s1}/reset-password`, {}],
      ['post students/issue-credentials', 'students/issue-credentials', { studentIds: [s1] }],
      ['delete students/:id', `students/${s1}`, { confirmStudentId: S1 }],
    ];
    // Every write route of these pages is above, but for the student sync the Trainer has and the
    // sheet, notice and transcript-export routes (roles.integration-spec.ts).
    const live = liveRoutes(h.ctx)
      .filter((r) => r.method !== 'get' && r.path.startsWith(`${ADMIN_V1}/`))
      .map((r) => `${r.method} ${r.path.slice(ADMIN_V1.length + 1)}`)
      .filter((r) => /^\w+ (generations|terms|students|student-issues|monitoring)\b/.test(r))
      .filter((r) => !/\/(chat|notice|sources|transcript|sync|sync-preview)\b/.test(r));
    expect(writes.map(([route]) => route).toSorted()).toEqual(live.toSorted());

    const snapshot = async () =>
      JSON.stringify([
        await h.digest(),
        await p.generation.findMany({ orderBy: { id: 'asc' } }),
        await p.term.findMany({ orderBy: { id: 'asc' } }),
        await p.termClass.findMany({ orderBy: { id: 'asc' } }),
        await p.student.findMany({ orderBy: { id: 'asc' } }),
        await p.studentTerm.findMany({ orderBy: { id: 'asc' } }),
        await p.studentTermIssue.findMany({ orderBy: { id: 'asc' } }),
        await p.courseOffering.findMany({ orderBy: { id: 'asc' } }),
        await p.user.findMany({ orderBy: { id: 'asc' } }),
        await p.auditLog.count(),
        await p.syncJob.count(),
      ]);
    const before = await snapshot();
    for (const [route, path, body] of writes) {
      const [method] = route.split(' ') as [string];
      const res = await send(trainer.session, method, `${ADMIN_V1}/${path}`, body);
      expect(codeOf(res), route).toEqual([403, 'FORBIDDEN']);
    }
    expect(await snapshot()).toBe(before);
    // Control: the class list, rename and release go through for a Manager; the rest is not tried.
    await h.admin.put(`${ADMIN_V1}/terms/${h.termId}/classes`, { programs: classes }).expect(200);
    await h.admin
      .patch(`${ADMIN_V1}/students/${s1}/name`, { fullName: 'Changed Name' })
      .expect(200);
    await h.admin.post(`${ADMIN_V1}/terms/${h.termId}/release`, { visible: true }).expect(200);
    expect(await snapshot()).not.toBe(before);
  });

  it('FUP-06: Admin, student and nobody are refused on every follow-up route; nothing changes', async () => {
    const admin = await staff(h, 'q-admin', 'ADMIN');
    await h.admin.post(`${ADMIN_V1}/terms/${h.termId}/release`, { visible: true }).expect(200);
    await h.activate(S1);
    const user = await h.ctx.prisma.user.findUniqueOrThrow({ where: { username: S1 } });
    const student = await insertSession(h.ctx, user.id);
    const routes = everyRoute();
    expect(routes).toHaveLength(30);
    const before = await state();
    for (const r of routes) {
      for (const [who, session] of [
        ['admin', admin.session],
        ['student', student],
      ] as const) {
        const real = await send(session, r.method, r.path, r.body);
        expect([who, r.route, ...codeOf(real)]).toEqual([who, r.route, 403, 'FORBIDDEN']);
        expect(real.text).not.toMatch(/card|follow|Zq-/i);
        // The same words for an id that does not exist: no way to test for a card.
        const none = r.path.replaceAll(
          new RegExp([card.id, comment.id, photo, label, s1].join('|'), 'g'),
          ZERO,
        );
        const unknown = await send(session, r.method, none, r.body);
        const { requestId: _a, ...a } = real.body.error;
        const { requestId: _b, ...b } = unknown.body.error;
        expect(a, `${who} ${r.route}`).toEqual(b);
      }
      const anon = call(request(h.ctx.app.getHttpServer()), r.method, r.path).set(
        'Origin',
        WEB_ORIGIN,
      );
      expect((await (r.method === 'get' ? anon : anon.send(r.body))).status, r.route).toBe(401);
    }
    expect(await state()).toBe(before);
    // The routes are real: a Manager gets through each of them.
    for (const r of routes.filter(
      (x) => x.method === 'get' && !x.route.includes('student-syncs'),
    )) {
      expect((await h.admin.get(r.path)).status, r.route).toBe(200);
    }
  });

  it('FUP-06: nothing the Admin can read changes when a card, comment, tutor and move are added', async () => {
    const admin = await accountAdmin(h.ctx);
    const other = await staff(h, 'q-trainer-2', 'TRAINER');
    const actions = (q: string) => `${ADMIN_V1}/audit-logs?pageSize=100${q}`;
    const read = async () => {
      const out: Record<string, unknown> = {};
      for (const url of [
        `${ADMIN_V1}/users?pageSize=100`,
        `${ADMIN_V1}/student-accounts?pageSize=100`,
        `${ADMIN_V1}/student-accounts?q=${S2}`,
        `${ADMIN_V1}/student-accounts/groups`,
        actions(''),
        actions('&action=followup.'),
        actions('&action=followup.card.created'),
        actions('&entityType=followup_card'),
        actions('&entityType=followup_comment'),
        actions('&entityType=followup_label'),
        actions(`&actorUserId=${other.id}`),
        actions(`&entityId=${s2}`),
      ]) {
        out[url] = (await admin.get(url).expect(200)).body;
      }
      return out;
    };
    const before = await read();
    const added = (
      await other.as.post(`${URL}/cards`, { studentId: s2, doc: textDoc(REASON) }).expect(201)
    ).body as FollowupCard;
    const extra = await other.as
      .post(`${URL}/labels`, { name: 'Zq-extra', color: 'red' })
      .expect(201);
    await other.as.put(`${URL}/cards/${added.id}/labels/${extra.body.id}`).expect(204);
    await h.admin.delete(`${URL}/labels/${extra.body.id}?cards=1`).expect(204);
    await other.as.post(`${URL}/cards/${added.id}/comments`, { doc: textDoc(COMMENT) }).expect(201);
    await h.admin.put(`${URL}/cards/${added.id}/tutor`, { tutorId: other.id }).expect(200);
    await h.admin.post(`${URL}/cards/${added.id}/move`, { to: 'MOVED_OUT' }).expect(200);
    await other.as.get(`${URL}/cards/${added.id}`).expect(200);
    const after = await read();
    expect(after).toEqual(before);
    // The values only: the addresses above name follow-up themselves.
    expect(JSON.stringify(Object.values(after))).not.toMatch(/followup|Zq-/);
    for (const id of [added.id, card.id]) {
      const { body } = await admin.get(actions(`&entityId=${id}`)).expect(200);
      expect(body.meta.total).toBe(0);
    }
    // Taking the tutor's role or account away says nothing about cards either.
    const role = await admin.patch(`${ADMIN_V1}/users/${other.id}`, { role: 'COORDINATOR' });
    const status = await admin.patch(`${ADMIN_V1}/users/${other.id}/status`, {
      status: 'DISABLED',
    });
    expect([role.status, status.status]).toEqual([200, 200]);
    expect(role.text + status.text).not.toMatch(/card|follow|tutor/i);
    const board = (await h.admin.get(`${URL}/boards/${h.generationId}`)).body as FollowupBoard;
    expect(board.cards.find((c) => c.id === added.id)!.tutor).toMatchObject({ active: false });
  });

  it("FC7: the Manager's audit entries of every change hold ids only", async () => {
    await trainer.as
      .patch(`${URL}/comments/${comment.id}`, { doc: textDoc(`${COMMENT} 2`) })
      .expect(200);
    await trainer.as.patch(`${URL}/cards/${card.id}`, { doc: textDoc(`${REASON} 2`) }).expect(200);
    await h.admin.put(`${URL}/cards/${card.id}/tutor`, { tutorId: trainer.id }).expect(200);
    await h.admin.post(`${URL}/cards/${card.id}/move`, { to: 'MOVED_OUT' }).expect(200);
    await trainer.as.get(`${URL}/cards/${card.id}`).expect(200);
    const { body } = await h.admin
      .get(`${ADMIN_V1}/audit-logs?action=followup.&pageSize=100`)
      .expect(200);
    const { fullName } = await h.ctx.prisma.student.findUniqueOrThrow({ where: { id: s1 } });
    expect((body.data as { action: string }[]).map((r) => r.action).toSorted()).toEqual([
      'followup.card.created',
      'followup.card.label_added',
      'followup.card.moved',
      'followup.card.tutor_assigned',
      'followup.card.updated',
      'followup.card.viewed',
      'followup.comment.created',
      'followup.comment.edited',
      'followup.label.created',
    ]);
    expect(JSON.stringify(body)).not.toMatch(/Zq-/);
    expect(JSON.stringify(body)).not.toContain(fullName);
    expect(JSON.stringify(body)).not.toContain(S1);
  });

  it('FC6: nobody but the author edits, whatever the role; the text and history stay', async () => {
    const second = await staff(h, 'q-trainer-2', 'TRAINER');
    const before = await state();
    for (const as of [second.as, h.admin, coordinator.as]) {
      const res = await as.patch(`${URL}/comments/${comment.id}`, { doc: textDoc('theirs') });
      expect(codeOf(res)).toEqual([403, 'NOT_COMMENT_AUTHOR']);
      expect(res.text).not.toContain('Zq-');
    }
    expect(await state()).toBe(before);
    // Nothing can be deleted: there is no such route.
    for (const path of [`cards/${card.id}`, `comments/${comment.id}`]) {
      expect((await trainer.as.delete(`${URL}/${path}`)).status).toBe(404);
    }
  });

  it('RO3: an author who loses the Trainer role is refused on the next request', async () => {
    await h.ctx.prisma.userRoleAssignment.update({
      where: { userId: trainer.id },
      data: { roleCode: 'ADMIN' },
    });
    const edit = await trainer.as.patch(`${URL}/comments/${comment.id}`, { doc: textDoc('x') });
    expect(codeOf(edit)).toEqual([403, 'FORBIDDEN']);
    expect((await trainer.as.get(`${URL}/cards/${card.id}`)).status).toBe(403);
  });

  it('invalid input is 400, never 500, and writes nothing', async () => {
    const before = await state();
    const cards = `${URL}/cards`;
    const one = `${cards}/${card.id}`;
    const m = h.admin;
    const tries: [string, () => PromiseLike<Response>][] = [
      ['reason number', () => m.post(cards, { studentId: s2, reason: 5 })],
      ['reason array', () => m.post(cards, { studentId: s2, reason: ['x'] })],
      ['reason object', () => m.patch(one, { reason: { a: 1 } })],
      ['reason null', () => m.patch(one, { reason: null })],
      ['reason only spaces', () => m.patch(one, { doc: textDoc(' \n\t ') })],
      ['student code for id', () => m.post(cards, { studentId: S2, doc: textDoc('x') })],
      ['move lower case', () => m.post(`${one}/move`, { to: 'open' })],
      ['move missing', () => m.post(`${one}/move`, {})],
      ['tutor missing', () => m.put(`${one}/tutor`, {})],
      ['tutor empty', () => m.put(`${one}/tutor`, { tutorId: '' })],
      ['label blank', () => m.post(`${URL}/labels`, { name: ' ', color: 'red' })],
      ['comment blank', () => m.post(`${one}/comments`, { doc: textDoc('   ') })],
      ['page 0', () => m.get(`${one}/comments?page=0`)],
      ['page text', () => m.get(`${one}/events?page=abc`)],
      ['page size 101', () => m.get(`${one}/comments?pageSize=101`)],
      ['page size 1000', () => m.get(`${one}/events?pageSize=1000`)],
      ['unknown query', () => m.get(`${one}/comments?all=true`)],
      ['q twice', () => m.get(`${URL}/students?q=ab&q=cd`)],
      ['q missing', () => m.get(`${URL}/students`)],
      ['board id', () => m.get(`${URL}/boards/GEN2027`)],
    ];
    for (const [label, run] of tries) expect([label, (await run()).status]).toEqual([label, 400]);
    expect(await state()).toBe(before);
    const far = await m.get(`${one}/comments?page=1000000&pageSize=100`).expect(200);
    expect(far.body).toMatchObject({ data: [], meta: { total: 1 } });
    const noBoard = await m.get(`${URL}/boards/${ZERO}`);
    expect(codeOf(noBoard)).toEqual([404, 'NOT_FOUND']);
  });

  it('FC2: a card stays usable after its student leaves, and shows on the board', async () => {
    await h.ctx.prisma.student.update({
      where: { id: s1 },
      data: {
        studyStatus: 'WITHDRAWN',
        studyStatusDate: new Date('2026-12-01'),
        studyStatusReason: 'Invented',
      },
    });
    await trainer.as
      .post(`${URL}/cards/${card.id}/comments`, { doc: textDoc('still here') })
      .expect(201);
    await h.admin.post(`${URL}/cards/${card.id}/move`, { to: 'MOVED_OUT' }).expect(200);
    const board = (await trainer.as.get(`${URL}/boards/${h.generationId}`)).body as FollowupBoard;
    expect(board).toMatchObject({ open: 0, movedOut: 1 });
    expect(board.cards[0]!.student.studyStatus).toBe('WITHDRAWN');
  });

  it('FUP-05: a Trainer syncs one student and follows the job; full job pages stay closed', async () => {
    const sheet = termWorkbookFixture();
    const row = (sheet.tabs['ENG'] as (string | number | null)[][]).find((r) => r[0] === S1)!;
    row[5] = 61;
    h.reader.set(SHEET_A, sheet);
    const base = `${ADMIN_V1}/students/${s1}/terms/${h.termId}`;
    const others = async () =>
      JSON.stringify(
        await h.ctx.prisma.assessmentScore.findMany({
          where: { enrollment: { studentId: { not: s1 } } },
          orderBy: { id: 'asc' },
        }),
      );
    const untouched = await others();

    const preview = (await trainer.as.post(`${base}/sync-preview`).expect(200)).body;
    expect(preview).toMatchObject({ canConfirm: true, counts: { marksChanged: 1 } });
    expect(JSON.stringify(preview)).not.toMatch(/follow|cardId|Zq-/i);
    const { jobId } = (
      await trainer.as.post(`${base}/sync`, { changeHash: preview.changeHash }).expect(202)
    ).body;
    const poll = async () =>
      (await trainer.as.get(`${URL}/student-syncs/${jobId}`).expect(200)).body;
    expect(await poll()).toEqual({
      id: jobId,
      status: 'QUEUED',
      finishedAt: null,
      failureCode: null,
    });
    await h.runJob(jobId);
    const done = await poll();
    expect(Object.keys(done).toSorted()).toEqual(['failureCode', 'finishedAt', 'id', 'status']);
    expect(done).toMatchObject({ status: 'SUCCEEDED', finishedAt: expect.any(String) });
    expect(await others()).toBe(untouched);
    expect(
      await h.ctx.prisma.assessmentScore.count({
        where: { enrollment: { studentId: s1 }, revisions: { some: {} } },
      }),
    ).toBeGreaterThan(0);

    // The full job, its errors, a retry and the first full sync's job stay the Manager's.
    expect((await trainer.as.get(`${ADMIN_V1}/sync/${jobId}`)).status).toBe(403);
    expect((await trainer.as.get(`${ADMIN_V1}/sync/${jobId}/errors`)).status).toBe(403);
    expect((await trainer.as.post(`${ADMIN_V1}/sync/${jobId}/retry`)).status).toBe(403);
    expect(
      (await trainer.as.post(`${ADMIN_V1}/sync`, { scope: 'TERM', termId: h.termId })).status,
    ).toBe(403);
    const full = await h.ctx.prisma.syncJob.findFirstOrThrow({ where: { studentId: null } });
    expect((await trainer.as.get(`${URL}/student-syncs/${full.id}`)).status).toBe(404);
    // Synced, still not released: the results the Trainer reads stay empty.
    const results = (await trainer.as.get(`${URL}/students/${s1}/results`).expect(200)).body;
    expect(JSON.stringify(results)).not.toMatch(/ENG|Logic/);
    const audit = await h.ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'sync.requested', entityId: jobId },
    });
    expect(audit.actorUserId).toBe(trainer.id);
  });

  it('a sheet that cannot be read: a Trainer gets the code, not whom to share it with', async () => {
    const email = h.reader.serviceAccountEmail!;
    expect(email).toContain('@');
    const TEXT = "This term's sheet cannot be read. Ask a Manager or Coordinator to check it.";
    const base = `${ADMIN_V1}/students/${s1}/terms/${h.termId}`;
    const sheet = termWorkbookFixture();
    (sheet.tabs['ENG'] as (string | number | null)[][]).find((r) => r[0] === S1)![5] = 61;
    h.reader.set(SHEET_A, sheet);
    const { changeHash } = (await trainer.as.post(`${base}/sync-preview`).expect(200)).body;
    const { jobId } = (await trainer.as.post(`${base}/sync`, { changeHash }).expect(202)).body;

    h.reader.fail(SHEET_A, 'SHEET_NOT_SHARED');
    try {
      // The queued job fails in the worker: its code is told, nothing else.
      await h.runJob(jobId);
      const stored = await h.ctx.prisma.syncJob.findUniqueOrThrow({ where: { id: jobId } });
      expect(stored.failureMessage).toContain(email);
      const job = await trainer.as.get(`${URL}/student-syncs/${jobId}`).expect(200);
      expect(job.body).toEqual({
        id: jobId,
        status: 'FAILED',
        finishedAt: expect.any(String),
        failureCode: 'SHEET_NOT_SHARED',
      });

      for (const [path, body] of [
        [`${base}/sync-preview`, {}],
        [`${base}/sync`, { changeHash }],
      ] as const) {
        const res = await trainer.as.post(path, body).expect(422);
        expect(res.body.error, path).toMatchObject({ code: 'SHEET_NOT_SHARED', message: TEXT });
        expect(res.text, path).not.toMatch(/gserviceaccount|service account|share it/i);
        const manager = await h.admin.post(path, body).expect(422);
        expect(manager.body.error.code, path).toBe('SHEET_NOT_SHARED');
        expect(manager.body.error.message, path).toContain(`Share it with ${email}`);
      }
      // A temporary failure still says to try again, with its own code.
      h.reader.fail(SHEET_A, 'RATE_LIMITED');
      const busy = await trainer.as.post(`${base}/sync-preview`).expect(503);
      expect(busy.body.error.code).toBe('RATE_LIMITED');
      expect(busy.body.error.message).not.toBe(TEXT);
    } finally {
      h.reader.set(SHEET_A, termWorkbookFixture());
    }
  });

  it('a sheet that changes before the worker runs: the Trainer sees why, nothing is written', async () => {
    const edit = (mark: number) => {
      const sheet = termWorkbookFixture();
      (sheet.tabs['ENG'] as (string | number | null)[][]).find((r) => r[0] === S1)![5] = mark;
      h.reader.set(SHEET_A, sheet);
    };
    edit(61);
    const base = `${ADMIN_V1}/students/${s1}/terms/${h.termId}`;
    const { changeHash } = (await trainer.as.post(`${base}/sync-preview`).expect(200)).body;
    const { jobId } = (await trainer.as.post(`${base}/sync`, { changeHash }).expect(202)).body;
    edit(62);
    const before = await h.digest();
    await h.runJob(jobId);
    const job = (await trainer.as.get(`${URL}/student-syncs/${jobId}`).expect(200)).body;
    expect(job).toMatchObject({ status: 'FAILED', failureCode: 'STUDENT_SHEET_CHANGED' });
    expect(await h.digest()).toEqual(before);
  });
});
