import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import {
  generationStatus,
  type FollowupPerson,
  type FollowupStudent,
  type FollowupTutor,
} from '@ssrs/shared';
import type { LatestStudentTerm } from '@ssrs/sync';

export const followupNotFound = (what: string) =>
  new NotFoundException({ code: 'NOT_FOUND', message: `${what} not found` });

export const PERSON_SELECT = {
  id: true,
  username: true,
  displayName: true,
} satisfies Prisma.UserSelect;

export const TUTOR_SELECT = {
  ...PERSON_SELECT,
  status: true,
  staffRole: { select: { roleCode: true } },
} satisfies Prisma.UserSelect;

export const STUDENT_SELECT = {
  id: true,
  studentCode: true,
  fullName: true,
  studyStatus: true,
  generation: { select: { id: true, code: true, status: true, endDate: true } },
} satisfies Prisma.StudentSelect;

type PersonRow = Prisma.UserGetPayload<{ select: typeof PERSON_SELECT }>;
type TutorRow = Prisma.UserGetPayload<{ select: typeof TUTOR_SELECT }>;
export type StudentRow = Prisma.StudentGetPayload<{ select: typeof STUDENT_SELECT }>;

export const toPerson = (u: PersonRow): FollowupPerson => ({
  id: u.id,
  name: u.displayName || u.username,
});

export const toTutor = (u: TutorRow): FollowupTutor => ({
  ...toPerson(u),
  active: u.status === 'ACTIVE' && u.staffRole?.roleCode === 'TRAINER',
});

/** Graduated or archived: every change is refused (AcademicGuardService). */
export const isReadOnly = (g: StudentRow['generation']): boolean =>
  generationStatus(g, new Date()) !== 'ACTIVE';

export const toStudent = (
  s: StudentRow,
  latest: LatestStudentTerm | undefined,
): FollowupStudent => ({
  id: s.id,
  studentCode: s.studentCode,
  fullName: s.fullName,
  generationId: s.generation.id,
  generationCode: s.generation.code,
  className: latest?.className ?? null,
  program: latest?.program.code ?? null,
  studyStatus: s.studyStatus,
});
