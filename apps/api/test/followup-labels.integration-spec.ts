import {
  FOLLOWUP_CARD_LABELS_MAX,
  FOLLOWUP_DOC_LIMITS,
  FOLLOWUP_LABELS_MAX,
  type FollowupBoard,
  type FollowupCard,
  type FollowupCardEvent,
  type FollowupComment,
  type FollowupCommentVersion,
  type FollowupDoc,
  type FollowupLabel,
  type FollowupLabelItem,
} from '@ssrs/shared';
import type { Response } from 'supertest';
import { createHarness, type Api, type Harness } from './qa/support.js';
import { textDoc } from './support/comment-doc.js';
import { installQueryCounter } from './support/query-counter.js';
import {
  api,
  clearRateLimits,
  insertSession,
  seedUser,
  WEB_ORIGIN,
  type LoggedIn,
  type SeedUserOptions,
} from './support/test-app.js';

/**
 * Follow-up labels and formatted comments (contract: packages/shared/src/followup-cards.ts).
 * GEN2027 is active; GEN2026 has one card, for the read-only board. Invented texts only.
 */
const URL = '/api/v1/admin/followup';
const ZERO = '00000000-0000-4000-8000-000000000000';

const codeOf = (res: Response) => [
  res.status,
  (res.body as { error?: { code: string } }).error?.code,
];
const on = (cardId: string, labelId: string) => `${URL}/cards/${cardId}/labels/${labelId}`;
const bold = (text: string): FollowupDoc => ({
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text, marks: [{ type: 'bold' }] }] },
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item' }] }],
        },
      ],
    },
  ],
});
const sizeOf = (doc: FollowupDoc) => Buffer.byteLength(JSON.stringify(doc));
const names = (labels: { name: string }[]) => labels.map((l) => l.name);

