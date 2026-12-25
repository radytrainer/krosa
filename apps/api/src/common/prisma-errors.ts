import { Prisma } from '@ssrs/database';

/** Unique-constraint violation (P2002). */
export function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/** Record required by the operation was not found (P2025). */
export function isNotFound(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025';
}

/** PostgreSQL gave up waiting for a lock (`lock_timeout`, 55P03); the adapter nests its error. */
export function isLockTimeout(err: unknown): boolean {
  for (let e = err, depth = 0; typeof e === 'object' && e !== null && depth < 6; depth++) {
    const { code, originalCode, meta, driverAdapterError, cause } = e as Record<string, unknown>;
    if (code === '55P03' || originalCode === '55P03') return true;
    e = driverAdapterError ?? meta ?? cause;
  }
  return false;
}
