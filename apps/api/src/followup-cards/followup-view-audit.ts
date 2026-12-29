import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import type { RequestMeta } from '../common/request-meta.js';
import { PrismaService } from '../infra/prisma.service.js';
import { RedisService } from '../infra/redis.service.js';
import { followupNotFound } from './followup-view.js';

/** The card page reads four routes: one entry per user and card in this time. */
const WINDOW_SECONDS = 300;
const KEY_PREFIX = 'ssrs:v1:followup:viewed:';

/**
 * `followup.card.viewed` (IDs only), for every route that returns a reason or a comment. The entry
 * is written before the text is read, and a failed write fails the read.
 */
@Injectable()
export class FollowupViewAudit {
  private readonly logger = new Logger(FollowupViewAudit.name);
  /** Requests of one page arrive together: the later ones wait for the first one's entry. */
  private readonly writing = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
  ) {}

  /** 404 for an unknown card. */
  async record(cardId: string, actor: AuthUser, meta: RequestMeta): Promise<void> {
    const student = await this.prisma.client.student.findFirst({
      where: { followupCard: { id: cardId } },
      select: { id: true, generationId: true },
    });
    if (!student) throw followupNotFound('Card');
    const key = `${KEY_PREFIX}${actor.userId}:${cardId}`;
    let entry = this.writing.get(key);
    if (!entry) {
      entry = this.writeOnce(key, async () => {
        // With a client given, a failure is thrown instead of logged.
        await this.audit.record(
          {
            action: 'followup.card.viewed',
            actorUserId: actor.userId,
            entityType: 'followup_card',
            entityId: cardId,
            metadata: { studentId: student.id, generationId: student.generationId, cardId },
            context: meta,
          },
          this.prisma.client,
        );
      }).finally(() => this.writing.delete(key));
      this.writing.set(key, entry);
    }
    await entry;
  }

  /** The key is set only after the entry exists. Without Redis every read writes its entry. */
  private async writeOnce(key: string, write: () => Promise<void>): Promise<void> {
    const seen = await this.redis.client.exists(key).catch((err: unknown) => this.redisFailed(err));
    if (seen) return;
    await write();
    await this.redis.client
      .set(key, '1', 'EX', WINDOW_SECONDS, 'NX')
      .catch((err: unknown) => this.redisFailed(err));
  }

  private redisFailed(err: unknown): 0 {
    this.logger.warn(
      `View window unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 0;
  }
}