describe('Follow-up labels and formatted comments (integration)', () => {
  let h: Harness;
  let manager: Api;
  let trainer: Api;
  let trainerId: string;
  let session: LoggedIn;
  /** Two cards of the active board, and one of GEN2026. */
  let cards: string[];
  let oldCard: string;
  let oldGeneration: string;

  const staff = async (username: string, staffRole: SeedUserOptions['staffRole']) => {
    const user = await seedUser(h.ctx, {
      username,
      password: '',
      passwordHash: 'unused',
      role: 'STAFF',
      staffRole,
    });
    const signedIn = await insertSession(h.ctx, user.id);
    return { id: user.id, session: signedIn, as: api(signedIn) };
  };
  const create = (name: unknown, color: unknown = 'red', as = trainer) =>
    as.post(`${URL}/labels`, { name, color } as object);
  const label = async (name: string) => (await create(name).expect(201)).body as FollowupLabel;
  const list = async () =>
    (await trainer.get(`${URL}/labels`).expect(200)).body as FollowupLabelItem[];
  const card = async (id: string) =>
    (await manager.get(`${URL}/cards/${id}`).expect(200)).body as FollowupCard;
  const events = async (id: string) =>
    (
      (await manager.get(`${URL}/cards/${id}/events?pageSize=100`).expect(200)).body as {
        data: FollowupCardEvent[];
      }
    ).data;
  const labelEvents = async (id: string) =>
    (await events(id)).filter((e) => e.label).map((e) => [e.type, e.label!.id]);
  const audits = (action: string) =>
    h.ctx.prisma.auditLog.findMany({ where: { action }, orderBy: { id: 'asc' } });
  const graduateOld = (endDate: string | null = '2026-11-03') =>
    h.ctx.prisma.generation.update({
      where: { id: oldGeneration },
      data: { endDate: endDate === null ? null : new Date(endDate) },
    });
  const comments = () => `${URL}/cards/${cards[0]!}/comments`;
  const versions = async (id: string) =>
    (await manager.get(`${URL}/comments/${id}/versions`).expect(200))
      .body as FollowupCommentVersion[];
  /** Straight into the table: many labels without the limit on requests. */
  const seedLabels = async (n: number) => {
    await h.ctx.prisma.followupLabel.createMany({
      data: Array.from({ length: n }, (_, i) => ({
        name: `Seeded ${i + 1}`,
        color: 'gray',
        createdBy: trainerId,
      })),
    });
    return h.ctx.prisma.followupLabel.findMany({ where: { name: { startsWith: 'Seeded' } } });
  };

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());
  beforeEach(async () => {
    await h.reset();
    await h.importSheet(undefined, { release: false });
    manager = h.admin;
    ({ id: trainerId, as: trainer, session } = await staff('b-trainer', 'TRAINER'));
    await seedUser(h.ctx, {
      username: 'GEN26-0009',
      password: '',
      passwordHash: 'unused',
      role: 'STUDENT',
    });
    const students = await h.ctx.prisma.student.findMany({
      where: { studentCode: { in: ['GEN26-0009', 'PNC2027-001', 'PNC2027-002'] } },
      orderBy: { studentCode: 'asc' },
    });
    oldGeneration = students[0]!.generationId;
    const created: string[] = [];
    for (const s of students) {
      const { id } = await h.ctx.prisma.followupCard.create({
        data: { studentId: s.id, reason: 'Invented', createdBy: trainerId },
      });
      created.push(id);
    }
    [oldCard, ...cards] = created as [string, ...string[]];
  });

  describe('labels', () => {
    it('are created, put on a card, shown on card, board and history, and taken off', async () => {
      const b = await label('b 10');
      const a = await label('B 9');
      expect(b).toEqual({ id: b.id, name: 'b 10', color: 'red' });
      for (const l of [b, a]) await trainer.put(on(cards[0]!, l.id)).expect(204);
      // Again changes nothing.
      await manager.put(on(cards[0]!, a.id)).expect(204);

      expect((await card(cards[0]!)).labels).toEqual([a, b]);
      const board = (await trainer.get(`${URL}/boards/${h.generationId}`).expect(200))
        .body as FollowupBoard;
      expect(board.cards.map((c) => c.labels)).toEqual([[a, b], []]);
      expect(await list()).toEqual([
        { ...a, cards: 1 },
        { ...b, cards: 1 },
      ]);

      await manager.delete(on(cards[0]!, a.id)).expect(204);
      await manager.delete(on(cards[0]!, a.id)).expect(204);
      expect((await card(cards[0]!)).labels).toEqual([b]);
      expect(await labelEvents(cards[0]!)).toEqual([
        ['LABEL_REMOVED', a.id],
        ['LABEL_ADDED', a.id],
        ['LABEL_ADDED', b.id],
      ]);

      const [added] = await audits('followup.card.label_added');
      expect(added).toMatchObject({ entityType: 'followup_card', actorUserId: trainerId });
      expect(Object.keys(added!.metadata as object).toSorted()).toEqual([
        'cardId',
        'generationId',
        'labelId',
        'studentId',
      ]);
      expect(await audits('followup.card.label_removed')).toHaveLength(1);
      const created = await audits('followup.label.created');
      expect(created.map((r) => [r.entityId, r.metadata])).toEqual([
        [b.id, { labelId: b.id }],
        [a.id, { labelId: a.id }],
      ]);
    });

    it('are for Trainer, Manager and Coordinator; Admin, student and nobody else', async () => {
      const coordinator = await staff('c-coordinator', 'COORDINATOR');
      for (const [i, as] of [trainer, manager, coordinator.as].entries()) {
        const { id } = (await create(`Role ${i}`, 'blue', as).expect(201)).body as FollowupLabel;
        await as.put(on(cards[0]!, id)).expect(204);
        await as.delete(on(cards[0]!, id)).expect(204);
        await as.delete(`${URL}/labels/${id}?cards=0`).expect(204);
      }
      const { id } = await label('Kept');
      const admin = await staff('d-admin', 'ADMIN');
      const user = await h.ctx.prisma.user.findUniqueOrThrow({ where: { username: 'GEN26-0009' } });
      const student = api(await insertSession(h.ctx, user.id));
      for (const as of [admin.as, student]) {
        for (const res of [
          await as.get(`${URL}/labels`),
          await create('Other', 'red', as),
          await as.delete(`${URL}/labels/${id}?cards=0`),
          await as.put(on(cards[0]!, id)),
          await as.delete(on(cards[0]!, id)),
        ]) {
          expect(codeOf(res)).toEqual([403, 'FORBIDDEN']);
        }
      }
      expect(names(await list())).toEqual(['Kept']);
    });

    it('have one name whatever its capitals and spaces, also for two at once', async () => {
      const first = await label('  Family   visit ');
      expect(first.name).toBe('Family visit');
      for (const name of ['family VISIT', 'Family visit', 'Family\u00a0visit']) {
        const res = await create(name, 'blue');
        expect(codeOf(res)).toEqual([409, 'LABEL_EXISTS']);
        expect(res.body.error.labelId).toBe(first.id);
        expect(res.text).not.toMatch(/visit/i);
      }
      // Composed and decomposed letters are one name.
      const both = await Promise.all([create('Caf\u00e9'), create('CAFE\u0301', 'red', manager)]);
      expect(both.map((r) => r.status).toSorted()).toEqual([201, 409]);
      const made = both.find((r) => r.status === 201)!.body as FollowupLabel;
      expect(both.find((r) => r.status === 409)!.body.error).toMatchObject({
        code: 'LABEL_EXISTS',
        labelId: made.id,
      });
      // The name is free again once the label is deleted.
      await trainer.delete(`${URL}/labels/${first.id}?cards=0`).expect(204);
      expect((await label('family visit')).id).not.toBe(first.id);
    });

    it('have a visible name of 1 to 40 characters and a known colour', async () => {
      for (const name of [
        '',
        '   ',
        '\u200b',
        'a\tb',
        'a\u0007',
        'a\u0000',
        'a\u202eb',
        '\u2066a',
      ]) {
        expect([name, ...codeOf(await create(name))]).toEqual([name, 400, 'VALIDATION_FAILED']);
      }
      for (const name of ['a'.repeat(41), 5, null, ['x']]) {
        expect(codeOf(await create(name))).toEqual([400, 'VALIDATION_FAILED']);
      }
      for (const color of ['#ff0000', 'black', null, 1]) {
        expect(codeOf(await create('x', color))).toEqual([400, 'VALIDATION_FAILED']);
      }
      expect((await label('😀'.repeat(40))).name).toBe('😀'.repeat(40));
      expect((await label('ត្រូវការ\u200bជំនួយ')).name).toBe('ត្រូវការ\u200bជំនួយ');
    });

    it(`stop at ${FOLLOWUP_LABELS_MAX}, also for two at once; a deleted one does not count`, async () => {
      const seeded = await seedLabels(FOLLOWUP_LABELS_MAX - 1);
      const both = await Promise.all([create('Last A'), create('Last B', 'red', manager)]);
      expect(both.map((r) => codeOf(r)).toSorted()).toEqual([
        [201, undefined],
        [409, 'LABEL_LIMIT'],
      ]);
      // The same name says so, not that the list is full.
      expect(codeOf(await create('seeded 1'))).toEqual([409, 'LABEL_EXISTS']);
      await trainer.delete(`${URL}/labels/${seeded[0]!.id}?cards=0`).expect(204);
      await label('Room again');
    });

    it(`stop at ${FOLLOWUP_CARD_LABELS_MAX} on a card, also for two at once`, async () => {
      const [first, second, ...rest] = await seedLabels(FOLLOWUP_CARD_LABELS_MAX + 1);
      await h.ctx.prisma.followupCardLabel.createMany({
        data: rest.map((l) => ({ cardId: cards[0]!, labelId: l.id, addedBy: trainerId })),
      });
      const both = await Promise.all([
        trainer.put(on(cards[0]!, first!.id)),
        manager.put(on(cards[0]!, second!.id)),
      ]);
      expect(both.map((r) => codeOf(r)).toSorted()).toEqual([
        [204, undefined],
        [409, 'LABEL_LIMIT'],
      ]);
      await trainer.put(on(cards[0]!, rest[0]!.id)).expect(204);
      expect((await card(cards[0]!)).labels).toHaveLength(FOLLOWUP_CARD_LABELS_MAX);
    });

    it('deleting one takes it off every card that can change, and leaves a read-only board', async () => {
      const gone = await label('Gone');
      const stays = await label('Stays');
      for (const id of [...cards, oldCard]) {
        for (const l of [gone, stays]) await trainer.put(on(id, l.id)).expect(204);
      }
      await manager.post(`${URL}/cards/${cards[1]!}/move`, { to: 'MOVED_OUT' }).expect(200);
      await graduateOld();
      expect(await list()).toEqual([
        { ...gone, cards: 2 },
        { ...stays, cards: 2 },
      ]);
      await trainer.delete(`${URL}/labels/${gone.id}?cards=2`).expect(204);

      expect(names(await list())).toEqual(['Stays']);
      for (const id of cards) {
        expect((await card(id)).labels).toEqual([stays]);
        const [last] = await events(id);
        expect(last).toMatchObject({
          type: 'LABEL_REMOVED',
          label: gone,
          actor: { id: trainerId },
        });
      }
      expect((await card(oldCard)).labels).toEqual([gone, stays]);
      expect((await labelEvents(oldCard)).map(([type]) => type)).toEqual([
        'LABEL_ADDED',
        'LABEL_ADDED',
      ]);
      const deleted = await audits('followup.label.deleted');
      expect(deleted.map((r) => r.metadata)).toEqual([{ labelId: gone.id, cards: 2 }]);

      // Gone for every use; still removable where it stayed, once that board can change again.
      expect(codeOf(await trainer.delete(`${URL}/labels/${gone.id}?cards=2`))).toEqual([
        404,
        'NOT_FOUND',
      ]);
      expect(codeOf(await trainer.put(on(cards[0]!, gone.id)))).toEqual([404, 'NOT_FOUND']);
      await graduateOld(null);
      await trainer.delete(on(oldCard, gone.id)).expect(204);
      expect((await card(oldCard)).labels).toEqual([stays]);
    });

    it('cannot change on a graduated or archived board; a moved-out card can', async () => {
      const { id } = await label('Label');
      await trainer.put(on(oldCard, id)).expect(204);
      const other = await label('Other');
      const changes = [
        () => trainer.put(on(oldCard, other.id)),
        () => manager.delete(on(oldCard, id)),
      ];
      await graduateOld();
      for (const change of changes) {
        expect(codeOf(await change())).toEqual([409, 'GENERATION_GRADUATED']);
      }
      await h.ctx.prisma.generation.update({
        where: { id: oldGeneration },
        data: { status: 'ARCHIVED' },
      });
      for (const change of changes) {
        expect(codeOf(await change())).toEqual([409, 'GENERATION_ARCHIVED']);
      }
      expect(await labelEvents(oldCard)).toEqual([['LABEL_ADDED', id]]);

      await manager.post(`${URL}/cards/${cards[0]!}/move`, { to: 'MOVED_OUT' }).expect(200);
      await trainer.put(on(cards[0]!, id)).expect(204);
      await trainer.delete(on(cards[0]!, id)).expect(204);
    });

    it('404 for unknown ids and 400 for malformed ones', async () => {
      const { id } = await label('Label');
      for (const url of [on(ZERO, id), on(cards[0]!, ZERO)]) {
        expect(codeOf(await trainer.put(url))).toEqual([404, 'NOT_FOUND']);
        expect(codeOf(await trainer.delete(url))).toEqual([404, 'NOT_FOUND']);
        expect((await trainer.put(url.replace(ZERO, 'nope'))).status).toBe(400);
      }
      expect(codeOf(await trainer.delete(`${URL}/labels/${ZERO}?cards=0`))).toEqual([
        404,
        'NOT_FOUND',
      ]);
    });

    it('are deleted only with the number of cards the user saw', async () => {
      const { id } = await label('Label');
      const del = (query: string) => trainer.delete(`${URL}/labels/${id}${query}`);
      await trainer.put(on(cards[0]!, id)).expect(204);
      await trainer.put(on(oldCard, id)).expect(204);
      await graduateOld();
      for (const query of [
        '',
        '?cards=',
        '?cards=-1',
        '?cards=1.5',
        '?cards=x',
        '?cards=1&cards=1',
        '?cards=1&all=true',
      ]) {
        expect([query, ...codeOf(await del(query))]).toEqual([query, 400, 'VALIDATION_FAILED']);
      }
      // The read-only board does not count.
      for (const seen of [0, 2]) {
        const res = await del(`?cards=${seen}`);
        expect(codeOf(res)).toEqual([409, 'LABEL_CHANGED']);
      }
      expect(await list()).toMatchObject([{ id, cards: 1 }]);
      expect((await card(cards[0]!)).labels).toHaveLength(1);
      expect(await labelEvents(cards[0]!)).toEqual([['LABEL_ADDED', id]]);
      expect(await audits('followup.label.deleted')).toEqual([]);
      await del('?cards=1').expect(204);
      expect(await list()).toEqual([]);
    });

    it('adding, removing and deleting at once: no error, and no card keeps a deleted label', async () => {
      const db = h.ctx.prisma;
      const statuses: number[] = [];
      for (let round = 0; round < 6; round++) {
        const labels = [await label(`Race ${round} a`), await label(`Race ${round} b`)];
        const results = await Promise.all([
          ...labels.flatMap((l) => cards.map((c) => trainer.put(on(c, l.id)))),
          ...labels.map((l) => manager.delete(on(cards[0]!, l.id))),
          ...labels.map((l) => manager.delete(`${URL}/labels/${l.id}?cards=${round % 3}`)),
        ]);
        for (const res of results.slice(0, -2)) expect([204, 404]).toContain(res.status);
        for (const res of results.slice(-2)) {
          expect([204, 409]).toContain(res.status);
          statuses.push(res.status);
        }
        await clearRateLimits(h.ctx);
      }
      expect(statuses).toHaveLength(12);
      expect(
        await db.followupCardLabel.count({ where: { label: { deletedAt: { not: null } } } }),
      ).toBe(0);
      // The history adds up: added once more than removed exactly where the label is still on.
      for (const id of cards) {
        const types = (await labelEvents(id)).map(([type]) => type);
        const added = types.filter((t) => t === 'LABEL_ADDED').length;
        const left = await db.followupCardLabel.count({ where: { cardId: id } });
        expect(added - (types.length - added)).toBe(left);
      }
    });

    it('deleting one that is on many cards runs the same number of queries', async () => {
      const counter = installQueryCounter(h.ctx.app);
      const one = await label('On one');
      const many = await label('On many');
      await trainer.put(on(cards[0]!, one.id)).expect(204);
      const students = await h.ctx.prisma.student.findMany({
        where: { generationId: h.generationId, followupCard: null },
        select: { id: true },
      });
      await h.ctx.prisma.followupCard.createMany({
        data: students.map((s) => ({ studentId: s.id, reason: 'x', createdBy: trainerId })),
      });
      const all = await h.ctx.prisma.followupCard.findMany({
        where: { id: { not: oldCard } },
        select: { id: true },
      });
      expect(all.length).toBeGreaterThan(2);
      await h.ctx.prisma.followupCardLabel.createMany({
        data: all.map((c) => ({ cardId: c.id, labelId: many.id, addedBy: trainerId })),
      });
      const a = await counter.measure(() =>
        trainer.delete(`${URL}/labels/${one.id}?cards=1`).expect(204),
      );
      const b = await counter.measure(() =>
        trainer.delete(`${URL}/labels/${many.id}?cards=${all.length}`).expect(204),
      );
      expect(b.queries).toBe(a.queries);
      expect(await h.ctx.prisma.followupCardEvent.count({ where: { labelId: many.id } })).toBe(
        all.length,
      );
    });

    it('allows 60 changes a minute for one user', async () => {
      const { id } = await label('Label');
      for (let i = 0; i < 59; i++) await trainer.put(on(cards[0]!, id)).expect(204);
      for (const res of [
        await trainer.put(on(cards[0]!, id)),
        await create('Another'),
        await trainer.delete(`${URL}/labels/${id}?cards=0`),
      ]) {
        expect(codeOf(res)).toEqual([429, 'RATE_LIMITED']);
      }
      expect(await list()).toHaveLength(1);
    });
  });

  describe('formatted comments', () => {
    it('keep the document and the plain text, also of earlier versions', async () => {
      const added = (await trainer.post(comments(), { doc: bold('one') }).expect(201))
        .body as FollowupComment;
      expect(added).toMatchObject({ body: 'one\n- item', doc: bold('one') });
      // The same document again; then the same text with other formatting.
      await trainer.patch(`${URL}/comments/${added.id}`, { doc: bold('one') }).expect(200);
      expect(await versions(added.id)).toEqual([]);
      const plain = textDoc('one\n- item');
      const edited = await trainer.patch(`${URL}/comments/${added.id}`, { doc: plain }).expect(200);
      expect(edited.body).toMatchObject({ body: 'one\n- item', doc: plain });
      expect(edited.body.editedAt).not.toBeNull();
      expect(await versions(added.id)).toMatchObject([{ body: 'one\n- item', doc: bold('one') }]);
      const { data } = (await manager.get(comments()).expect(200)).body as {
        data: FollowupComment[];
      };
      expect(data).toMatchObject([{ id: added.id, doc: plain, isOwn: false }]);
    });

    it('show the 50 latest earlier versions; every version stays', async () => {
      const { id } = (await trainer.post(comments(), { doc: textDoc('now') }).expect(201))
        .body as FollowupComment;
      await h.ctx.prisma.followupCommentVersion.createMany({
        data: Array.from({ length: 52 }, (_, i) => ({
          commentId: id,
          body: `text ${i + 1}`,
          replacedAt: new Date(Date.UTC(2026, 11, 1, 0, i)),
        })),
      });
      const shown = await versions(id);
      expect(shown).toHaveLength(50);
      expect([shown[0]!.body, shown[49]!.body]).toEqual(['text 52', 'text 3']);
      expect(await h.ctx.prisma.followupCommentVersion.count()).toBe(52);
    });

    it('a Markdown comment of before has no document, and keeps its text when edited', async () => {
      const { id } = await h.ctx.prisma.followupComment.create({
        data: { cardId: cards[0]!, authorId: trainerId, body: 'an **old** one' },
      });
      const { data } = (await trainer.get(comments()).expect(200)).body as {
        data: FollowupComment[];
      };
      expect(data).toMatchObject([{ id, body: 'an **old** one', doc: null }]);
      // Also with exactly the same text: it was Markdown, now it is a document.
      const doc = textDoc('an **old** one');
      const edited = await trainer.patch(`${URL}/comments/${id}`, { doc }).expect(200);
      expect(edited.body).toMatchObject({ body: 'an **old** one', doc });
      expect(await versions(id)).toMatchObject([{ body: 'an **old** one', doc: null }]);
    });

    it('may be as large as the limit; other routes keep the smaller body', async () => {
      // Little text, much formatting: near FOLLOWUP_DOC_LIMITS.bytes and over the usual 100 kB.
      const href = `https://example.org/${'a'.repeat(1_900)}`;
      const word = (text: string) => ({
        type: 'text' as const,
        text,
        marks: [{ type: 'link' as const, attrs: { href } }],
      });
      const large = (n: number): FollowupDoc => ({
        type: 'doc',
        content: [{ type: 'paragraph', content: Array.from({ length: n }, () => word('ខ្មែរ')) }],
      });
      const words = Math.floor(FOLLOWUP_DOC_LIMITS.bytes / sizeOf(large(1)));
      expect(sizeOf(large(words))).toBeGreaterThan(130_000);
      const { id } = (await trainer.post(comments(), { doc: large(words) }).expect(201)).body;
      await trainer.patch(`${URL}/comments/${id}`, { doc: large(words - 1) }).expect(200);
      const over = await trainer.post(comments(), { doc: large(words + 20) });
      expect(codeOf(over)).toEqual([413, 'PAYLOAD_TOO_LARGE']);
      const reason = await trainer.patch(`${URL}/cards/${cards[0]!}`, {
        reason: 'a'.repeat(110_000),
      });
      expect(codeOf(reason)).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    });

    it('fit the database at the limit of nodes', async () => {
      const content = Array.from({ length: FOLLOWUP_DOC_LIMITS.nodes / 2 - 1 }, () => ({
        type: 'text' as const,
        text: 'a',
        marks: [{ type: 'bold' as const }],
      }));
      const doc: FollowupDoc = { type: 'doc', content: [{ type: 'paragraph', content }] };
      expect(sizeOf(doc)).toBeGreaterThan(120_000);
      await trainer.post(comments(), { doc }).expect(201);
    });

    it('refuse a deeply nested body with 422, not 500', async () => {
      // As text: the test client cannot write it either.
      const depth = 70_000;
      const res = await session.agent
        .post(comments())
        .set('Origin', WEB_ORIGIN)
        .set('X-CSRF-Token', session.csrf)
        .set('Content-Type', 'application/json')
        .send(`{"doc":{"type":"doc","content":${'['.repeat(depth)}${']'.repeat(depth)}}}`);
      expect(codeOf(res)).toEqual([422, 'COMMENT_FORMAT_NOT_ALLOWED']);
      expect(await h.ctx.prisma.followupComment.count()).toBe(0);
    });
  });
});
