import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import type { StaffAccount, StaffCredential, StaffRoleCode } from '@ssrs/shared';
import { AuditService } from '../audit/audit.service.js';
import { readAccess } from '../auth/access.js';
import type { AuthUser } from '../auth/auth.types.js';
import { LoginLockout } from '../auth/login-lockout.js';
import { checkPasswordPolicy } from '../auth/password-policy.js';
import { PasswordService } from '../auth/password.service.js';
import { SessionService, type RevokedSessions } from '../auth/session.service.js';
import { paginated, skipTake, type Paginated } from '../common/pagination.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { RequestMeta } from '../common/request-meta.js';
import { API_ENV, type ApiEnv } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { insertStaffAccount, looksLikeStudentCode } from './staff-account.js';
import type {
  CreateStaffDto,
  ListStaffQueryDto,
  UpdateStaffDto,
  UpdateStaffStatusDto,
} from './users.dto.js';

type Tx = Prisma.TransactionClient;

const STAFF_SELECT = {
  id: true,
  username: true,
  displayName: true,
  status: true,
  mustChangePassword: true,
  lastLoginAt: true,
  createdAt: true,
  staffRole: { select: { role: { select: { code: true, name: true } } } },
} satisfies Prisma.UserSelect;
type StaffRow = Prisma.UserGetPayload<{ select: typeof STAFF_SELECT }>;

const notFound = () => new NotFoundException({ code: 'NOT_FOUND', message: 'Account not found' });
const usernameTaken = () =>
  new ConflictException({
    code: 'USERNAME_TAKEN',
    message: 'This username is in use, or looks like a student ID.',
  });
const selfChange = (message: string) => new ConflictException({ code: 'SELF_CHANGE', message });

function toStaffAccount(row: StaffRow, actorId: string): StaffAccount {
  const role = row.staffRole?.role;
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    // A trigger keeps the assignment to staff roles.
    role: role ? { code: role.code as StaffRoleCode, name: role.name } : null,
    status: row.status,
    mustChangePassword: row.mustChangePassword,
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    isSelf: row.id === actorId,
  };
}

/**
 * Staff accounts, managed by the Admin (decisions.md RO6–RO8). An account is never deleted and
 * its `users.role` never written: what it may do is its one `user_roles` row. A student's id is
 * "not found" on every method.
 */
