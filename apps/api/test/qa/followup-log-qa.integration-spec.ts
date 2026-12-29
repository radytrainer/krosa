/* eslint-disable -- QA suite: uses expect messages, console evidence and supertest .expect() */
import fs from 'node:fs';
import { createOwnerTestClient } from '@ssrs/database/testing';
import type { Response } from 'supertest';
import { api, insertSession, seedUser, WEB_ORIGIN } from '../support/test-app.js';
import { textDoc } from '../support/comment-doc.js';
import { ADMIN_V1, createHarness, type Harness } from './support.js';

/**
 * QA: no follow-up reason, comment or search text reaches the API log (docs/security.md,
 * decisions.md FC7), at level debug. In a file of its own: the capture needs the first app of the
 * process to log. Invented texts only.
 */
const URL = `${ADMIN_V1}/followup`;
const REASON = 'Zq-qa-reason-51c2';
const COMMENT = 'Zq-qa-comment-88de';

const codeOf = (r: Response) => [r.status, (r.body as { error?: { code?: string } }).error?.code];

describe('QA follow-up: the API log', () => {
  let h: Harness;
  const lines: string[] = [];
  const realWriteSync = fs.writeSync;
  const realStdout = process.stdout.write.bind(process.stdout);

  beforeAll(async () => {
    // pino writes fd 1 through fs.writeSync; Nest's own logger through process.stdout.
    (fs as { writeSync: unknown }).writeSync = ((fd: number, data: unknown, ...rest: unknown[]) => {
      if (fd !== 1 && fd !== 2) {
        return (realWriteSync as (...a: unknown[]) => number)(fd, data, ...rest);
      }
      lines.push(typeof data === 'string' ? data : Buffer.from(data as Uint8Array).toString());
      return typeof data === 'string' ? Buffer.byteLength(data) : (data as Uint8Array).length;
    }) as typeof fs.writeSync;
    process.stdout.write = ((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    // Prisma prints its errors on the console, which vitest keeps apart from process.stdout.
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.join(' ')));
    }
    h = await createHarness({ env: { LOG_LEVEL: 'debug' } });
    await h.reset();
    await h.importSheet(undefined, { release: false });
  });
  afterAll(async () => {
    await h.close();
    vi.restoreAllMocks();
    (fs as { writeSync: unknown }).writeSync = realWriteSync;
    process.stdout.write = realStdout;
  });

  it('holds no reason, comment or search text: created, edited, refused, unreadable or failed', async () => {
    const { id } = await seedUser(h.ctx, {
      username: 'q-trainer',
      password: '',
      passwordHash: 'unused',
      role: 'STAFF',
      staffRole: 'TRAINER',
    });
    const session = await insertSession(h.ctx, id);
    const t = api(session);
    const [s1, s2] = (
      await h.ctx.prisma.student.findMany({ orderBy: { studentCode: 'asc' }, take: 2 })
    ).map((s) => s.id);
    lines.length = 0;

    const card = (await t.post(`${URL}/cards`, { studentId: s1, doc: textDoc(REASON) }).expect(201))
      .body;
    const comments = `${URL}/cards/${card.id}/comments`;
    const c = (await t.post(comments, { doc: textDoc(COMMENT) }).expect(201)).body;
    await t.patch(`${URL}/comments/${c.id}`, { doc: textDoc(`${COMMENT} edited`) }).expect(200);
    await t.patch(`${URL}/cards/${card.id}`, { doc: textDoc(`${REASON} edited`) }).expect(200);
    await t.get(`${URL}/cards/${card.id}`).expect(200);
    await t.get(comments).expect(200);
    await t.get(`${URL}/students?q=${COMMENT}`).expect(200);
    const label = { name: 'Zq-qa-label-30f7', color: 'red' };
    const { id: labelId } = (await t.post(`${URL}/labels`, label).expect(201)).body;
    await t.post(`${URL}/labels`, label).expect(409);
    await t.post(`${URL}/labels`, { ...label, name: 'Zq-\u202e' }).expect(400);
    await t.put(`${URL}/cards/${card.id}/labels/${labelId}`).expect(204);
    await t.get(`${URL}/labels`).expect(200);
    await t.delete(`${URL}/labels/${labelId}?cards=1`).expect(204);
    // Refused: too long, a node that is not allowed, a second card.
    await t.patch(`${URL}/cards/${card.id}`, { doc: textDoc(REASON.repeat(100)) }).expect(400);
    await t.post(comments, { doc: { type: COMMENT, content: [] } }).expect(422);
    await t.post(`${URL}/cards`, { studentId: s1, doc: textDoc(REASON) }).expect(409);
    // A body that is not JSON: the parser's own message quotes it.
    const broken = await session.agent
      .post(comments)
      .set('Origin', WEB_ORIGIN)
      .set('X-CSRF-Token', session.csrf)
      .set('Content-Type', 'application/json')
      .send(`{"doc": ${COMMENT}}`);
    // Its answer quotes a piece of the text to the person who sent it; the log must not.
    expect(broken.status).toBe(400);
    // The database refuses the row: the error is logged, without the row.
    const owner = createOwnerTestClient();
    await owner.$executeRawUnsafe(
      `ALTER TABLE followup_comments ADD CONSTRAINT tmp_qa_c CHECK (body NOT LIKE '%DBFAIL%')`,
    );
    await owner.$executeRawUnsafe(
      `ALTER TABLE followup_cards ADD CONSTRAINT tmp_qa_r CHECK (reason NOT LIKE '%DBFAIL%')`,
    );
    try {
      for (const res of [
        await t.post(comments, { doc: textDoc(`${COMMENT} DBFAIL`) }),
        await t.patch(`${URL}/comments/${c.id}`, { doc: textDoc(`${COMMENT} DBFAIL`) }),
        await t.post(`${URL}/cards`, { studentId: s2, doc: textDoc(`${REASON} DBFAIL`) }),
        await t.patch(`${URL}/cards/${card.id}`, { doc: textDoc(`${REASON} DBFAIL`) }),
      ]) {
        expect(codeOf(res)).toEqual([500, 'INTERNAL_ERROR']);
        expect(res.text).not.toContain('Zq-');
      }
    } finally {
      await owner.$executeRawUnsafe('ALTER TABLE followup_comments DROP CONSTRAINT tmp_qa_c');
      await owner.$executeRawUnsafe('ALTER TABLE followup_cards DROP CONSTRAINT tmp_qa_r');
      await owner.$disconnect();
    }

    const log = lines.join('');
    // The capture works: the requests and the four errors are there.
    expect(log).toContain(comments);
    expect(log.split('Unhandled exception').length - 1).toBe(4);
    expect(log.split('Invalid `').length - 1).toBeGreaterThanOrEqual(4);
    expect(log).toContain('q=[REDACTED]');
    const leaks = lines.filter((l) => l.includes('Zq-')).map((l) => l.slice(0, 600));
    expect(leaks).toEqual([]);
  });
});
