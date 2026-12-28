import type { Permission } from '@ssrs/shared';
import type { Me } from './types';

/**
 * What the signed-in user may open. This is only for clarity (no button or page that would be
 * refused): the API checks every request again, from the database.
 */
export type Portal = 'staff' | 'student';

type Who = Pick<Me, 'role' | 'permissions'>;

export function can(me: Who | null | undefined, permission: Permission): boolean {
  return me?.permissions.includes(permission) ?? false;
}

export function canAll(me: Who | null | undefined, permissions: readonly Permission[]): boolean {
  return permissions.every((p) => can(me, p));
}

/** Every account that is not a student's belongs to staff, with or without a role. */
export function portalOf(me: Pick<Me, 'role'>): Portal {
  return me.role?.code === 'STUDENT' ? 'student' : 'staff';
}

interface PageRule {
  path: string;
  /** Match only this path, not the pages under it. */
  exact?: boolean;
  /** Every permission the page's own requests need. */
  all?: readonly Permission[];
  /** Or: at least one of these. */
  any?: readonly Permission[];
}

/**
 * The staff pages and what each one needs to load. A path that is not listed is closed, so a new
 * page must be added here.
 */
const STAFF_PAGES: readonly PageRule[] = [
  { path: '/admin', exact: true, all: ['generations.read'] },
  { path: '/admin/account' },
  { path: '/admin/users', all: ['users.manage'] },
  { path: '/admin/student-accounts', all: ['users.credentials.issue'] },
  { path: '/admin/generations', all: ['generations.read'] },
  { path: '/admin/terms', all: ['generations.read'] },
  { path: '/admin/sources', all: ['generations.read', 'sheets.read'] },
  { path: '/admin/students', all: ['students.read', 'generations.read'] },
  { path: '/admin/followup/cards', all: ['followup.read', 'students.search'] },
  { path: '/admin/followup/students', all: ['students.search'] },
  { path: '/admin/followup', all: ['followup.read'] },
  { path: '/admin/monitoring', all: ['monitoring.read'] },
  { path: '/admin/sync', all: ['sync.read', 'generations.read', 'sheets.read'] },
  { path: '/admin/transcript-settings', all: ['transcripts.read'] },
  { path: '/admin/audit', any: ['audit.read', 'audit.accounts.read'] },
];

function allows(me: Who, rule: PageRule): boolean {
  return canAll(me, rule.all ?? []) && (!rule.any || rule.any.some((p) => can(me, p)));
}

/** May this user open this path (no query)? The first matching rule counts, so the narrower one is listed first. */
export function canOpen(me: Who, pathname: string): boolean {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (portalOf(me) === 'student') return path === '/student' || path.startsWith('/student/');
  const rule = STAFF_PAGES.find(
    (r) => path === r.path || (!r.exact && path.startsWith(`${r.path}/`)),
  );
  return rule !== undefined && allows(me, rule);
}

/** False for a role whose pages do not exist yet, and for an account without a role. */
export function hasAnyPage(me: Who): boolean {
  return STAFF_PAGES.some((r) => (r.all ?? r.any) !== undefined && allows(me, r));
}

/**
 * Where each user lands after signing in. Always a page they may open, so never a loop. Someone who
 * only views the academic pages (a Trainer) starts at Follow-up, where their own work is.
 */
export function homeFor(me: Who & Pick<Me, 'mustChangePassword'>): string {
  if (me.mustChangePassword) return '/change-password';
  if (portalOf(me) === 'student') return '/student';
  const pages = can(me, 'generations.manage')
    ? ['/admin', '/admin/users', '/admin/followup']
    : ['/admin/followup', '/admin', '/admin/users'];
  return pages.find((path) => canOpen(me, path)) ?? '/admin/account';
}

/** After signing in: `next` (an internal path) if this user may open it, else their home. */
export function destinationFor(
  me: Who & Pick<Me, 'mustChangePassword'>,
  next: string | null,
): string {
  if (me.mustChangePassword || !next) return homeFor(me);
  // Parsed as the browser would, so `/admin/../x` is judged by where it really leads.
  const url = new URL(next, 'http://internal.invalid');
  if (url.origin !== 'http://internal.invalid' || !canOpen(me, url.pathname)) return homeFor(me);
  return url.pathname + url.search + url.hash;
}