@Injectable()
export class UsersService {
  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly lockout: LoginLockout,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
  ) {}

  async list(query: ListStaffQueryDto, actor: AuthUser): Promise<Paginated<StaffAccount>> {
    const where: Prisma.UserWhereInput = {
      role: { not: 'STUDENT' },
      ...(query.status ? { status: query.status } : {}),
      ...(query.role ? { staffRole: { roleCode: query.role } } : {}),
      ...(query.q
        ? {
            OR: [
              { username: { contains: query.q, mode: 'insensitive' } },
              { displayName: { contains: query.q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.client.user.findMany({
        where,
        select: STAFF_SELECT,
        orderBy: { username: 'asc' },
        ...skipTake(query),
      }),
      this.prisma.client.user.count({ where }),
    ]);
    return paginated(
      rows.map((r) => toStaffAccount(r, actor.userId)),
      total,
      query,
    );
  }

  /** The temporary password is returned once and never stored or logged. */
  async create(dto: CreateStaffDto, actor: AuthUser, meta: RequestMeta): Promise<StaffCredential> {
    const credential = await this.temporaryPassword(dto.username);
    try {
      return await this.prisma.client.$transaction(async (tx) => {
        await this.lockStaffAccounts(tx);
        await this.assertActorMayManage(tx, actor);
        if (await looksLikeStudentCode(tx, dto.username)) throw usernameTaken();
        const user = await insertStaffAccount(
          tx,
          {
            username: dto.username,
            displayName: dto.displayName,
            passwordHash: credential.hash,
            mustChangePassword: true,
            passwordChangedAt: null,
            passwordExpiresAt: credential.expiresAt,
          },
          dto.role,
          actor.userId,
        );
        await this.record(tx, 'user.created', user, actor, meta, { role: dto.role });
        return {
          id: user.id,
          username: user.username,
          temporaryPassword: credential.password,
          expiresAt: credential.expiresAt.toISOString(),
        };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw usernameTaken();
      throw err;
    }
  }

  /** Display name and role. A new role ends the person's sessions. */
  async update(
    id: string,
    dto: UpdateStaffDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<StaffAccount> {
    if (id === actor.userId && dto.role !== undefined) {
      throw selfChange('You cannot change your own role.');
    }
    return this.change(id, actor, async (tx, current) => {
      if (dto.displayName !== undefined && dto.displayName !== current.displayName) {
        await tx.user.update({ where: { id }, data: { displayName: dto.displayName } });
        await this.record(tx, 'user.updated', current, actor, meta, { fields: ['displayName'] });
      }
      const from = current.staffRole?.role.code ?? null;
      if (dto.role === undefined || dto.role === from) return null;
      if (from === 'ADMIN') await this.assertNotLastAdmin(tx, current);
      const assignment = { roleCode: dto.role, assignedBy: actor.userId, assignedAt: new Date() };
      await tx.userRoleAssignment.upsert({
        where: { userId: id },
        create: { userId: id, ...assignment },
        update: assignment,
      });
      const ended = await this.sessions.revokeAllForUser(id, 'ADMIN', { tx });
      await this.record(tx, 'user.role.changed', current, actor, meta, { from, to: dto.role });
      return ended;
    });
  }

  async setStatus(
    id: string,
    dto: UpdateStaffStatusDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<StaffAccount> {
    if (id === actor.userId) throw selfChange('You cannot enable or disable your own account.');
    return this.change(id, actor, async (tx, current) => {
      if (current.status === dto.status) return null;
      if (dto.status === 'ACTIVE') {
        if (current.status === 'PENDING') {
          throw new ConflictException({
            code: 'CREDENTIALS_NOT_ISSUED',
            message: 'This account has no password yet. Reset its password to activate it.',
          });
        }
        await tx.user.update({ where: { id }, data: { status: 'ACTIVE' } });
        await this.record(tx, 'user.enabled', current, actor, meta);
        return null;
      }
      if (current.staffRole?.role.code === 'ADMIN') await this.assertNotLastAdmin(tx, current);
      await tx.user.update({ where: { id }, data: { status: 'DISABLED' } });
      const ended = await this.sessions.revokeAllForUser(id, 'ACCOUNT_DISABLED', { tx });
      await this.record(tx, 'user.disabled', current, actor, meta);
      return ended;
    });
  }

  async resetPassword(id: string, actor: AuthUser, meta: RequestMeta): Promise<StaffCredential> {
    if (id === actor.userId) {
      throw selfChange('Use Change password for your own account.');
    }
    const found = await this.prisma.client.user.findFirst({
      where: { id, role: { not: 'STUDENT' } },
      select: { username: true },
    });
    if (!found) throw notFound();
    const credential = await this.temporaryPassword(found.username);
    const account = await this.change(id, actor, async (tx, current) => {
      if (current.status === 'DISABLED') {
        throw new ConflictException({
          code: 'ACCOUNT_DISABLED',
          message: 'Enable the account before resetting its password.',
        });
      }
      await tx.user.update({
        where: { id },
        data: {
          passwordHash: credential.hash,
          status: 'ACTIVE',
          mustChangePassword: true,
          passwordExpiresAt: credential.expiresAt,
          failedLoginCount: 0,
          lockedUntil: null,
        },
      });
      const ended = await this.sessions.revokeAllForUser(id, 'PASSWORD_RESET', { tx });
      await this.record(tx, 'user.credentials.issued', current, actor, meta);
      return ended;
    });
    await this.lockout.clearAll(account.username);
    return {
      id: account.id,
      username: account.username,
      temporaryPassword: credential.password,
      expiresAt: credential.expiresAt.toISOString(),
    };
  }

  /**
   * Runs one change of a staff account, under the staff lock, so two Admins acting on each other at
   * once cannot leave the system without an Admin; the row lock orders it with a sign-in. Ended sessions are announced after the commit.
   */
  private async change(
    id: string,
    actor: AuthUser,
    apply: (tx: Tx, current: StaffRow) => Promise<RevokedSessions | null>,
  ): Promise<StaffAccount> {
    const { row, revoked } = await this.prisma.client.$transaction(async (tx) => {
      await this.lockStaffAccounts(tx);
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${id}::uuid AND role <> 'STUDENT' FOR UPDATE`;
      const current = await tx.user.findFirst({
        where: { id, role: { not: 'STUDENT' } },
        select: STAFF_SELECT,
      });
      if (!current) throw notFound();
      const ended = await apply(tx, current);
      // Last, so a race between two Admins reports LAST_ADMIN; a throw here undoes everything.
      await this.assertActorMayManage(tx, actor);
      const saved = await tx.user.findUniqueOrThrow({ where: { id }, select: STAFF_SELECT });
      return { row: saved, revoked: ended };
    });
    if (revoked) await this.sessions.announce(revoked);
    return toStaffAccount(row, actor.userId);
  }

  /** One advisory lock serializes every creation and change of staff accounts. */
  private async lockStaffAccounts(tx: Tx): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ssrs:staff-accounts'))`;
  }

  /** The guard's answer may be a moment old: another Admin may have ended this one's rights. */
  private async assertActorMayManage(tx: Tx, actor: AuthUser): Promise<void> {
    const user = await tx.user.findUnique({
      where: { id: actor.userId },
      select: { status: true },
    });
    const access = await readAccess(tx, actor.userId);
    if (user?.status !== 'ACTIVE' || !access?.permissions.has('users.manage')) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Access denied' });
    }
  }

  /** Call under the lock, for an account that holds the role Admin. */
  private async assertNotLastAdmin(tx: Tx, target: StaffRow): Promise<void> {
    if (target.status !== 'ACTIVE') return;
    const others = await tx.user.count({
      where: { id: { not: target.id }, status: 'ACTIVE', staffRole: { roleCode: 'ADMIN' } },
    });
    if (others === 0) {
      throw new ConflictException({
        code: 'LAST_ADMIN',
        message: 'This is the last active Admin account.',
      });
    }
  }

  private async temporaryPassword(username: string) {
    let password = this.passwords.generateTemporaryPassword();
    while (checkPasswordPolicy(password, username).length > 0) {
      password = this.passwords.generateTemporaryPassword();
    }
    return {
      password,
      hash: await this.passwords.hash(password),
      expiresAt: new Date(Date.now() + this.env.TEMP_PASSWORD_TTL_DAYS * 86_400_000),
    };
  }

  private record(
    tx: Tx,
    action: string,
    account: { id: string; username: string },
    actor: AuthUser,
    meta: RequestMeta,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    return this.audit.record(
      {
        action,
        actorUserId: actor.userId,
        entityType: 'user',
        entityId: account.id,
        metadata: { username: account.username, ...details },
        context: meta,
      },
      tx,
    );
  }
}
