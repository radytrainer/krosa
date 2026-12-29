import { randomUUID } from 'node:crypto';
import { addAbortSignal, type Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { FollowupAttachment, Prisma } from '@ssrs/database';
import {
  FOLLOWUP_FILES_MAX,
  type FollowupFile,
  type FollowupFileKind,
  type FollowupFileLink,
  type FollowupFiles,
  type FollowupFileType,
} from '@ssrs/shared';
import type { FileStorage } from '@ssrs/storage';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { attachmentDisposition } from '../common/content-disposition.js';
import type { RequestMeta } from '../common/request-meta.js';
import { Slots } from '../common/slots.js';
import { PrismaService } from '../infra/prisma.service.js';
import { FOLLOWUP_TX, FollowupCardsService, type LockedCard } from './followup-cards.service.js';
import { checkFile, thumbnail } from './followup-file-check.js';
import { FollowupViewAudit } from './followup-view-audit.js';
import { followupNotFound, PERSON_SELECT, toPerson } from './followup-view.js';

/** The storage of photos and files; null when the feature is off. */
export const FOLLOWUP_STORAGE = Symbol('FOLLOWUP_STORAGE');

const LINK_SECONDS = 60;
/** One file at a time: decoding an image takes much of the server's memory. */
const MAX_CHECKS = 1;
/** A board asks for many at once. */
const MAX_THUMBNAILS = 2;
/** A storage that stops in the middle of a photo must not keep a slot. */
const THUMBNAIL_READ_MS = 15_000;

/** Not stored or not safe: never opened, and does not count towards the limits. */
const DEAD = ['BLOCKED', 'FAILED'] as const;
const isDead = (f: { status: string }) => (DEAD as readonly string[]).includes(f.status);

const FILE_INCLUDE = {
  uploader: { select: PERSON_SELECT },
} satisfies Prisma.FollowupAttachmentInclude;
type FileRow = Prisma.FollowupAttachmentGetPayload<{ include: typeof FILE_INCLUDE }>;

const toFile = (f: FileRow): FollowupFile => ({
  id: f.id,
  kind: f.kind,
  status: f.status,
  name: f.fileName,
  contentType: f.contentType as FollowupFileType,
  sizeBytes: f.sizeBytes,
  uploadedBy: toPerson(f.uploader),
  createdAt: f.createdAt.toISOString(),
});

export const filesOff = () =>
  new ServiceUnavailableException({
    code: 'FILES_OFF',
    message: 'Files are not set up on this server.',
  });
const storageUnavailable = () =>
  new ServiceUnavailableException({
    code: 'STORAGE_UNAVAILABLE',
    message: 'The file storage is not available. Try again later.',
  });
const conflict = (code: string, message: string) => new ConflictException({ code, message });
const photoExists = () => conflict('PHOTO_EXISTS', 'This card already has a photo.');
const notReady = () => conflict('FILE_NOT_READY', 'This file cannot be used yet.');

/**
 * The photo and files of a card (docs/plan-student-followup.md §7). The rows are in the database,
 * the bytes in private storage under the row's id. A file opens only when its virus scan was clean
 * and it is not deleted. File names never reach a log or the audit log.
 */
@Injectable()
export class FollowupFilesService {
  private readonly logger = new Logger(FollowupFilesService.name);
  private readonly checks = new Slots(MAX_CHECKS);
  private readonly thumbnails = new Slots(MAX_THUMBNAILS);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cards: FollowupCardsService,
    private readonly audit: AuditService,
    private readonly views: FollowupViewAudit,
    @Inject(FOLLOWUP_STORAGE) private readonly storage: FileStorage | null,
  ) {}

  async list(cardId: string, viewer: AuthUser, meta: RequestMeta): Promise<FollowupFiles> {
    await this.views.record(cardId, viewer, meta);
    if (!this.storage) return { enabled: false, photo: null, files: [] };
    const rows = await this.prisma.client.followupAttachment.findMany({
      where: { cardId, deletedAt: null },
      include: FILE_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const photo = rows.find((f) => f.kind === 'PHOTO' && !isDead(f));
    return {
      enabled: true,
      photo: photo ? toFile(photo) : null,
      files: rows.filter((f) => f !== photo).map(toFile),
    };
  }

  async upload(
    cardId: string,
    { kind, replace }: { kind: FollowupFileKind; replace: boolean },
    file: { buffer: Buffer; originalname: string },
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<FollowupFile> {
    const storage = this.on();
    if (replace && !actor.permissions.has('followup.files.delete')) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Access denied' });
    }
    const checked = await this.checks.run(() => checkFile(file.buffer, file.originalname, kind));

    const data = {
      cardId,
      kind,
      fileName: checked.name,
      contentType: checked.contentType,
      sizeBytes: checked.bytes.length,
      uploadedBy: actor.userId,
    };
    if (kind === 'PHOTO' && replace) {
      const photo = await this.replacePhoto(storage, data, checked.bytes, actor, meta);
      if (photo) return photo;
    }

    const row = await this.prisma.client.$transaction(async (tx) => {
      const locked = await this.cards.lockCard(tx, cardId);
      await this.assertRoom(tx, cardId, kind);
      const created = await tx.followupAttachment.create({ data, include: FILE_INCLUDE });
      await this.record(tx, locked, created, 'uploaded', actor, meta);
      return created;
    }, FOLLOWUP_TX);

    // Without a transaction: a slow storage must not hold the card.
    const { id } = row;
    try {
      await storage.put(id, checked.bytes, checked.contentType);
    } catch (err) {
      this.storageFailed('store', id, err);
      if (!(await this.leaveUploading(id, 'FAILED'))) await this.queueRemoval(id);
      throw storageUnavailable();
    }
    if (await this.leaveUploading(id, 'SCANNING')) return toFile({ ...row, status: 'SCANNING' });
    // The generation was deleted, or the worker gave the upload up: nothing refers to the bytes.
    await this.queueRemoval(id);
    const left = await this.prisma.client.followupAttachment.count({ where: { id } });
    throw left > 0 ? storageUnavailable() : followupNotFound('Card');
  }

  /**
   * The old photo goes only once the new one is stored: a deletion is for good. Null when there is
   * no photo to replace. Until the last step the new bytes are queued for removal an hour from now,
   * so they do not stay behind when this process stops in between.
   */
  private async replacePhoto(
    storage: FileStorage,
    data: Prisma.FollowupAttachmentUncheckedCreateInput,
    bytes: Buffer,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<FollowupFile | null> {
    const id = randomUUID();
    const oldId = await this.prisma.client.$transaction(async (tx) => {
      await this.cards.lockCard(tx, data.cardId);
      const current = await this.currentPhoto(tx, data.cardId);
      if (!current) return null;
      if (current.status === 'UPLOADING') throw notReady();
      await tx.$executeRaw`
        INSERT INTO followup_file_deletions (attachment_id, queued_at)
        VALUES (${id}::uuid, now() + interval '1 hour')`;
      return current.id;
    }, FOLLOWUP_TX);
    if (!oldId) return null;

    try {
      // Without a transaction: a slow storage must not hold the card.
      try {
        await storage.put(id, bytes, data.contentType);
      } catch (err) {
        this.storageFailed('store', id, err);
        throw storageUnavailable();
      }
      return await this.prisma.client.$transaction(async (tx) => {
        const locked = await this.cards.lockCard(tx, data.cardId);
        const current = await this.currentPhoto(tx, data.cardId);
        // Someone else's new photo is not the one this replaces.
        if (current && current.id !== oldId) throw photoExists();
        // Gone from the queue only when the worker has removed the bytes.
        const { count } = await tx.followupFileDeletion.deleteMany({ where: { attachmentId: id } });
        if (count === 0) throw storageUnavailable();
        if (current) await this.markDeleted(tx, locked, current, actor, meta);
        const created = await tx.followupAttachment.create({
          data: { ...data, id, status: 'SCANNING' },
          include: FILE_INCLUDE,
        });
        await this.record(tx, locked, created, 'uploaded', actor, meta);
        return toFile(created);
      }, FOLLOWUP_TX);
    } catch (err) {
      // Remove the bytes now. Only an update: after a commit whose answer was lost there is no entry,
      // and the photo stays. If this fails too, the hour applies.
      await this.prisma.client.$executeRaw`
        UPDATE followup_file_deletions SET queued_at = now() WHERE attachment_id = ${id}::uuid`.catch(
        (e: unknown) => this.storageFailed('queue', id, e),
      );
      throw err;
    }
  }

  /** For good: nobody can open the file from here on, and the worker removes its bytes. */
  async delete(id: string, actor: AuthUser, meta: RequestMeta): Promise<void> {
    this.on();
    await this.prisma.client.$transaction(async (tx) => {
      const found = await tx.followupAttachment.findUnique({
        where: { id },
        select: { cardId: true },
      });
      if (!found) throw followupNotFound('File');
      const locked = await this.cards.lockCard(tx, found.cardId);
      // Again under the lock: another deletion may have come first.
      const file = await tx.followupAttachment.findUniqueOrThrow({ where: { id } });
      if (file.deletedAt) throw followupNotFound('File');
      await this.markDeleted(tx, locked, file, actor, meta);
    }, FOLLOWUP_TX);
  }

  /** The audit entry is written first; when that fails there is no link. */
  async download(id: string, actor: AuthUser, meta: RequestMeta): Promise<FollowupFileLink> {
    const storage = this.on();
    const file = await this.openable(id);
    const { studentId, student } = file.card;
    // With a client given, a failure is thrown instead of logged.
    await this.audit.record(
      {
        action: 'followup.file.downloaded',
        actorUserId: actor.userId,
        entityType: 'followup_card',
        entityId: file.cardId,
        metadata: {
          studentId,
          generationId: student.generationId,
          cardId: file.cardId,
          attachmentId: id,
          kind: file.kind,
        },
        context: meta,
      },
      this.prisma.client,
    );
    if (!storage.signedUrl) return { url: `/api/v1/admin/followup/files/${id}/content` };
    try {
      const url = await storage.signedUrl(id, {
        contentDisposition: attachmentDisposition(file.fileName),
        contentType: file.contentType,
        expiresSeconds: LINK_SECONDS,
      });
      return { url };
    } catch (err) {
      this.storageFailed('link', id, err);
      throw storageUnavailable();
    }
  }

  /** What `download` links to when the storage is a folder (development and tests). */
  async content(id: string): Promise<{ file: FollowupAttachment; stream: Readable }> {
    if (!this.storage || this.storage.signedUrl) throw followupNotFound('File');
    const file = await this.openable(id);
    return { file, stream: await this.read(this.storage, id) };
  }

  async photo(
    id: string,
    viewer: AuthUser,
    meta: RequestMeta,
  ): Promise<{ file: FollowupAttachment; stream: Readable }> {
    const storage = this.on();
    const file = await this.openablePhoto(id);
    await this.views.record(file.cardId, viewer, meta);
    return { file, stream: await this.read(storage, id) };
  }

  /** For the board, which shows many: not a view of the card, as opening a board is not (FC7). */
  async thumbnail(id: string): Promise<Buffer> {
    const storage = this.on();
    return this.thumbnails.run(async () => {
      // After the wait: the photo may have been deleted meanwhile.
      await this.openablePhoto(id);
      try {
        const stream = await storage.read(id);
        addAbortSignal(AbortSignal.timeout(THUMBNAIL_READ_MS), stream);
        return await thumbnail(await buffer(stream));
      } catch (err) {
        this.storageFailed('thumbnail', id, err);
        throw storageUnavailable();
      }
    });
  }

  private on(): FileStorage {
    if (!this.storage) throw filesOff();
    return this.storage;
  }

  /** The only way to a file that is opened: scanned clean and not deleted. */
  private async openable(id: string) {
    const file = await this.prisma.client.followupAttachment.findUnique({
      where: { id },
      include: {
        card: { select: { studentId: true, student: { select: { generationId: true } } } },
      },
    });
    if (!file || file.deletedAt || file.purgedAt) throw followupNotFound('File');
    if (file.status !== 'CLEAN') throw notReady();
    return file;
  }

  private async openablePhoto(id: string) {
    const file = await this.openable(id);
    if (file.kind !== 'PHOTO') throw followupNotFound('Photo');
    return file;
  }

  private async read(storage: FileStorage, id: string): Promise<Readable> {
    try {
      return await storage.read(id);
    } catch (err) {
      this.storageFailed('read', id, err);
      throw storageUnavailable();
    }
  }

  private currentPhoto(tx: Prisma.TransactionClient, cardId: string) {
    return tx.followupAttachment.findFirst({
      where: { cardId, kind: 'PHOTO', deletedAt: null, status: { notIn: [...DEAD] } },
    });
  }

  /** Room for one more under the card's lock. */
  private async assertRoom(
    tx: Prisma.TransactionClient,
    cardId: string,
    kind: FollowupFileKind,
  ): Promise<void> {
    if (kind === 'PHOTO') {
      if (await this.currentPhoto(tx, cardId)) throw photoExists();
      return;
    }
    const files = await tx.followupAttachment.count({
      where: { cardId, kind, deletedAt: null, status: { notIn: [...DEAD] } },
    });
    if (files >= FOLLOWUP_FILES_MAX) {
      throw conflict('FILE_LIMIT', `A card can have at most ${FOLLOWUP_FILES_MAX} files.`);
    }
  }

  /** The row stays as history; the worker removes the bytes on its next run. */
  private async markDeleted(
    tx: Prisma.TransactionClient,
    locked: LockedCard,
    file: FollowupAttachment,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<void> {
    if (file.status === 'UPLOADING') throw notReady();
    await tx.followupAttachment.update({
      where: { id: file.id },
      data: { deletedAt: new Date(), deletedBy: actor.userId },
    });
    await this.record(tx, locked, file, 'deleted', actor, meta);
  }

  private record(
    tx: Prisma.TransactionClient,
    locked: LockedCard,
    file: { id: string; kind: FollowupFileKind },
    what: 'uploaded' | 'deleted',
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<void> {
    const type = what === 'uploaded' ? 'FILE_ADDED' : 'FILE_DELETED';
    return this.cards.recordChange(tx, locked, actor, meta, {
      action: `followup.file.${what}`,
      event: { type, attachmentId: file.id },
      metadata: { attachmentId: file.id, kind: file.kind },
    });
  }

  /** False when the row is gone or no longer waits for its upload. */
  private async leaveUploading(id: string, status: 'SCANNING' | 'FAILED'): Promise<boolean> {
    const { count } = await this.prisma.client.followupAttachment.updateMany({
      where: { id, status: 'UPLOADING' },
      data: { status },
    });
    return count > 0;
  }

  /**
   * The worker removes the bytes. An update, not "do nothing", when the id is already queued: it
   * waits for a worker that is removing it right now, whose removal may have come before our put.
   */
  private async queueRemoval(id: string): Promise<void> {
    await this.prisma.client.$executeRaw`
      INSERT INTO followup_file_deletions (attachment_id) VALUES (${id}::uuid)
      ON CONFLICT (attachment_id) DO UPDATE SET queued_at = now()`;
  }

  /** The id and the kind of error only: a storage error can name addresses. */
  private storageFailed(what: string, id: string, err: unknown): void {
    this.logger.error(
      `File storage failed (${what}) for ${id}: ${err instanceof Error ? err.name : 'Error'}`,
    );
  }
}
