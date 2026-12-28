/**
 * Roles and permissions (docs/decisions.md RO1–RO9). The database decides what a role may do
 * (`roles`, `permission_sets`, `permission_set_items`, changed only by migration); this list gives
 * the names their types. A test compares the two.
 */
export const PERMISSIONS = [
  'users.manage',
  'users.credentials.issue',
  'audit.accounts.read',
  'generations.read',
  'generations.manage',
  'generations.delete',
  'sheets.read',
  'sheets.manage',
  'sync.read',
  'sync.run',
  'scores.release',
  'students.read',
  'students.manage',
  'students.delete',
  'students.search',
  'students.sync_one',
  'monitoring.read',
  'transcripts.read',
  'transcripts.manage',
  'notices.manage',
  'audit.read',
  'followup.read',
  'followup.create',
  'followup.edit',
  'followup.comment',
  'followup.move',
  'followup.tutor.assign',
  'followup.files.upload',
  'followup.files.download',
  'followup.files.delete',
  'followup.labels',
  'results.own.read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_CODES = ['ADMIN', 'MANAGER', 'COORDINATOR', 'TRAINER', 'STUDENT'] as const;
export type RoleCode = (typeof ROLE_CODES)[number];

/** The roles a staff account can hold. */
export const STAFF_ROLE_CODES = ['ADMIN', 'MANAGER', 'COORDINATOR', 'TRAINER'] as const;
export type StaffRoleCode = (typeof STAFF_ROLE_CODES)[number];

export function isPermission(value: string): value is Permission {
  return (PERMISSIONS as readonly string[]).includes(value);
}

/** `GET /auth/me`: null when a staff account has no role yet (it may do nothing). */
export interface MeRole {
  code: RoleCode;
  name: string;
}

/** One staff account in `GET /admin/users`. */
export interface StaffAccount {
  id: string;
  username: string;
  displayName: string | null;
  role: { code: StaffRoleCode; name: string } | null;
  status: 'PENDING' | 'ACTIVE' | 'DISABLED';
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  /** The signed-in Admin's own row: its role and status cannot be changed here. */
  isSelf: boolean;
}

/** Shown once, after creating a staff account or resetting its password. */
export interface StaffCredential {
  id: string;
  username: string;
  temporaryPassword: string;
  expiresAt: string;
}

/** One student account in `GET /admin/student-accounts`: everything the Admin sees of a student. */
export interface StudentAccount {
  id: string;
  studentCode: string;
  fullName: string;
  generationCode: string;
  className: string | null;
  status: 'PENDING' | 'ACTIVE' | 'DISABLED';
}

/** `GET /admin/student-accounts/groups`: the filter options of that list. */
export interface StudentAccountGroup {
  generationId: string;
  generationCode: string;
  classes: string[];
}
