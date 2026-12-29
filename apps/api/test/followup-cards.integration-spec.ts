import type {
  FollowupBoard,
  FollowupCard,
  FollowupComment,
  FollowupDoc,
  FollowupMark,
} from '@ssrs/shared';
import { createOwnerTestClient } from '@ssrs/database/testing';
import request, { type Response } from 'supertest';
import { AuditService } from '../src/audit/audit.service.js';
import { generateApiKey, hashApiKey } from '../src/integration/integration-key.js';
import { createHarness, type Api, type Harness } from './qa/support.js';
import { textDoc } from './support/comment-doc.js';
import { installQueryCounter } from './support/query-counter.js';
import {
  api,
  insertSession,
  seedUser,
  WEB_ORIGIN,
  type SeedUserOptions,
} from './support/test-app.js';

/**
 * Follow-up boards, cards and comments (docs/plan-student-followup.md, decisions.md SF1–SF14).
 * GEN2027 with the fixture sheet of Term 1 imported and NOT released. Invented texts only.
 */
const URL = '/api/v1/admin/followup';
const STUDENT = '/api/v1/student/me';
const CODES = ['PNC2027-001', 'PNC2027-002', 'PNC2027-003'] as const;
const REASON = 'Zq-reason-7f3a';
const COMMENT = 'Zq-comment-91bd';
const ZERO = '00000000-0000-4000-8000-000000000000';
const KEY = generateApiKey();

/** One paragraph with one mark. */
const formatted = (text: string, mark: FollowupMark): FollowupDoc => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text, marks: [mark] }] }],
});
const emptyParagraphs = (n: number): FollowupDoc => ({
  type: 'doc',
  content: Array.from({ length: n }, () => ({ type: 'paragraph' as const })),
});
const codeOf = (res: Response) => [
  res.status,
  (res.body as { error?: { code: string } }).error?.code,
];

const comment = async (cardId: string, as: Api, body = COMMENT) =>
  (await as.post(`${URL}/cards/${cardId}/comments`, { doc: textDoc(body) }).expect(201))
    .body as FollowupComment;
/** How many subjects a results view lists. */
const courses = async (as: Api, url: string) =>
  ((await as.get(url).expect(200)).body as { terms: { courses: unknown[] }[] }).terms.flatMap(
    (t) => t.courses,
  ).length;

