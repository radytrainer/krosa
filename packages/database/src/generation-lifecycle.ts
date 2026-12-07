import type { Prisma } from './generated/prisma/client.js';

/**
 * Generation lifecycle filters (docs/decisions.md GL). `today` is the school's date
 * (`schoolToday(now)` in @ssrs/shared), computed in the app: never CURRENT_DATE, the server
 * runs in UTC. A generation whose end date is before today has graduated (read-only).
 */
function dateOf(today: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error(`invalid date "${today}"`);
  return new Date(`${today}T00:00:00.000Z`);
}

/** ACTIVE and not graduated: may be configured and synced. */
export function writableGenerationWhere(today: string): Prisma.GenerationWhereInput {
  return { status: 'ACTIVE', OR: [{ endDate: null }, { endDate: { gte: dateOf(today) } }] };
}

/** ACTIVE with an end date before today (graduated). */
export function graduatedGenerationWhere(today: string): Prisma.GenerationWhereInput {
  return { status: 'ACTIVE', endDate: { lt: dateOf(today) } };
}

/** What `ssrs_delete_generation` / `ssrs_delete_student` return. */
export interface OwnerDeletionResult<C> {
  counts: C;
  sessionIds: string[];
}

/**
 * The code of an owner-function refusal (`RAISE EXCEPTION 'SSRS:<CODE>'`), found anywhere in
 * the error the driver adapter returns (message, cause, meta). Null for any other error.
 */
export function ownerFunctionErrorCode(err: unknown): string | null {
  const seen = new Set<unknown>();
  const queue: unknown[] = [err];
  while (queue.length > 0) {
    const item = queue.shift();
    if (typeof item === 'string') {
      const m = /SSRS:([A-Z_]+)/.exec(item);
      if (m?.[1]) return m[1];
      continue;
    }
    if (typeof item !== 'object' || item === null || seen.has(item)) continue;
    seen.add(item);
    const r = item as Record<string, unknown>;
    queue.push(r['message'], r['originalMessage'], r['cause'], r['meta'], r['driverAdapterError']);
  }
  return null;
}
