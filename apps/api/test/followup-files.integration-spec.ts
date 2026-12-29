import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { FollowupAttachmentStatus, Prisma } from '@ssrs/database';
import { createOwnerTestClient } from '@ssrs/database/testing';
import {
  FOLLOWUP_FILE_MAX_BYTES,
  type FollowupBoard,
  type FollowupCard,
  type FollowupFile,
  type FollowupFiles,
} from '@ssrs/shared';
import type { FileStorage } from '@ssrs/storage';
import sharp from 'sharp';
import request, { type Response } from 'supertest';
import { textDoc } from './support/comment-doc.js';
import { AuditService } from '../src/audit/audit.service.js';
import { FollowupUploadInterceptor } from '../src/followup-cards/followup-files.controller.js';
import { FOLLOWUP_STORAGE } from '../src/followup-cards/followup-files.service.js';
import { generateApiKey, hashApiKey } from '../src/integration/integration-key.js';
import { createHarness, type Api, type Harness } from './qa/support.js';
import { DOCX, docx, macroDocx, pdf } from './support/office-files.js';
import {
  api,
  createTestApp,
  insertSession,
  seedUser,
  WEB_ORIGIN,
  type LoggedIn,
  type SeedUserOptions,
} from './support/test-app.js';

/** Photo and files of a follow-up card (docs/plan-student-followup.md §7). Invented files only. */
const URL = '/api/v1/admin/followup';
const CODES = ['PNC2027-001', 'PNC2027-002'] as const;
const ZERO = '00000000-0000-4000-8000-000000000000';
const NAME = 'លិខិត Zq-name.pdf';
const DAY = 24 * 60 * 60_000;
const KEY = generateApiKey();

const codeOf = (res: Response) => [
  res.status,
  (res.body as { error?: { code: string } }).error?.code,
];
const photoBytes = () =>
  sharp({ create: { width: 30, height: 20, channels: 3, background: '#336699' } })
    .jpeg()
    .toBuffer();

const cookie = (who: Staff) =>
  [...who.session.cookies].map(([name, { value }]) => `${name}=${value}`).join('; ');

