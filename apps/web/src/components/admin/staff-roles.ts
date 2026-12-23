import type { StaffRoleCode } from '@/lib/types';

/** The roles an Admin can give, for the filter and the forms. What each may do is in the API. */
export const STAFF_ROLES: readonly { code: StaffRoleCode; name: string; hint: string }[] = [
  {
    code: 'ADMIN',
    name: 'Admin',
    hint: 'Manages accounts and passwords. Sees no student results.',
  },
  {
    code: 'MANAGER',
    name: 'Manager',
    hint: 'All academic work: generations, sheets, syncs, releases, students and transcripts.',
  },
  {
    code: 'COORDINATOR',
    name: 'Coordinator',
    hint: 'All academic work: generations, sheets, syncs, releases, students and transcripts.',
  },
  { code: 'TRAINER', name: 'Trainer', hint: 'Has no pages yet, only their own account page.' },
];

export function roleName(code: string): string {
  return STAFF_ROLES.find((r) => r.code === code)?.name ?? code;
}
