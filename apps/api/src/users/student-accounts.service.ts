import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import type { StudentAccount, StudentAccountGroup } from '@ssrs/shared';
import { paginated, skipTake, type Paginated } from '../common/pagination.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { ListStudentAccountsQueryDto } from './users.dto.js';

/** Everything the Admin sees of a student (decisions.md RO9). Select nothing else here. */
const ACCOUNT_SELECT = {
  id: true,
  studentCode: true,
  fullName: true,
  className: true,
  generation: { select: { code: true } },
  user: { select: { status: true } },
} satisfies Prisma.StudentSelect;

/** Newest generation first, then by student ID, like the students list. */
const ORDER = [
  { generation: { startDate: 'desc' } },
  { generation: { code: 'asc' } },
  { studentCode: 'asc' },
] satisfies Prisma.StudentOrderByWithRelationInput[];

function toStudentAccount(
  s: Prisma.StudentGetPayload<{ select: typeof ACCOUNT_SELECT }>,
): StudentAccount {
  return {
    id: s.id,
    studentCode: s.studentCode,
    fullName: s.fullName,
    generationCode: s.generation.code,
    className: s.className,
    status: s.user.status,
  };
}

@Injectable()
export class StudentAccountsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: ListStudentAccountsQueryDto): Promise<Paginated<StudentAccount>> {
    const where: Prisma.StudentWhereInput = {
      ...(query.generationId ? { generationId: query.generationId } : {}),
      ...(query.className ? { className: query.className } : {}),
      ...(query.status ? { user: { status: query.status } } : {}),
      ...(query.q
        ? {
            OR: [
              { studentCode: { contains: query.q, mode: 'insensitive' } },
              { fullName: { contains: query.q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.client.student.findMany({
        where,
        select: ACCOUNT_SELECT,
        orderBy: ORDER,
        ...skipTake(query),
      }),
      this.prisma.client.student.count({ where }),
    ]);
    return paginated(rows.map(toStudentAccount), total, query);
  }

  async groups(): Promise<StudentAccountGroup[]> {
    const generations = await this.prisma.client.generation.findMany({
      where: { students: { some: {} } },
      select: {
        id: true,
        code: true,
        students: {
          where: { className: { not: null } },
          distinct: ['className'],
          select: { className: true },
          orderBy: { className: 'asc' },
        },
      },
      orderBy: [{ startDate: 'desc' }, { code: 'asc' }],
    });
    return generations.map((g) => ({
      generationId: g.id,
      generationCode: g.code,
      classes: g.students.flatMap((s) => (s.className ? [s.className] : [])),
    }));
  }

  /** One account, for the answer to a status change. */
  async get(id: string): Promise<StudentAccount> {
    const row = await this.prisma.client.student.findUnique({
      where: { id },
      select: ACCOUNT_SELECT,
    });
    if (!row) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Student not found' });
    return toStudentAccount(row);
  }
}