/** Until another transaction waits for a lock. */
const waitForBlocked = (tx: Prisma.TransactionClient) =>
  expect
    .poll(
      async () =>
        (
          await tx.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`
        )[0]!.n,
      { timeout: 4_000 },
    )
    .toBeGreaterThan(0);

interface Staff {
  id: string;
  session: LoggedIn;
  as: Api;
}

describe('Follow-up files (integration)', () => {
  let dir: string;
  let h: Harness;
  let storage: FileStorage;
  let manager: Staff;
  let trainer: Staff;
  let ids: string[];
  let cardId: string;

  const staff = async (username: string, staffRole: SeedUserOptions['staffRole']) => {
    const { id } = await seedUser(h.ctx, {
      username,
      password: '',
      passwordHash: 'unused',
      role: 'STAFF',
      staffRole,
    });
    const session = await insertSession(h.ctx, id);
    return { id, session, as: api(session) };
  };
  const upload = (
    who: Staff,
    query: string,
    bytes: Buffer,
    name = NAME,
    card = cardId,
  ): request.Test =>
    who.session.agent
      .post(`${URL}/cards/${card}/files?${query}`)
      .set('Origin', WEB_ORIGIN)
      .set('X-CSRF-Token', who.session.csrf)
      .attach('file', bytes, { filename: name, contentType: 'application/x-ignored' });
  const list = async (who = manager) =>
    (await who.as.get(`${URL}/cards/${cardId}/files`).expect(200)).body as FollowupFiles;
  /** A file row (and its bytes) without the upload route, which has a limit per minute. */
  const seed = async (
    status: FollowupAttachmentStatus = 'CLEAN',
    data: { kind?: 'PHOTO' | 'FILE'; deletedDaysAgo?: number } = {},
  ) => {
    const { kind = 'FILE', deletedDaysAgo } = data;
    const bytes = kind === 'PHOTO' ? await photoBytes() : pdf();
    const { id } = await h.ctx.prisma.followupAttachment.create({
      data: {
        cardId,
        kind,
        status,
        fileName: NAME,
        contentType: kind === 'PHOTO' ? 'image/jpeg' : 'application/pdf',
        sizeBytes: bytes.length,
        uploadedBy: trainer.id,
        ...(deletedDaysAgo === undefined
          ? {}
          : { deletedAt: new Date(Date.now() - deletedDaysAgo * DAY), deletedBy: manager.id }),
      },
    });
    await storage.put(id, bytes, 'application/pdf');
    return id;
  };
  const row = (id: string) => h.ctx.prisma.followupAttachment.findUniqueOrThrow({ where: { id } });
  const stored = (id: string) => join(dir, 'followup', id);
  const replace = async () => upload(manager, 'kind=PHOTO&replace=true', await photoBytes());
  const queue = () =>
    h.ctx.prisma.$queryRaw<{ id: string; due: boolean }[]>`
      SELECT attachment_id AS id, queued_at <= now() AS due FROM followup_file_deletions`;
  /** Runs `after` once the new bytes are stored. */
  const afterPut = (after: (id: string) => Promise<unknown>) => {
    const put = storage.put.bind(storage);
    const seen = { id: '' };
    vi.spyOn(storage, 'put').mockImplementationOnce(async (id, bytes, type) => {
      seen.id = id;
      await put(id, bytes, type);
      await after(id);
    });
    return seen;
  };
  const audits = (action = 'followup.file.') =>
    h.ctx.prisma.auditLog.findMany({
      where: { action: { startsWith: action } },
      orderBy: { id: 'asc' },
    });
  const history = async () =>
    (
      (await manager.as.get(`${URL}/cards/${cardId}/events`).expect(200)).body.data as {
        type: string;
        file: unknown;
      }[]
    )
      .filter((e) => e.type !== 'ADDED')
      .toReversed();

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ssrs-followup-files-'));
    h = await createHarness({
      env: {
        FOLLOWUP_FILES_STORAGE: 'local',
        FOLLOWUP_FILES_DIR: dir,
        INTEGRATION_API_KEY_HASHES: hashApiKey(KEY),
        INTEGRATION_STUDENT_RESULTS_ENABLED: 'true',
      },
    });
    storage = h.ctx.app.get<FileStorage>(FOLLOWUP_STORAGE);
  });
  afterAll(async () => {
    await h.close();
    await rm(dir, { recursive: true, force: true });
  });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    await h.reset();
    await h.importSheet(undefined, { release: false });
    manager = await staff('b-manager', 'MANAGER');
    trainer = await staff('b-trainer', 'TRAINER');
    const rows = await h.ctx.prisma.student.findMany({
      where: { studentCode: { in: [...CODES] } },
      orderBy: { studentCode: 'asc' },
    });
    ids = rows.map((r) => r.id);
    const card = await trainer.as
      .post(`${URL}/cards`, { studentId: ids[0], doc: textDoc('Invented reason') })
      .expect(201);
    cardId = (card.body as FollowupCard).id;
  });

  describe('upload', () => {
    it('stores a photo and a file, lists them, and records ids only', async () => {
      const file = (await upload(trainer, 'kind=FILE', pdf(), `C:\\tmp\\${NAME}`).expect(201))
        .body as FollowupFile;
      expect(file).toEqual({
        id: expect.any(String),
        kind: 'FILE',
        status: 'SCANNING',
        name: NAME,
        contentType: 'application/pdf',
        sizeBytes: pdf().length,
        uploadedBy: { id: trainer.id, name: 'b-trainer' },
        createdAt: expect.any(String),
      });
      expect(await readFile(stored(file.id))).toEqual(pdf());
      const photo = (await upload(trainer, 'kind=PHOTO', await photoBytes(), 'me.png').expect(201))
        .body as FollowupFile;
      expect(photo).toMatchObject({ kind: 'PHOTO', name: 'me.jpg', contentType: 'image/jpeg' });
      expect((await readFile(stored(photo.id))).length).toBe(photo.sizeBytes);

      expect(await list(trainer)).toEqual({ enabled: true, photo, files: [file] });
      expect(await history()).toMatchObject([
        { type: 'FILE_ADDED', file: { id: file.id, kind: 'FILE', name: NAME } },
        { type: 'FILE_ADDED', file: { id: photo.id, kind: 'PHOTO', name: 'me.jpg' } },
      ]);
      const entries = await audits();
      expect(entries.map((a) => [a.action, a.actorUserId, a.entityId, a.metadata])).toEqual(
        [file, photo].map((f) => [
          'followup.file.uploaded',
          trainer.id,
          cardId,
          {
            studentId: ids[0],
            generationId: h.generationId,
            cardId,
            attachmentId: f.id,
            kind: f.kind,
          },
        ]),
      );
      // The list is a view of the card: one entry per user in five minutes.
      expect(
        (await audits('followup.card.viewed')).filter((a) => a.actorUserId === trainer.id),
      ).toHaveLength(1);
      expect(JSON.stringify(await audits(''))).not.toContain('Zq-name');
    });

    it('accepts exactly 10 MB and refuses one byte more, a wrong type, macros and nonsense', async () => {
      const big = Buffer.alloc(FOLLOWUP_FILE_MAX_BYTES + 1);
      pdf().copy(big);
      const refused = async (res: request.Test) => codeOf(await res);
      expect(await refused(upload(trainer, 'kind=FILE', big))).toEqual([413, 'FILE_TOO_LARGE']);
      const invalid = [422, 'FILE_TYPE_NOT_ALLOWED'];
      expect(await refused(upload(trainer, 'kind=FILE', Buffer.from('MZ'), 'a.pdf'))).toEqual(
        invalid,
      );
      expect(await refused(upload(trainer, 'kind=PHOTO', pdf(), 'a.jpg'))).toEqual(invalid);
      expect(await refused(upload(trainer, 'kind=FILE', macroDocx()))).toEqual([
        422,
        'FILE_HAS_MACROS',
      ]);
      expect(await refused(upload(trainer, 'kind=FILE', Buffer.from('PK\u0003\u0004')))).toEqual([
        422,
        'FILE_INVALID',
      ]);
      for (const query of ['', 'kind=OTHER', 'kind=FILE&replace=yes', 'kind=FILE&replace=true']) {
        expect((await upload(manager, query, pdf())).status).toBe(400);
      }
      expect((await trainer.as.post(`${URL}/cards/${cardId}/files?kind=FILE`)).status).toBe(400);
      expect(
        (await upload(trainer, 'kind=FILE', pdf()).attach('file', pdf(), 'two.pdf')).status,
      ).toBe(400);
      expect(codeOf(await upload(trainer, 'kind=FILE', pdf(), NAME, ZERO))).toEqual([
        404,
        'NOT_FOUND',
      ]);
      expect(await h.ctx.prisma.followupAttachment.count()).toBe(0);
      expect(await audits()).toEqual([]);

      await upload(trainer, 'kind=FILE', big.subarray(0, FOLLOWUP_FILE_MAX_BYTES)).expect(201);
      const word = await upload(trainer, 'kind=FILE', docx(), 'a.exe').expect(201);
      expect(word.body).toMatchObject({ name: 'a.docx', contentType: DOCX });
    });

    it('allows 20 uploads a minute per user', async () => {
      const codes: number[] = [];
      for (let i = 0; i < 21; i++) {
        codes.push((await upload(trainer, 'kind=FILE', Buffer.from('x'))).status);
      }
      expect(codes).toEqual([...Array.from({ length: 20 }, () => 422), 429]);
      expect((await upload(manager, 'kind=FILE', pdf())).status).toBe(201);
    });

    it('stops at 20 files, also when uploads arrive together', async () => {
      for (let i = 0; i < 19; i++) await seed();
      // These do not count.
      await seed('BLOCKED');
      await seed('FAILED');
      await seed('CLEAN', { deletedDaysAgo: 1 });
      await seed('CLEAN', { kind: 'PHOTO' });
      const results = await Promise.all(
        [trainer, trainer, manager, manager].map((who) => upload(who, 'kind=FILE', pdf())),
      );
      expect(results.map((r) => r.status).toSorted()).toEqual([201, 409, 409, 409]);
      expect(codeOf(results.find((r) => r.status === 409)!)).toEqual([409, 'FILE_LIMIT']);
      expect((await list()).files.filter((f) => f.status !== 'BLOCKED')).toHaveLength(21);
    });

    it('keeps one photo; replacing it needs the right to delete', async () => {
      const old = await seed('CLEAN', { kind: 'PHOTO' });
      const bytes = await photoBytes();
      expect(codeOf(await upload(manager, 'kind=PHOTO', bytes))).toEqual([409, 'PHOTO_EXISTS']);
      expect(codeOf(await upload(trainer, 'kind=PHOTO&replace=true', bytes))).toEqual([
        403,
        'FORBIDDEN',
      ]);
      expect((await list()).photo?.id).toBe(old);

      const { id } = (await upload(manager, 'kind=PHOTO&replace=true', bytes).expect(201))
        .body as FollowupFile;
      const after = await list();
      expect(after).toMatchObject({ photo: { id }, files: [] });
      expect(await row(old)).toMatchObject({ deletedAt: expect.any(Date), deletedBy: manager.id });
      expect((await manager.as.get(`${URL}/files/${old}/photo`)).status).toBe(404);
      expect((await history()).map((e) => [e.type, (e.file as { id: string }).id])).toEqual([
        ['FILE_DELETED', old],
        ['FILE_ADDED', id],
      ]);
      expect((await audits()).map((a) => a.action)).toEqual([
        'followup.file.deleted',
        'followup.file.uploaded',
      ]);

      await h.ctx.prisma.followupAttachment.update({
        where: { id },
        data: { status: 'UPLOADING' },
      });
      expect(codeOf(await upload(manager, 'kind=PHOTO&replace=true', bytes))).toEqual([
        409,
        'FILE_NOT_READY',
      ]);
      // Two at once: one photo in the end.
      await h.ctx.prisma.followupAttachment.update({ where: { id }, data: { status: 'BLOCKED' } });
      const both = await Promise.all([1, 2].map(() => upload(trainer, 'kind=PHOTO', bytes)));
      expect(both.map((r) => r.status).toSorted()).toEqual([201, 409]);
      // The blocked photo stays in the list until someone deletes it.
      expect((await list()).files.map((f) => [f.id, f.status])).toEqual([[id, 'BLOCKED']]);
    });

    it('marks the file failed when the storage fails, and never holds the card meanwhile', async () => {
      vi.spyOn(storage, 'put').mockImplementationOnce(async () => {
        await manager.as.patch(`${URL}/cards/${cardId}`, { doc: textDoc('changed') }).expect(200);
        throw new Error('storage down');
      });
      expect(codeOf(await upload(trainer, 'kind=FILE', pdf()))).toEqual([
        503,
        'STORAGE_UNAVAILABLE',
      ]);
      const { files } = await list();
      expect(files.map((f) => f.status)).toEqual(['FAILED']);
      expect((await manager.as.delete(`${URL}/files/${files[0]!.id}`)).status).toBe(204);
      expect(await list()).toMatchObject({ files: [] });
    });

    it('takes 2 uploads per user and 4 in all at once, and counts one that is cut off no longer', async () => {
      const coordinator = await staff('b-coordinator', 'COORDINATOR');
      const server = h.ctx.app.getHttpServer() as Server;
      if (!server.listening) await once(server.listen(0), 'listening');
      const { port } = server.address() as AddressInfo;
      /** Sends the start of a file and then nothing more. */
      const stall = async (who: Staff) => {
        const socket = connect(port, '127.0.0.1');
        await once(socket, 'connect');
        socket.write(
          [
            `POST ${URL}/cards/${cardId}/files?kind=FILE HTTP/1.1`,
            'Host: localhost',
            `Origin: ${WEB_ORIGIN}`,
            `X-CSRF-Token: ${who.session.csrf}`,
            `Cookie: ${cookie(who)}`,
            'Content-Type: multipart/form-data; boundary=b',
            'Content-Length: 5000',
            '',
            '--b',
            'Content-Disposition: form-data; name="file"; filename="a.pdf"',
            '',
            '%PDF-',
          ].join('\r\n'),
        );
        return socket;
      };
      const uploads = (
        h.ctx.app.get(FollowupUploadInterceptor, { strict: false }) as unknown as {
          uploads: Map<unknown, string>;
        }
      ).uploads;
      const count = (n: number) => expect.poll(() => uploads.size, { timeout: 4_000 }).toBe(n);
      const status = async (who: Staff) => {
        const res = await upload(who, 'kind=FILE', pdf());
        return res.status === 429 ? codeOf(res) : res.status;
      };

      const sockets = [await stall(trainer), await stall(trainer)];
      await count(2);
      const refused = await upload(trainer, 'kind=FILE', pdf());
      expect(codeOf(refused)).toEqual([429, 'RATE_LIMITED']);
      expect(refused.headers['retry-after']).toBe('5');
      expect(await status(manager)).toBe(201);
      sockets.push(await stall(manager), await stall(manager));
      await count(4);
      expect(await status(coordinator)).toEqual([429, 'RATE_LIMITED']);

      sockets.pop()!.destroy();
      await count(3);
      expect(await status(coordinator)).toBe(201);
      for (const socket of sockets) socket.destroy();
      await count(0);
      // Refused and failed uploads leave nothing behind either.
      expect(await status(trainer)).toBe(201);
      expect((await upload(trainer, 'kind=FILE', Buffer.from('x'))).status).toBe(422);
      expect(uploads.size).toBe(0);
      expect(await h.ctx.prisma.followupAttachment.count()).toBe(3);
    });

    describe('a replacement that does not happen', () => {
      let old: string;
      const nothingHappened = async () => {
        expect(await row(old)).toMatchObject({ status: 'CLEAN', deletedAt: null });
        expect(await h.ctx.prisma.followupAttachment.count()).toBe(1);
        expect(await history()).toEqual([]);
        expect(await audits()).toEqual([]);
      };
      beforeEach(async () => {
        old = await seed('CLEAN', { kind: 'PHOTO' });
      });

      it('refused by the check: the old photo stays', async () => {
        const res = await upload(manager, 'kind=PHOTO&replace=true', Buffer.from('MZ'));
        expect(codeOf(res)).toEqual([422, 'FILE_TYPE_NOT_ALLOWED']);
        await nothingHappened();
        expect(await queue()).toEqual([]);
      });

      it('storage fails: the old photo stays and opens, the new bytes are queued', async () => {
        vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('storage down'));
        expect(codeOf(await replace())).toEqual([503, 'STORAGE_UNAVAILABLE']);
        await nothingHappened();
        expect(await queue()).toMatchObject([{ due: true }]);
        await trainer.as.get(`${URL}/files/${old}/photo`).expect(200);
      });

      it('the board becomes read-only meanwhile', async () => {
        let waiting: unknown;
        const seen = afterPut(async () => {
          waiting = await queue();
          await h.ctx.prisma.generation.update({
            where: { id: h.generationId },
            data: { status: 'ARCHIVED' },
          });
        });
        expect(codeOf(await replace())).toEqual([409, 'GENERATION_ARCHIVED']);
        await nothingHappened();
        // For later while the upload runs, now that it failed.
        expect(waiting).toEqual([{ id: seen.id, due: false }]);
        expect(await queue()).toEqual([{ id: seen.id, due: true }]);
      });

      it('the last transaction fails: all of it is undone', async () => {
        const audit = h.ctx.app.get(AuditService);
        const record = audit.record.bind(audit);
        vi.spyOn(audit, 'record').mockImplementation((entry, client) =>
          entry.action === 'followup.file.uploaded'
            ? Promise.reject(new Error('audit down'))
            : record(entry, client),
        );
        const seen = afterPut(() => Promise.resolve());
        expect((await replace()).status).toBe(500);
        await nothingHappened();
        expect(await queue()).toEqual([{ id: seen.id, due: true }]);
      });

      it('the worker removed the new bytes first', async () => {
        afterPut(() => h.ctx.prisma.followupFileDeletion.deleteMany());
        expect(codeOf(await replace())).toEqual([503, 'STORAGE_UNAVAILABLE']);
        await nothingHappened();
      });

      it('someone else replaced the photo meanwhile: theirs stays', async () => {
        let theirs = '';
        const seen = afterPut(async () => {
          theirs = ((await replace()).body as FollowupFile).id;
        });
        expect(codeOf(await replace())).toEqual([409, 'PHOTO_EXISTS']);
        expect((await list()).photo?.id).toBe(theirs);
        expect(await queue()).toEqual([{ id: seen.id, due: true }]);
      });
    });

    it('replaces nothing when there is no photo, or it was deleted meanwhile', async () => {
      const bytes = await photoBytes();
      const { id } = (await upload(manager, 'kind=PHOTO&replace=true', bytes).expect(201))
        .body as FollowupFile;
      const put = storage.put.bind(storage);
      vi.spyOn(storage, 'put').mockImplementationOnce(async (...args) => {
        await manager.as.delete(`${URL}/files/${id}`).expect(204);
        await put(...args);
      });
      const next = (await upload(manager, 'kind=PHOTO&replace=true', bytes).expect(201))
        .body as FollowupFile;
      expect(next.status).toBe('SCANNING');
      expect((await list()).photo?.id).toBe(next.id);
      expect(await readFile(stored(next.id))).toHaveLength(next.sizeBytes);
      expect(await h.ctx.prisma.followupFileDeletion.count()).toBe(0);
      expect((await history()).map((e) => e.type)).toEqual([
        'FILE_ADDED',
        'FILE_DELETED',
        'FILE_ADDED',
      ]);
    });

    it('queues the bytes when the generation is deleted during the upload', async () => {
      const put = storage.put.bind(storage);
      let id = '';
      vi.spyOn(storage, 'put').mockImplementationOnce(async (file, bytes, type) => {
        id = file;
        await h.ctx.prisma.generation.update({
          where: { id: h.generationId },
          data: { status: 'ARCHIVED' },
        });
        await h.ctx.prisma.$queryRaw`
          SELECT ssrs_delete_generation(${h.generationId}::uuid, ${manager.id}::uuid, null, null, null)::text`;
        // As if the worker had already emptied the queue, before the bytes arrived.
        await h.ctx.prisma.followupFileDeletion.deleteMany();
        await put(file, bytes, type);
      });
      expect(codeOf(await upload(trainer, 'kind=FILE', pdf()))).toEqual([404, 'NOT_FOUND']);
      expect(existsSync(stored(id))).toBe(true);
      expect(
        (await h.ctx.prisma.followupFileDeletion.findMany()).map((d) => d.attachmentId),
      ).toEqual([id]);
    });

    it('queues the bytes again when the worker is removing them at that moment', async () => {
      const owner = createOwnerTestClient();
      let removing: Promise<void> | undefined;
      vi.spyOn(storage, 'put').mockImplementationOnce(async (id) => {
        await owner.followupAttachment.update({ where: { id }, data: { status: 'FAILED' } });
        await owner.followupFileDeletion.create({ data: { attachmentId: id } });
        await new Promise<void>((locked) => {
          // The worker: it has the queue entry, deletes nothing yet, then removes the entry.
          removing = owner.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT 1 AS x FROM followup_file_deletions FOR UPDATE`;
            locked();
            await waitForBlocked(tx);
            await tx.followupFileDeletion.deleteMany();
          });
        });
      });
      try {
        const res = await upload(trainer, 'kind=FILE', pdf());
        expect(codeOf(res)).toEqual([503, 'STORAGE_UNAVAILABLE']);
        await removing;
        const { files } = await list();
        expect(await owner.followupFileDeletion.findMany()).toMatchObject([
          { attachmentId: files[0]!.id },
        ]);
      } finally {
        await owner.$disconnect();
      }
    });
  });

  describe('delete', () => {
    it('is for good: gone from the list, not openable before the removal, no way back', async () => {
      const id = await seed('CLEAN', { kind: 'PHOTO' });
      expect((await trainer.as.delete(`${URL}/files/${id}`)).status).toBe(403);
      await manager.as.delete(`${URL}/files/${id}`).expect(204);
      expect(codeOf(await manager.as.delete(`${URL}/files/${id}`))).toEqual([404, 'NOT_FOUND']);

      expect(await list()).toEqual({ enabled: true, photo: null, files: [] });
      // The worker has not run yet.
      expect(existsSync(stored(id))).toBe(true);
      expect(await row(id)).toMatchObject({
        status: 'CLEAN',
        deletedAt: expect.any(Date),
        deletedBy: manager.id,
        purgedAt: null,
      });
      for (const [method, path] of [
        ['post', 'download'],
        ['get', 'content'],
        ['get', 'photo'],
        ['get', 'thumbnail'],
        ['post', 'restore'],
      ] as const) {
        expect([path, (await manager.as[method](`${URL}/files/${id}/${path}`)).status]).toEqual([
          path,
          404,
        ]);
      }
      expect((await history()).map((e) => e.type)).toEqual(['FILE_DELETED']);
      expect((await audits()).map((a) => a.action)).toEqual(['followup.file.deleted']);
    });

    it('is recorded once when two people delete at the same moment', async () => {
      const id = await seed();
      const both = await Promise.all([1, 2].map(() => manager.as.delete(`${URL}/files/${id}`)));
      expect(both.map((r) => r.status).toSorted()).toEqual([204, 404]);
      expect(await audits()).toHaveLength(1);
    });

    it('waits for the end of an upload, and knows no other file', async () => {
      const uploading = await seed('UPLOADING');
      expect(codeOf(await manager.as.delete(`${URL}/files/${uploading}`))).toEqual([
        409,
        'FILE_NOT_READY',
      ]);
      expect((await manager.as.delete(`${URL}/files/${ZERO}`)).status).toBe(404);
      expect(await audits()).toEqual([]);
    });
  });

  describe('opening', () => {
    it('downloads a clean file and audits it', async () => {
      const id = await seed();
      const { url } = (await trainer.as.post(`${URL}/files/${id}/download`).expect(200)).body;
      expect(url).toBe(`${URL}/files/${id}/content`);
      const res = await trainer.as.get(url).buffer(true).expect(200);
      expect(res.body).toEqual(pdf());
      expect(res.headers).toMatchObject({
        'content-type': 'application/pdf',
        'content-length': String(pdf().length),
        'content-disposition': `attachment; filename="_Zq-name.pdf"; filename*=UTF-8''${encodeURIComponent(NAME)}`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      expect((await audits()).map((a) => [a.action, a.actorUserId, a.metadata])).toEqual([
        [
          'followup.file.downloaded',
          trainer.id,
          {
            studentId: ids[0],
            generationId: h.generationId,
            cardId,
            attachmentId: id,
            kind: 'FILE',
          },
        ],
      ]);
    });

    it('shows the photo in the page as a view of the card', async () => {
      const id = await seed('CLEAN', { kind: 'PHOTO' });
      const res = await trainer.as.get(`${URL}/files/${id}/photo`).buffer(true).expect(200);
      expect(res.body).toEqual(await photoBytes());
      expect(res.headers).toMatchObject({
        'content-type': 'image/jpeg',
        'content-disposition': 'inline',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      expect(await audits()).toEqual([]);
      expect(await audits('followup.card.viewed')).toHaveLength(1);
      const file = await seed();
      expect((await trainer.as.get(`${URL}/files/${file}/photo`)).status).toBe(404);
    });

    it('gives the board a small photo, without a view of the card', async () => {
      const board = async () =>
        (
          (await trainer.as.get(`${URL}/boards/${h.generationId}`).expect(200))
            .body as FollowupBoard
        ).cards.map((c) => c.photoId);
      await seed('CLEAN', { kind: 'PHOTO', deletedDaysAgo: 1 });
      const file = await seed();
      const checking = await seed('SCANNING', { kind: 'PHOTO' });
      expect(await board()).toEqual([null]);
      await h.ctx.prisma.followupAttachment.update({
        where: { id: checking },
        data: { status: 'CLEAN' },
      });
      expect(await board()).toEqual([checking]);

      const res = await trainer.as
        .get(`${URL}/files/${checking}/thumbnail`)
        .buffer(true)
        .expect(200);
      expect(await sharp(res.body as Buffer).metadata()).toMatchObject({
        format: 'jpeg',
        width: 192,
        height: 192,
      });
      expect(res.headers).toMatchObject({
        'content-type': 'image/jpeg',
        'content-disposition': 'inline',
        'cache-control': 'no-store',
      });
      expect((await trainer.as.get(`${URL}/files/${file}/thumbnail`)).status).toBe(404);
      expect(await audits('followup.card.viewed')).toEqual([]);
      expect(await audits()).toEqual([]);
    });

    it('opens nothing that is not clean, is deleted or does not exist', async () => {
      const cases = [
        [await seed('UPLOADING', { kind: 'PHOTO' }), 409],
        [await seed('BLOCKED', { kind: 'PHOTO' }), 409],
        [await seed('FAILED', { kind: 'PHOTO' }), 409],
        [await seed('SCANNING'), 409],
        [await seed('CLEAN', { kind: 'PHOTO', deletedDaysAgo: 1 }), 404],
        [ZERO, 404],
      ] as const;
      for (const [id, status] of cases) {
        for (const res of [
          await manager.as.post(`${URL}/files/${id}/download`),
          await manager.as.get(`${URL}/files/${id}/content`),
          await manager.as.get(`${URL}/files/${id}/photo`),
          await manager.as.get(`${URL}/files/${id}/thumbnail`),
        ]) {
          expect(codeOf(res)).toEqual([status, status === 409 ? 'FILE_NOT_READY' : 'NOT_FOUND']);
        }
      }
      expect(await audits()).toEqual([]);
    });

    it('gives nothing when the audit entry cannot be written', async () => {
      const [file, photo] = [await seed(), await seed('CLEAN', { kind: 'PHOTO' })];
      const read = vi.spyOn(storage, 'read');
      vi.spyOn(h.ctx.app.get(AuditService), 'record').mockRejectedValue(new Error('audit failed'));
      const link = await trainer.as.post(`${URL}/files/${file}/download`);
      expect([link.status, JSON.stringify(link.body).includes('content')]).toEqual([500, false]);
      expect((await trainer.as.get(`${URL}/files/${photo}/photo`)).status).toBe(500);
      expect(read).not.toHaveBeenCalled();
    });

    it('answers 503 when the storage cannot be read', async () => {
      const id = await seed('CLEAN', { kind: 'PHOTO' });
      await rm(stored(id));
      for (const path of ['photo', 'thumbnail']) {
        expect(codeOf(await trainer.as.get(`${URL}/files/${id}/${path}`))).toEqual([
          503,
          'STORAGE_UNAVAILABLE',
        ]);
      }
    });

    it('gives up a thumbnail when the storage stops in the middle of the photo', async () => {
      const id = await seed('CLEAN', { kind: 'PHOTO' });
      const short = AbortSignal.timeout(100);
      vi.spyOn(AbortSignal, 'timeout').mockReturnValue(short);
      const stalled = new Readable({ read: () => undefined });
      stalled.push('x');
      vi.spyOn(storage, 'read').mockResolvedValue(stalled);
      expect(codeOf(await trainer.as.get(`${URL}/files/${id}/thumbnail`))).toEqual([
        503,
        'STORAGE_UNAVAILABLE',
      ]);
    });

    it('gives a signed link of 60 seconds with S3, and then has no content route', async () => {
      const id = await seed();
      const signedUrl = vi.fn<NonNullable<FileStorage['signedUrl']>>(() =>
        Promise.resolve('https://example.org/signed'),
      );
      storage.signedUrl = signedUrl;
      try {
        const res = await trainer.as.post(`${URL}/files/${id}/download`).expect(200);
        expect(res.body).toEqual({ url: 'https://example.org/signed' });
        expect(signedUrl).toHaveBeenCalledExactlyOnceWith(id, {
          contentDisposition: expect.stringMatching(/^attachment; filename="_Zq-name\.pdf"; /),
          contentType: 'application/pdf',
          expiresSeconds: 60,
        });
        expect((await trainer.as.get(`${URL}/files/${id}/content`)).status).toBe(404);
      } finally {
        delete storage.signedUrl;
      }
      expect(JSON.stringify(await audits())).not.toContain('example.org');
    });
  });

  it('a graduated board can be read, not changed', async () => {
    const file = await seed();
    const photo = await seed('CLEAN', { kind: 'PHOTO' });
    await h.ctx.prisma.generation.update({
      where: { id: h.generationId },
      data: { endDate: new Date('2026-11-03') },
    });
    const refused = [
      await upload(manager, 'kind=FILE', pdf()),
      await upload(manager, 'kind=PHOTO&replace=true', await photoBytes()),
      await manager.as.delete(`${URL}/files/${file}`),
    ];
    const [first, ...others] = refused.map(codeOf);
    expect(first![0]).toBe(409);
    expect(others).toEqual(others.map(() => first));
    expect(await audits()).toEqual([]);
    expect(await list()).toMatchObject({ photo: { id: photo }, files: [{ id: file }] });
    await trainer.as.post(`${URL}/files/${file}/download`).expect(200);
    await trainer.as.get(`${URL}/files/${photo}/photo`).expect(200);
  });

  it('nobody else learns of a file: Student, integration, Admin, anonymous', async () => {
    await manager.as.post(`/api/v1/admin/terms/${h.termId}/release`, { visible: true }).expect(200);
    const student = await h.activate(CODES[0]);
    const read = async () => {
      const out: unknown[] = [];
      for (const path of ['', '/results', '/summary', '/courses']) {
        out.push((await student.get(`/api/v1/student/me${path}`).expect(200)).body);
      }
      for (const path of [
        'generations/GEN2027/students?q=PNC2027',
        'generations/GEN2027/students/sync',
        `students/${CODES[0]}`,
      ]) {
        out.push(
          (
            await request(h.ctx.app.getHttpServer())
              .get(`/api/v1/integration/${path}`)
              .set('Authorization', `Bearer ${KEY}`)
              .expect(200)
          ).body,
        );
      }
      return out;
    };
    const before = await read();
    const file = (await upload(trainer, 'kind=FILE', pdf()).expect(201)).body as FollowupFile;
    const photo = await seed('CLEAN', { kind: 'PHOTO' });
    expect(await read()).toEqual(before);

    const admin = await staff('the-admin', 'ADMIN');
    const { body: log } = await admin.as.get('/api/v1/admin/audit-logs?action=followup.');
    expect(JSON.stringify(log)).not.toContain(file.id);
    const http = h.ctx.app.getHttpServer();
    for (const id of [photo, ZERO]) {
      const calls = [
        ['get', `cards/${id === ZERO ? ZERO : cardId}/files`],
        ['post', `cards/${id === ZERO ? ZERO : cardId}/files?kind=FILE`],
        ['get', `files/${id}/photo`],
        ['get', `files/${id}/thumbnail`],
        ['get', `files/${id}/content`],
        ['post', `files/${id}/download`],
        ['delete', `files/${id}`],
      ] as const;
      for (const [method, path] of calls) {
        for (const who of [student, admin.as]) {
          expect([path, ...codeOf(await who[method](`${URL}/${path}`))]).toEqual([
            path,
            403,
            'FORBIDDEN',
          ]);
        }
        expect((await request(http)[method](`${URL}/${path}`)).status).toBeGreaterThanOrEqual(401);
        expect(
          (await request(http)[method](`${URL}/${path}`).set('Authorization', `Bearer ${KEY}`))
            .status,
        ).toBeLessThan(404);
      }
    }
  });

  it('the application role cannot delete a file row', async () => {
    const id = await seed();
    await expect(h.ctx.prisma.followupAttachment.delete({ where: { id } })).rejects.toThrow(
      /permission denied/,
    );
  });

  it('is off without a storage: an empty list and 503, and the card still works', async () => {
    const id = await seed('CLEAN', { kind: 'PHOTO' });
    const off = await createTestApp();
    try {
      const session = await insertSession(off, manager.id);
      const as = api(session);
      expect((await as.get(`${URL}/cards/${cardId}/files`).expect(200)).body).toEqual({
        enabled: false,
        photo: null,
        files: [],
      });
      const off503 = [503, 'FILES_OFF'];
      expect(codeOf(await upload({ id: '', session, as }, 'kind=FILE', pdf()))).toEqual(off503);
      expect(codeOf(await as.post(`${URL}/files/${id}/download`))).toEqual(off503);
      expect(codeOf(await as.get(`${URL}/files/${id}/photo`))).toEqual(off503);
      expect(codeOf(await as.get(`${URL}/files/${id}/thumbnail`))).toEqual(off503);
      expect(codeOf(await as.delete(`${URL}/files/${id}`))).toEqual(off503);
      expect((await as.get(`${URL}/files/${id}/content`)).status).toBe(404);
      await as.get(`${URL}/cards/${cardId}`).expect(200);
      await as.get(`${URL}/cards/${cardId}/events`).expect(200);
    } finally {
      await off.close();
    }
  });
});
