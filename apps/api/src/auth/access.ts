import { Prisma } from '@ssrs/database';
import { isPermission, type MeRole, type Permission, type RoleCode } from '@ssrs/shared';

/**
 * What an account may do. It comes only from `user_roles` → `roles` → `permission_set_items`
 * (decisions.md RO1–RO9), read on every request and never cached. `users.role` gives nothing to
 * staff: an ADMIN or STAFF account without a `user_roles` row has no role and no permissions. A
 * student has no row; the role STUDENT follows from the account and its set is read the same way.
 */
export interface Access {
  role: MeRole | null;
  permissions: ReadonlySet<Permission>;
}

export interface AccessRow {
  role_code: string | null;
  role_name: string | null;
  permissions: string[] | null;
}

/** Joins for a query that has `users u`; use with ACCESS_COLUMNS. */
export const ACCESS_JOINS = Prisma.sql`
  LEFT JOIN user_roles ur ON ur.user_id = u.id AND u.role <> 'STUDENT'
  LEFT JOIN roles r
    ON r.code = CASE WHEN u.role = 'STUDENT' THEN 'STUDENT' ELSE NULLIF(ur.role_code, 'STUDENT') END`;

export const ACCESS_COLUMNS = Prisma.sql`
  r.code AS role_code, r.name AS role_name,
  ARRAY(SELECT i.permission FROM permission_set_items i WHERE i.set_code = r.set_code) AS permissions`;

/** A name this version does not know gives nothing. */
export function toAccess(row: AccessRow): Access {
  if (row.role_code === null || row.role_name === null)
    return { role: null, permissions: new Set() };
  return {
    role: { code: row.role_code as RoleCode, name: row.role_name },
    permissions: new Set((row.permissions ?? []).filter(isPermission)),
  };
}

/** The access of one account; null when the account does not exist. */
export async function readAccess(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  userId: string,
): Promise<Access | null> {
  const rows = await db.$queryRaw<AccessRow[]>`
    SELECT ${ACCESS_COLUMNS} FROM users u ${ACCESS_JOINS} WHERE u.id = ${userId}::uuid`;
  return rows[0] ? toAccess(rows[0]) : null;
}
