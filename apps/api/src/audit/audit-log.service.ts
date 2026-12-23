import { Injectable } from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import type { Permission } from '@ssrs/shared';
import { paginated, skipTake } from '../common/pagination.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { ListAuditLogsQueryDto } from './audit.dto.js';

/** What `audit.accounts.read` alone shows (decisions.md RO9): account events, nothing academic. */
const ACCOUNT_ACTIONS: Prisma.AuditLogWhereInput = {
  OR: [
    { action: { startsWith: 'auth.' } },
    { action: { startsWith: 'user.' } },
    { action: 'admin.created' },
    { action: { startsWith: 'student.credentials.' } },
    { action: { startsWith: 'student.account.' } },
    { action: 'student.password.reset' },
  ],
};

@Injectable()
export class AuditLogService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: ListAuditLogsQueryDto, permissions: ReadonlySet<Permission>) {
    const filters: Prisma.AuditLogWhereInput = {
      ...(query.action
        ? query.action.endsWith('.')
          ? { action: { startsWith: query.action } }
          : { action: query.action }
        : {}),
      ...(query.actorUserId ? { actorUserId: query.actorUserId } : {}),
      ...(query.entityType ? { entityType: query.entityType } : {}),
      ...(query.entityId ? { entityId: query.entityId } : {}),
      ...(query.from || query.to
        ? {
            createdAt: {
              ...(query.from ? { gte: new Date(query.from) } : {}),
              ...(query.to ? { lt: new Date(query.to) } : {}),
            },
          }
        : {}),
    };
    // AND: a filter can only narrow the restriction. The total is counted with it too.
    const where: Prisma.AuditLogWhereInput = permissions.has('audit.read')
      ? filters
      : { AND: [ACCOUNT_ACTIONS, filters] };
    const [rows, total] = await Promise.all([
      this.prisma.client.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...skipTake(query),
      }),
      this.prisma.client.auditLog.count({ where }),
    ]);
    const actors = await this.actors(rows.flatMap((r) => (r.actorUserId ? [r.actorUserId] : [])));
    return paginated(
      rows.map((r) => ({
        id: r.id,
        action: r.action,
        actorType: r.actorType,
        actorUserId: r.actorUserId,
        actor: r.actorUserId ? (actors.get(r.actorUserId) ?? null) : null,
        entityType: r.entityType,
        entityId: r.entityId,
        metadata: r.metadata,
        ip: r.ip,
        userAgent: r.userAgent,
        requestId: r.requestId,
        createdAt: r.createdAt.toISOString(),
      })),
      total,
      query,
    );
  }

  /**
   * No foreign key to users (an actor's account may be deleted): looked up separately, and a
   * deleted account is `actor: null` with `actorUserId` kept. `role` is the role's name.
   */
  private async actors(ids: string[]) {
    const [users, student] = await Promise.all([
      this.prisma.client.user.findMany({
        where: { id: { in: [...new Set(ids)] } },
        select: {
          id: true,
          username: true,
          role: true,
          staffRole: { select: { role: { select: { name: true } } } },
        },
      }),
      this.prisma.client.role.findUnique({ where: { code: 'STUDENT' }, select: { name: true } }),
    ]);
    return new Map(
      users.map((u) => [
        u.id,
        {
          id: u.id,
          username: u.username,
          role: (u.role === 'STUDENT' ? student?.name : u.staffRole?.role.name) ?? null,
        },
      ]),
    );
  }
}
