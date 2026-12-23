import type { Prisma, User } from '@ssrs/database';
import type { StaffRoleCode } from '@ssrs/shared';

/** Creating a staff account: shared by POST /admin/users and the admin:create command. */
export const STAFF_USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{2,63}$/;
export const STAFF_USERNAME_MESSAGE =
  '3-64 characters, starting with a letter (letters, digits, . _ -)';

/**
 * Whether the username is, or could be read as, an existing student ID (same letters and digits,
 * ignoring case and punctuation: `pnc2027.001` for `PNC2027-001`).
 */
export async function looksLikeStudentCode(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  username: string,
): Promise<boolean> {
  const key = username.toLowerCase().replace(/[^a-z0-9]/g, '');
  const [row] = await db.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM students
       WHERE regexp_replace(lower(student_code::text), '[^a-z0-9]', '', 'g') = ${key}) AS found`;
  return row?.found ?? false;
}

/** The account and its one role, in the caller's transaction (which also writes the audit entry). */
export async function insertStaffAccount(
  tx: Prisma.TransactionClient,
  account: {
    username: string;
    displayName: string | null;
    passwordHash: string;
    mustChangePassword: boolean;
    passwordChangedAt: Date | null;
    passwordExpiresAt: Date | null;
  },
  role: StaffRoleCode,
  assignedBy: string | null,
): Promise<User> {
  const user = await tx.user.create({ data: { ...account, role: 'STAFF', status: 'ACTIVE' } });
  await tx.userRoleAssignment.create({ data: { userId: user.id, roleCode: role, assignedBy } });
  return user;
}
