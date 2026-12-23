'use client';

import type { Permission } from '@ssrs/shared';
import type { ReactNode } from 'react';
import { useAuth } from '@/lib/auth';
import { canAll } from '@/lib/permissions';

/** True when the signed-in user holds every given permission. */
export function useCan(...permissions: Permission[]): boolean {
  return canAll(useAuth().me, permissions);
}

/**
 * Shows `children` only to someone who holds the permission (all of them, when several are given).
 * Children are not mounted otherwise, so they send no request either.
 */
export function Can({
  permission,
  fallback = null,
  children,
}: {
  permission: Permission | readonly Permission[];
  fallback?: ReactNode;
  children: ReactNode;
}) {
  const { me } = useAuth();
  const allowed = canAll(me, typeof permission === 'string' ? [permission] : permission);
  return <>{allowed ? children : fallback}</>;
}
