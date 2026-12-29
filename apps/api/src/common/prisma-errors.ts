import { Prisma } from '@ssrs/database';

export { isLockTimeout, isUniqueViolation } from '@ssrs/database';

/** Record required by the operation was not found (P2025). */
export function isNotFound(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025';
}