describe('Follow-up boards (integration)', () => {
  let h: Harness;
  let manager: Api;
  let trainer: Api;
  let trainerId: string;
  let ids: string[];

  const staff = async (username: string, staffRole: SeedUserOptions['staffRole']) => {
    const user = await seedUser(h.ctx, {
      username,
      password: '',
      passwordHash: 'unused',
      role: 'STAFF',
      staffRole,
    });
    return { id: user.id, as: api(await insertSession(h.ctx, user.id)) };
  };
  const add = async (studentId = ids[0]!, as = manager) =>
    (await as.post(`${URL}/cards`, { studentId, doc: textDoc(REASON) }).expect(201))
      .body as FollowupCard;
  const board = async (as = manager) =>
    (await as.get(`${URL}/boards/${h.generationId}`).expect(200)).body as FollowupBoard;
  const find = (q: string) => trainer.get(`${URL}/students?q=${encodeURIComponent(q)}`);
  const search = async (q: string) =>
    (await find(q).expect(200)).body as {
      studentCode: string;
      generationCode: string;
      cardId: string | null;
    }[];
  const audits = () =>
    h.ctx.prisma.auditLog.findMany({
      where: { action: { startsWith: 'followup.' } },
      orderBy: { id: 'asc' },
    });
  const events = async (cardId: string) =>
    (await manager.get(`${URL}/cards/${cardId}/events`).expect(200)).body.data;
  const viewed = async () => (await audits()).filter((a) => a.action === 'followup.card.viewed');
  /** The four routes that return a reason or a comment. */
  const readable = async (studentId = ids[0]) => {
    const card = await add(studentId);
    const c = await comment(card.id, manager);
    await manager.patch(`${URL}/comments/${c.id}`, { doc: textDoc('changed') }).expect(200);
    await manager.patch(`${URL}/cards/${card.id}`, { doc: textDoc('changed') }).expect(200);
    const paths = [
      `cards/${card.id}`,
      `cards/${card.id}/comments`,
      `cards/${card.id}/events`,
      `comments/${c.id}/versions`,
    ];
    return { cardId: card.id, urls: paths.map((p) => `${URL}/${p}`) };
  };
  const graduate = () =>
    h.ctx.prisma.generation.update({
      where: { id: h.generationId },
      data: { endDate: new Date('2026-11-03') },
    });

  beforeAll(async () => {
    h = await createHarness({
      env: {
        INTEGRATION_API_KEY_HASHES: hashApiKey(KEY),
        INTEGRATION_STUDENT_RESULTS_ENABLED: 'true',
      },
    });
  });
  afterAll(async () => h.close());
  beforeEach(async () => {
    await h.reset();
    await h.importSheet(undefined, { release: false });
    manager = h.admin;
    ({ id: trainerId, as: trainer } = await staff('b-trainer', 'TRAINER'));
    const rows = await h.ctx.prisma.student.findMany({
      where: { studentCode: { in: [...CODES] } },
      orderBy: { studentCode: 'asc' },
    });
    ids = rows.map((r) => r.id);
  });

  describe('cards', () => {
    it('adds a card, shows it on the board and in the boards list, and audits ids only', async () => {
      const card = await add(ids[0], trainer);
      expect(card).toMatchObject({
        status: 'OPEN',
        reason: REASON,
        tutor: null,
        createdBy: { id: trainerId, name: 'b-trainer' },
        readOnly: false,
        student: { id: ids[0], studentCode: CODES[0], generationCode: 'GEN2027' },
      });
      await comment(card.id, trainer);
      const b = await board(trainer);
      expect(b).toMatchObject({ code: 'GEN2027', status: 'ACTIVE', open: 1, movedOut: 0 });
      expect(b.cards).toHaveLength(1);
      expect(b.cards[0]).toMatchObject({ id: card.id, comments: 1, tutor: null });
      expect(b.classes).toContain(card.student.className);
      expect(b.classes).toEqual(b.classes.toSorted());
      const boards = (await trainer.get(`${URL}/boards`).expect(200)).body;
      expect(boards).toEqual([expect.objectContaining({ open: 1, movedOut: 0, readOnly: false })]);

      await trainer.get(`${URL}/cards/${card.id}`).expect(200);
      const rows = await audits();
      expect(rows.map((r) => r.action)).toEqual([
        'followup.card.created',
        'followup.comment.created',
        'followup.card.viewed',
      ]);
      for (const row of rows) {
        expect(row.actorUserId).toBe(trainerId);
        expect(row.metadata).toEqual({
          studentId: ids[0],
          generationId: h.generationId,
          cardId: card.id,
        });
      }
    });

    it('keeps one card per student: 409 with its id, also for two at once', async () => {
      const body = { studentId: ids[0], doc: textDoc(REASON) };
      const both = await Promise.all([
        manager.post(`${URL}/cards`, body),
        trainer.post(`${URL}/cards`, body),
      ]);
      expect(both.map((r) => r.status).toSorted()).toEqual([201, 409]);
      const created = both.find((r) => r.status === 201)!.body as FollowupCard;
      const refused = both.find((r) => r.status === 409)!;
      expect(refused.body.error).toMatchObject({ code: 'CARD_EXISTS', cardId: created.id });
      expect(codeOf(await manager.post(`${URL}/cards`, body))).toEqual([409, 'CARD_EXISTS']);
      expect(await audits()).toHaveLength(1);
      expect(await events(created.id)).toHaveLength(1);
    });

    it('answers 409 with the id when the other card is committed while this one waits', async () => {
      const { createdId, pending } = await h.ctx.prisma.$transaction(
        async (tx) => {
          const other = await tx.followupCard.create({
            data: { studentId: ids[0]!, reason: REASON, createdBy: trainerId },
          });
          const waiting = manager
            .post(`${URL}/cards`, { studentId: ids[0], doc: textDoc(REASON) })
            .then((r) => r);
          await new Promise((r) => setTimeout(r, 700));
          return { createdId: other.id, pending: { waiting } };
        },
        { timeout: 15_000 },
      );
      const refused = await pending.waiting;
      expect(codeOf(refused)).toEqual([409, 'CARD_EXISTS']);
      expect(refused.body.error.cardId).toBe(createdId);
      expect(await h.ctx.prisma.followupCard.count()).toBe(1);
    });

    it('gives up after 5 seconds when a sync holds the student: 409 STUDENT_BUSY, no card', async () => {
      const body = { studentId: ids[0], doc: textDoc(REASON) };
      await h.ctx.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM students WHERE id = ${ids[0]}::uuid FOR UPDATE`;
          expect(codeOf(await manager.post(`${URL}/cards`, body))).toEqual([409, 'STUDENT_BUSY']);
        },
        { timeout: 20_000 },
      );
      expect(await h.ctx.prisma.followupCard.count()).toBe(0);
      expect(await audits()).toEqual([]);
      await manager.post(`${URL}/cards`, body).expect(201);
    });

    it('adds only students who are studying; an existing card stays usable', async () => {
      const card = await add(ids[0]);
      await h.ctx.prisma.student.updateMany({
        where: { id: { in: [ids[0]!, ids[1]!] } },
        data: {
          studyStatus: 'WITHDRAWN',
          studyStatusDate: new Date('2026-12-01'),
          studyStatusReason: 'Invented',
        },
      });
      const refused = await manager.post(`${URL}/cards`, { studentId: ids[1], doc: textDoc('x') });
      expect(codeOf(refused)).toEqual([422, 'STUDENT_NOT_ACTIVE']);
      await comment(card.id, trainer);
      expect((await board()).cards[0]!.student.studyStatus).toBe('WITHDRAWN');
      const missing = await manager.post(`${URL}/cards`, { studentId: ZERO, doc: textDoc('x') });
      expect(codeOf(missing)).toEqual([404, 'NOT_FOUND']);
    });

    it('checks the reason in characters: 1000 emoji fit, 1001 do not, blank and NUL refused', async () => {
      const { id } = await add();
      const patch = (reason: string) =>
        manager.patch(`${URL}/cards/${id}`, { doc: textDoc(reason) });
      expect((await patch(`  ${'😀'.repeat(1000)}  `)).status).toBe(200);
      // U+FE0F counts for PostgreSQL, so it counts here.
      for (const bad of ['😀'.repeat(1001), '❤️'.repeat(501), '', ' \n ', 'a\u0000b']) {
        expect(codeOf(await patch(bad))).toEqual([400, 'VALIDATION_FAILED']);
      }
      expect(codeOf(await patch('half \ud83d emoji'))).toEqual([422, 'COMMENT_FORMAT_NOT_ALLOWED']);
    });

    it('keeps the format of a reason on the card, the board and in the history', async () => {
      const first = formatted('one', { type: 'bold' });
      const added = await trainer
        .post(`${URL}/cards`, { studentId: ids[0], doc: first })
        .expect(201);
      const { id } = added.body as FollowupCard;
      expect(added.body).toMatchObject({ reason: 'one', reasonDoc: first });
      const patch = (doc: FollowupDoc) => trainer.patch(`${URL}/cards/${id}`, { doc }).expect(200);
      await patch(first);
      expect(await events(id)).toHaveLength(1);

      // The same text in another format is a change.
      const second = formatted('one', { type: 'textColor', attrs: { color: 'red' } });
      expect((await patch(second)).body).toMatchObject({ reason: 'one', reasonDoc: second });
      await patch(textDoc('two'));
      expect((await board()).cards[0]).toMatchObject({ reason: 'two', reasonDoc: textDoc('two') });
      expect(await events(id)).toMatchObject([
        { type: 'REASON_CHANGED', oldReason: 'one', oldReasonDoc: second },
        { type: 'REASON_CHANGED', oldReason: 'one', oldReasonDoc: first },
        { type: 'ADDED', oldReason: null, oldReasonDoc: null },
      ]);
    });

    it('a reason of before is plain text without a document, also in the history', async () => {
      const old = 'plain *text* # of before';
      const { id } = await h.ctx.prisma.followupCard.create({
        data: { studentId: ids[0]!, reason: old, createdBy: trainerId },
      });
      const card = (await manager.get(`${URL}/cards/${id}`).expect(200)).body as FollowupCard;
      expect(card).toMatchObject({ reason: old, reasonDoc: null });
      expect((await board()).cards[0]).toMatchObject({ reason: old, reasonDoc: null });

      // An older version of the API changed the text and left the document: the text counts.
      await h.ctx.prisma.followupCard.updateMany({
        data: { richReason: { type: 'doc', content: [] } },
      });
      expect((await board()).cards[0]).toMatchObject({ reason: old, reasonDoc: null });
      await manager.patch(`${URL}/cards/${id}`, { doc: textDoc('new') }).expect(200);
      expect((await events(id))[0]).toMatchObject({ oldReason: old, oldReasonDoc: null });
    });

    it('refuses a format, link, size or key that is not allowed, on adding and editing', async () => {
      const { id } = await add();
      const before = await h.ctx.prisma.followupCard.findMany();
      const long = { type: 'link' as const, attrs: { href: `https://x.org/${'a'.repeat(1900)}` } };
      const heavy: FollowupDoc = {
        type: 'doc',
        content: Array.from({ length: 16 }, () => formatted('a', long).content[0]!),
      };
      for (const [body, status, code] of [
        [{}, 422, 'COMMENT_FORMAT_NOT_ALLOWED'],
        [{ doc: 'text' }, 422, 'COMMENT_FORMAT_NOT_ALLOWED'],
        [{ doc: { type: 'doc', content: [{ type: 'image' }] } }, 422, 'COMMENT_FORMAT_NOT_ALLOWED'],
        [
          { doc: formatted('x', { type: 'link', attrs: { href: 'javascript:alert(1)' } }) },
          422,
          'COMMENT_FORMAT_NOT_ALLOWED',
        ],
        [{ doc: emptyParagraphs(1001) }, 422, 'COMMENT_FORMAT_NOT_ALLOWED'],
        [{ doc: heavy }, 422, 'COMMENT_FORMAT_NOT_ALLOWED'],
        [{ doc: emptyParagraphs(1000) }, 400, 'VALIDATION_FAILED'],
        [{ reason: 'x' }, 400, 'VALIDATION_FAILED'],
        [{ doc: textDoc('x'), reason: 'x' }, 400, 'VALIDATION_FAILED'],
      ] as const) {
        const added = await manager.post(`${URL}/cards`, { studentId: ids[1], ...body });
        const edited = await manager.patch(`${URL}/cards/${id}`, body);
        expect([codeOf(added), codeOf(edited)]).toEqual([
          [status, code],
          [status, code],
        ]);
      }
      for (const studentId of [undefined, 5, 'nope', [ids[1]]]) {
        const res = await manager.post(`${URL}/cards`, { studentId, doc: textDoc('x') });
        expect(codeOf(res)).toEqual([400, 'VALIDATION_FAILED']);
      }
      expect(await h.ctx.prisma.followupCard.findMany()).toEqual(before);
    });

    it('refuses a deeply nested reason with 422, not 500', async () => {
      const { id } = await add();
      const user = await h.ctx.prisma.user.findUniqueOrThrow({ where: { id: trainerId } });
      const session = await insertSession(h.ctx, user.id);
      const deep = `${'['.repeat(45_000)}${']'.repeat(45_000)}`;
      const send = (req: request.Test, start: string) =>
        req
          .set('Origin', WEB_ORIGIN)
          .set('X-CSRF-Token', session.csrf)
          .set('Content-Type', 'application/json')
          .send(`{${start}"doc":{"type":"doc","content":${deep}}}`);
      for (const res of [
        await send(session.agent.patch(`${URL}/cards/${id}`), ''),
        await send(session.agent.post(`${URL}/cards`), `"studentId":"${ids[1]}",`),
      ]) {
        expect(codeOf(res)).toEqual([422, 'COMMENT_FORMAT_NOT_ALLOWED']);
      }
    });

    it('the database holds an object only, and an earlier format only for a changed reason', async () => {
      const { id } = await add();
      const { prisma } = h.ctx;
      await expect(
        prisma.followupCard.update({ where: { id }, data: { richReason: ['x'] } }),
      ).rejects.toThrow('followup_cards_rich_reason_check');
      const event = { cardId: id, actorId: trainerId };
      const doc = { type: 'doc', content: [] };
      await expect(
        prisma.followupCardEvent.create({
          data: { ...event, type: 'MOVED_OUT', oldRichReason: doc },
        }),
      ).rejects.toThrow('followup_card_events_old_rich_reason_check');
      await prisma.followupCardEvent.create({
        data: { ...event, type: 'REASON_CHANGED', oldReason: 'x', oldRichReason: doc },
      });
    });

    it('moves, edits and assigns with history and audit; the same value again writes nothing', async () => {
      const { id } = await add();
      const steps = [
        () => manager.patch(`${URL}/cards/${id}`, { doc: textDoc('Second text') }),
        () => manager.put(`${URL}/cards/${id}/tutor`, { tutorId: trainerId }),
        () => manager.post(`${URL}/cards/${id}/move`, { to: 'MOVED_OUT' }),
      ];
      for (const step of steps) {
        await step().expect(200);
        const before = (await events(id)).length;
        await step().expect(200);
        expect((await events(id)).length).toBe(before);
      }
      expect(await board()).toMatchObject({ open: 0, movedOut: 1 });
      const back = await manager.post(`${URL}/cards/${id}/move`, { to: 'OPEN' }).expect(200);
      expect(back.body).toMatchObject({
        status: 'OPEN',
        reason: 'Second text',
        tutor: { id: trainerId, name: 'b-trainer', active: true },
      });
      await manager.put(`${URL}/cards/${id}/tutor`, { tutorId: null }).expect(200);

      const history = await events(id);
      expect(history.map((e: { type: string }) => e.type)).toEqual([
        'TUTOR_CHANGED',
        'MOVED_BACK',
        'MOVED_OUT',
        'TUTOR_CHANGED',
        'REASON_CHANGED',
        'ADDED',
      ]);
      expect(history[0]).toMatchObject({ oldTutor: { id: trainerId }, newTutor: null });
      expect(history[4]).toMatchObject({ oldReason: REASON, actor: { name: 'admin' } });
      // Reading the history is audited as well (one entry).
      const rows = (await audits()).filter((r) => r.action !== 'followup.card.viewed');
      expect(rows.map((r) => [r.action, r.metadata])).toEqual([
        ['followup.card.created', expect.anything()],
        ['followup.card.updated', expect.anything()],
        ['followup.card.tutor_assigned', expect.objectContaining({ from: null, to: trainerId })],
        ['followup.card.moved', expect.objectContaining({ to: 'MOVED_OUT' })],
        ['followup.card.moved', expect.objectContaining({ to: 'OPEN' })],
        ['followup.card.tutor_assigned', expect.objectContaining({ from: trainerId, to: null })],
      ]);
      expect(JSON.stringify(rows)).not.toMatch(/Zq-|Second text|b-trainer/);
    });

    it('shows what System added after a release; nobody edits its comment', async () => {
      const run = await h.ctx.prisma.followupReleaseRun.create({ data: { termId: h.termId } });
      const term = await h.ctx.prisma.term.findUniqueOrThrow({ where: { id: h.termId } });
      const richBody = {
        type: 'doc',
        content: [
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  { type: 'paragraph', content: [{ type: 'text', text: 'Invented: 36.00' }] },
                ],
              },
            ],
          },
        ],
      };
      const { id } = await h.ctx.prisma.followupCard.create({
        data: {
          studentId: ids[0]!,
          reason: 'Failed 1 subject in Term 1',
          events: { create: { type: 'ADDED' } },
        },
      });
      const system = await h.ctx.prisma.followupComment.create({
        data: { cardId: id, releaseRunId: run.id, body: '- Invented: 36.00', richBody },
      });
      expect((await manager.get(`${URL}/cards/${id}`).expect(200)).body).toMatchObject({
        createdBy: null,
        reasonDoc: null,
      });
      expect((await board()).cards).toMatchObject([{ id, comments: 1 }]);
      expect((await manager.get(`${URL}/cards/${id}/events`).expect(200)).body.data).toMatchObject([
        { type: 'ADDED', actor: null },
      ]);
      const own = await comment(id, manager);
      expect(own).toMatchObject({ isOwn: true, termNumber: null });
      const { data } = (await manager.get(`${URL}/cards/${id}/comments`).expect(200)).body;
      expect(data[1]).toEqual({
        id: system.id,
        author: null,
        termNumber: term.number,
        body: '- Invented: 36.00',
        doc: richBody,
        createdAt: expect.any(String),
        editedAt: null,
        isOwn: false,
      });
      expect(
        codeOf(await manager.patch(`${URL}/comments/${system.id}`, { doc: textDoc('x') })),
      ).toEqual([403, 'NOT_COMMENT_AUTHOR']);
      await manager.get(`${URL}/comments/${system.id}/versions`).expect(200);
      // Otherwise a card like any other.
      await manager.patch(`${URL}/cards/${id}`, { doc: textDoc('Second') }).expect(200);
      await manager.post(`${URL}/cards/${id}/move`, { to: 'MOVED_OUT' }).expect(200);
    });

    it('lists only the moves when asked, paged, with their own total', async () => {
      const { id } = await add();
      const url = `${URL}/cards/${id}/events`;
      const page = async (query: string, as = manager) =>
        (await as.get(`${url}?${query}`).expect(200)).body as {
          data: { type: string }[];
          meta: { total: number };
        };
      expect(await page('moves=true')).toMatchObject({ data: [], meta: { total: 0 } });
      await manager.post(`${URL}/cards/${id}/move`, { to: 'MOVED_OUT' }).expect(200);
      await manager.put(`${URL}/cards/${id}/tutor`, { tutorId: trainerId }).expect(200);
      await manager.post(`${URL}/cards/${id}/move`, { to: 'OPEN' }).expect(200);
      await manager.patch(`${URL}/cards/${id}`, { doc: textDoc('Changed reason') }).expect(200);

      const moves = await page('moves=true', trainer);
      expect(moves).toMatchObject({ data: [{ type: 'MOVED_BACK' }, { type: 'MOVED_OUT' }] });
      expect(moves.meta.total).toBe(2);
      expect(await page('moves=true&page=2&pageSize=1')).toMatchObject({
        data: [{ type: 'MOVED_OUT' }],
        meta: { total: 2 },
      });
      expect((await page('moves=false')).meta.total).toBe(5);
      expect((await page('')).meta.total).toBe(5);
      for (const wrong of ['1', 'yes', '']) {
        expect((await manager.get(`${url}?moves=${wrong}`)).status).toBe(400);
      }
      const admin = await staff('the-admin', 'ADMIN');
      expect((await admin.as.get(`${url}?moves=true`)).status).toBe(403);
    });

    it('assigns active Trainers only, and marks a tutor who is no longer one', async () => {
      const { id } = await add();
      const off = await staff('a-disabled', 'TRAINER');
      await h.ctx.prisma.user.update({ where: { id: off.id }, data: { status: 'DISABLED' } });
      const coordinator = await staff('c-coordinator', 'COORDINATOR');
      const tutors = (await manager.get(`${URL}/tutors`).expect(200)).body;
      expect(tutors).toEqual([{ id: trainerId, name: 'b-trainer', active: true }]);
      const put = (tutorId: unknown) => manager.put(`${URL}/cards/${id}/tutor`, { tutorId });
      for (const tutorId of [off.id, coordinator.id, ZERO]) {
        expect(codeOf(await put(tutorId))).toEqual([422, 'TUTOR_NOT_AVAILABLE']);
      }
      expect((await put(undefined)).status).toBe(400);
      await put(trainerId).expect(200);
      await h.ctx.prisma.userRoleAssignment.update({
        where: { userId: trainerId },
        data: { roleCode: 'COORDINATOR' },
      });
      expect((await board()).cards[0]!.tutor).toMatchObject({ id: trainerId, active: false });
    });

    it('refuses every change of a graduated or archived generation, and still reads it', async () => {
      const { id } = await add();
      const { id: commentId } = await comment(id, manager);
      const count = (await audits()).length;
      const changes = [
        () => manager.post(`${URL}/cards`, { studentId: ids[1], doc: textDoc('x') }),
        () => manager.patch(`${URL}/cards/${id}`, { doc: textDoc('x') }),
        () => manager.post(`${URL}/cards/${id}/move`, { to: 'MOVED_OUT' }),
        () => manager.put(`${URL}/cards/${id}/tutor`, { tutorId: null }),
        () => manager.post(`${URL}/cards/${id}/comments`, { doc: textDoc('x') }),
        () => manager.patch(`${URL}/comments/${commentId}`, { doc: textDoc('x') }),
      ];
      await graduate();
      for (const change of changes) {
        expect(codeOf(await change())).toEqual([409, 'GENERATION_GRADUATED']);
      }
      await h.ctx.prisma.generation.update({
        where: { id: h.generationId },
        data: { status: 'ARCHIVED' },
      });
      for (const change of changes) {
        expect(codeOf(await change())).toEqual([409, 'GENERATION_ARCHIVED']);
      }
      expect(await audits()).toHaveLength(count);
      expect(await board(trainer)).toMatchObject({ status: 'ARCHIVED', readOnly: true, open: 1 });
      expect((await trainer.get(`${URL}/cards/${id}`).expect(200)).body.readOnly).toBe(true);
    });

    it('a card added while the student is being deleted: 404, never a card without a student', async () => {
      // Never listed and never used, so the owner function may delete it.
      await seedUser(h.ctx, {
        username: 'GEN26-0009',
        password: '',
        passwordHash: 'unused',
        role: 'STUDENT',
      });
      const student = await h.ctx.prisma.student.findUniqueOrThrow({
        where: { studentCode: 'GEN26-0009' },
      });
      let pending: Promise<Response> | undefined;
      await h.ctx.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT ssrs_delete_student(${student.id}::uuid, ${trainerId}::uuid, NULL, NULL, NULL)`;
          pending = manager
            .post(`${URL}/cards`, { studentId: student.id, doc: textDoc(REASON) })
            .then((r) => r);
          await new Promise((r) => setTimeout(r, 500));
        },
        { timeout: 15_000 },
      );
      expect(codeOf(await pending!)).toEqual([404, 'NOT_FOUND']);
      expect(await h.ctx.prisma.followupCard.count()).toBe(0);
    });

    it('404 for unknown ids and 400 for malformed ones', async () => {
      for (const path of [
        `boards/${ZERO}`,
        `cards/${ZERO}`,
        `cards/${ZERO}/events`,
        `cards/${ZERO}/comments`,
        `comments/${ZERO}/versions`,
        `students/${ZERO}`,
        `students/${ZERO}/results`,
        `student-syncs/${ZERO}`,
      ]) {
        expect([path, ...codeOf(await manager.get(`${URL}/${path}`))]).toEqual([
          path,
          404,
          'NOT_FOUND',
        ]);
        const malformed = await manager.get(`${URL}/${path.replace(ZERO, 'nope')}`);
        expect([path, malformed.status]).toEqual([path, 400]);
      }
    });
  });

  describe('comments', () => {
    it('only the author edits; every earlier text is kept', async () => {
      const card = await add();
      const c = await comment(card.id, trainer, 'first');
      expect(c).toMatchObject({ isOwn: true, editedAt: null, author: { name: 'b-trainer' } });
      const foreign = await manager.patch(`${URL}/comments/${c.id}`, { doc: textDoc('theirs') });
      expect(codeOf(foreign)).toEqual([403, 'NOT_COMMENT_AUTHOR']);
      await trainer.patch(`${URL}/comments/${c.id}`, { doc: textDoc('first') }).expect(200);
      expect(await h.ctx.prisma.followupCommentVersion.count()).toBe(0);

      // Two edits at once: one after the other, and no text is lost.
      const edits = await Promise.all(
        ['second', 'third'].map((text) =>
          trainer.patch(`${URL}/comments/${c.id}`, { doc: textDoc(text) }),
        ),
      );
      expect(edits.map((r) => r.status)).toEqual([200, 200]);
      const list = await manager.get(`${URL}/cards/${card.id}/comments`).expect(200);
      expect(list.body.meta.total).toBe(1);
      const now = list.body.data[0] as FollowupComment;
      expect(now).toMatchObject({ isOwn: false, editedAt: expect.any(String) });
      const versions = (await manager.get(`${URL}/comments/${c.id}/versions`).expect(200)).body as {
        body: string;
      }[];
      expect([now.body, ...versions.map((v) => v.body)].toSorted()).toEqual([
        'first',
        'second',
        'third',
      ]);
      expect(versions.at(-1)!.body).toBe('first');
      expect((await audits()).filter((a) => a.action === 'followup.comment.edited')).toHaveLength(
        2,
      );
    });

    it('allows 30 comment writes a minute for one user, adding and editing together', async () => {
      const { id } = await add();
      const c = await comment(id, trainer);
      for (let i = 0; i < 29; i++) {
        await trainer.patch(`${URL}/comments/${c.id}`, { doc: textDoc(COMMENT) }).expect(200);
      }
      for (const refused of [
        await trainer.patch(`${URL}/comments/${c.id}`, { doc: textDoc(COMMENT) }),
        await trainer.post(`${URL}/cards/${id}/comments`, { doc: textDoc(COMMENT) }),
      ]) {
        expect(codeOf(refused)).toEqual([429, 'RATE_LIMITED']);
      }
      await comment(id, manager);
    });

    it('lists newest first, in pages', async () => {
      const { id } = await add();
      for (const body of ['one', 'two', 'three']) await comment(id, trainer, body);
      const page = async (n: number) =>
        (await trainer.get(`${URL}/cards/${id}/comments?page=${n}&pageSize=2`).expect(200)).body;
      const bodies = async (n: number) =>
        ((await page(n)).data as FollowupComment[]).map((c) => c.body);
      expect(await bodies(1)).toEqual(['three', 'two']);
      expect(await bodies(2)).toEqual(['one']);
    });

    it('refuses a dangerous link, a blank and a too long text, on adding and editing', async () => {
      const { id } = await add();
      const c = await comment(id, trainer, 'ok');
      const bad = {
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: 'x',
            marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
          },
        ],
      };
      for (const [body, status, code] of [
        [{ doc: { type: 'doc', content: [bad] } }, 422, 'COMMENT_FORMAT_NOT_ALLOWED'],
        [{ body: 'Markdown of before' }, 422, 'COMMENT_FORMAT_NOT_ALLOWED'],
        [{ doc: textDoc('  ') }, 400, 'VALIDATION_FAILED'],
        [{ doc: textDoc('a'.repeat(10_001)) }, 400, 'VALIDATION_FAILED'],
      ] as const) {
        const added = await trainer.post(`${URL}/cards/${id}/comments`, body);
        expect(codeOf(added)).toEqual([status, code]);
        const edited = await trainer.patch(`${URL}/comments/${c.id}`, body);
        expect(codeOf(edited)).toEqual([status, code]);
      }
      await comment(id, trainer, 'ក'.repeat(10_000));
      expect(await h.ctx.prisma.followupComment.count()).toBe(2);
    });
  });

  describe('students for a Trainer', () => {
    it('finds ACTIVE students of every generation, exact ID first, with the card id', async () => {
      const card = await add();
      await seedUser(h.ctx, {
        username: 'XPNC2027-001',
        password: '',
        passwordHash: 'unused',
        role: 'STUDENT',
      });
      const found = await search('pnc2027-001');
      expect(found.map((s) => [s.studentCode, s.generationCode, s.cardId])).toEqual([
        ['PNC2027-001', 'GEN2027', card.id],
        ['XPNC2027-001', 'GEN2026', null],
      ]);
      expect(JSON.stringify(found)).not.toContain(REASON);
      await h.ctx.prisma.student.update({
        where: { id: ids[1] },
        data: {
          studyStatus: 'DROPPED_OUT',
          studyStatusDate: new Date('2026-12-01'),
          studyStatusReason: 'Invented',
        },
      });
      expect(await search(CODES[1])).toEqual([]);
      expect(await search('%%')).toEqual([]);
      for (const q of ['', 'a', ' a ', 'a'.repeat(101)]) {
        await find(q).expect(400);
      }
    });

    it('shows a student with terms, and released results only, also to a Manager', async () => {
      const detail = (await trainer.get(`${URL}/students/${ids[0]}`).expect(200)).body;
      expect(detail).toMatchObject({
        studentCode: CODES[0],
        cardId: null,
        readOnly: false,
        terms: [{ id: h.termId, number: 1 }],
      });
      const url = `${URL}/students/${ids[0]}/results`;
      // Imported but not released: the academic page has them, follow-up does not.
      const all = await courses(manager, `/api/v1/admin/students/${ids[0]}/results`);
      expect(all).toBeGreaterThan(0);
      expect(await courses(trainer, url)).toBe(0);
      expect(await courses(manager, url)).toBe(0);
      expect(await courses(trainer, `/api/v1/admin/students/${ids[0]}/results`)).toBe(all);
      await manager.post(`/api/v1/admin/terms/${h.termId}/release`, { visible: true }).expect(200);
      expect(await courses(trainer, url)).toBe(all);
    });

    it('shows the state of a student sync job, and no other job', async () => {
      const source = await h.ctx.prisma.googleSheetSource.findFirstOrThrow();
      const job = (studentId: string | null) =>
        h.ctx.prisma.syncJob.create({
          data: {
            scope: 'SOURCE',
            sourceId: source.id,
            termId: h.termId,
            requestedById: trainerId,
            status: 'FAILED',
            finishedAt: new Date(),
            failureCode: 'STUDENT_SHEET_CHANGED',
            ...(studentId ? { studentId, studentChangeHash: 'a'.repeat(64) } : {}),
          },
        });
      const mine = await job(ids[0]!);
      const res = await trainer.get(`${URL}/student-syncs/${mine.id}`).expect(200);
      expect(res.body).toEqual({
        id: mine.id,
        status: 'FAILED',
        finishedAt: mine.finishedAt!.toISOString(),
        failureCode: 'STUDENT_SHEET_CHANGED',
      });
      const other = await job(null);
      const refused = await trainer.get(`${URL}/student-syncs/${other.id}`);
      expect(codeOf(refused)).toEqual([404, 'NOT_FOUND']);
    });
  });

  describe('the audit of reads', () => {
    it('each route writes one entry by itself, and one for all within the window', async () => {
      const { cardId, urls } = await readable();
      for (const [i, url] of urls.entries()) {
        await h.ctx.redis.flushdb();
        await trainer.get(url).expect(200);
        await trainer.get(url).expect(200);
        const rows = await viewed();
        expect([url, rows.length]).toEqual([url, i + 1]);
        expect(rows.at(-1)).toMatchObject({
          actorUserId: trainerId,
          entityType: 'followup_card',
          entityId: cardId,
          metadata: { studentId: ids[0], generationId: h.generationId, cardId },
        });
      }
      // The card page: all at once is one entry.
      await h.ctx.redis.flushdb();
      await Promise.all(urls.map((url) => trainer.get(url).expect(200)));
      expect(await viewed()).toHaveLength(urls.length + 1);
      const ttls = await Promise.all(
        (await h.ctx.redis.keys('ssrs:v1:followup:viewed:*')).map((k) => h.ctx.redis.ttl(k)),
      );
      expect(ttls).toHaveLength(1);
      expect(ttls[0]).toBeGreaterThan(290);
      expect(ttls[0]).toBeLessThanOrEqual(300);
    });

    it('a change to the value it already has is a view, with no history', async () => {
      const { cardId } = await readable();
      const card = `${URL}/cards/${cardId}`;
      const same = [
        () => manager.patch(card, { doc: textDoc('changed') }),
        () => manager.post(`${card}/move`, { to: 'OPEN' }),
        () => manager.put(`${card}/tutor`, { tutorId: null }),
      ];
      const before = await h.ctx.prisma.followupCardEvent.count({ where: { cardId } });
      for (const [i, change] of same.entries()) {
        await h.ctx.redis.flushdb();
        expect((await change().expect(200)).body.reason).toBe('changed');
        expect(await viewed()).toHaveLength(i + 1);
      }
      expect(await h.ctx.prisma.followupCardEvent.count({ where: { cardId } })).toBe(before);
    });

    it('another user and another card write their own', async () => {
      const [a, b] = [await readable(), await readable(ids[1])];
      await trainer.get(a.urls[0]!).expect(200);
      await manager.get(a.urls[1]!).expect(200);
      await trainer.get(b.urls[2]!).expect(200);
      expect((await viewed()).map((r) => [r.actorUserId === trainerId, r.entityId])).toEqual([
        [true, a.cardId],
        [false, a.cardId],
        [true, b.cardId],
      ]);
    });

    it('a failed write returns no text and leaves no key; the next read writes again', async () => {
      const { urls } = await readable();
      await h.ctx.redis.flushdb();
      const spy = vi
        .spyOn(h.ctx.app.get(AuditService), 'record')
        .mockRejectedValue(new Error('audit write failed'));
      try {
        for (const res of await Promise.all(urls.map((url) => trainer.get(url)))) {
          expect(codeOf(res)).toEqual([500, 'INTERNAL_ERROR']);
          expect(JSON.stringify(res.body)).not.toMatch(/Zq-|changed/);
        }
      } finally {
        spy.mockRestore();
      }
      expect(await h.ctx.redis.keys('ssrs:v1:followup:viewed:*')).toEqual([]);
      await trainer.get(urls[1]!).expect(200);
      expect(await viewed()).toHaveLength(1);
    });

    it('a real database refusal of the entry fails the read too', async () => {
      const { urls } = await readable();
      const owner = createOwnerTestClient();
      await owner.$executeRawUnsafe(
        `ALTER TABLE audit_logs ADD CONSTRAINT tmp_no_views CHECK (action <> 'followup.card.viewed')`,
      );
      try {
        for (const url of urls) expect((await trainer.get(url)).status).toBe(500);
      } finally {
        await owner.$executeRawUnsafe('ALTER TABLE audit_logs DROP CONSTRAINT tmp_no_views');
        await owner.$disconnect();
      }
    });

    it('writes an entry for every read when Redis fails', async () => {
      const { urls } = await readable();
      const spies = [
        vi.spyOn(h.ctx.redis, 'exists').mockRejectedValue(new Error('redis down')),
        vi.spyOn(h.ctx.redis, 'set').mockRejectedValue(new Error('redis down')),
      ];
      try {
        await trainer.get(urls[0]!).expect(200);
        await trainer.get(urls[0]!).expect(200);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect(await viewed()).toHaveLength(2);
    });
  });

  describe('secrecy', () => {
    it('a card changes nothing in any student or integration response', async () => {
      await manager.post(`/api/v1/admin/terms/${h.termId}/release`, { visible: true }).expect(200);
      const student = await h.activate(CODES[0]);
      const { body: list } = await student.get(`${STUDENT}/courses`).expect(200);
      const integration = '/api/v1/integration';
      const read = async () => {
        const out: Record<string, unknown> = {};
        for (const url of [
          '/api/v1/auth/me',
          STUDENT,
          `${STUDENT}/results`,
          `${STUDENT}/summary`,
          `${STUDENT}/courses`,
          `${STUDENT}/courses/${(list as { offeringId: string }[])[0]!.offeringId}`,
        ]) {
          out[url] = (await student.get(url).expect(200)).body;
        }
        for (const url of [
          `${integration}/generations/GEN2027/students?q=PNC2027`,
          `${integration}/generations/GEN2027/students/sync`,
          `${integration}/students/${CODES[0]}`,
          `${integration}/students/${CODES[0]}/sync`,
        ]) {
          out[url] = (
            await request(h.ctx.app.getHttpServer())
              .get(url)
              .set('Authorization', `Bearer ${KEY}`)
              .expect(200)
          ).body;
        }
        return out;
      };
      const before = await read();
      const card = await add();
      await comment(card.id, trainer);
      await manager.put(`${URL}/cards/${card.id}/tutor`, { tutorId: trainerId }).expect(200);
      const after = await read();
      expect(after).toEqual(before);
      expect(JSON.stringify(after)).not.toMatch(/follow|cardId|Zq-/i);

      // The student's own card and one that does not exist look the same.
      for (const path of [`cards/${card.id}`, `cards/${ZERO}`, `students/${ids[0]}`, 'boards']) {
        expect(codeOf(await student.get(`${URL}/${path}`))).toEqual([403, 'FORBIDDEN']);
      }
    });

    it('the Admin reaches no follow-up route and sees no follow-up audit entry', async () => {
      const card = await add();
      const admin = (await staff('the-admin', 'ADMIN')).as;
      await admin.get(`${URL}/cards/${card.id}`).expect(403);
      for (const query of ['', '?action=followup.', '?entityType=followup_card']) {
        const { data } = (await admin.get(`/api/v1/admin/audit-logs${query}`).expect(200)).body;
        expect(JSON.stringify(data)).not.toContain('followup');
      }
    });

    it('the application role cannot delete cards or comments, nor change the history', async () => {
      const rows = await h.ctx.prisma.$queryRaw<{ t: string; p: string }[]>`
        SELECT t, p FROM unnest(ARRAY['followup_cards', 'followup_comments',
                                      'followup_comment_versions', 'followup_card_events']) t,
                         unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
         WHERE has_table_privilege(current_user, t, p)`;
      expect(rows.map((r) => `${r.t} ${r.p}`).toSorted()).toEqual([
        'followup_card_events INSERT',
        'followup_card_events SELECT',
        'followup_cards INSERT',
        'followup_cards SELECT',
        'followup_cards UPDATE',
        'followup_comment_versions INSERT',
        'followup_comment_versions SELECT',
        'followup_comments INSERT',
        'followup_comments SELECT',
        'followup_comments UPDATE',
      ]);
      const { id } = await add();
      await expect(h.ctx.prisma.followupCard.delete({ where: { id } })).rejects.toThrow();
      await expect(
        h.ctx.prisma.followupCardEvent.updateMany({ data: { type: 'MOVED_OUT' } }),
      ).rejects.toThrow();
    });
  });

  // Last: the query counter stays installed.
  it('reads a board with the same number of queries for one card and for three', async () => {
    const counter = installQueryCounter(h.ctx.app);
    await add(ids[0]);
    const one = await counter.measure(() => board());
    for (const id of ids.slice(1)) await comment((await add(id)).id, manager);
    const three = await counter.measure(() => board());
    expect(three.result.cards).toHaveLength(3);
    expect(three.queries).toBe(one.queries);
  });
});
