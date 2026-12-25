import { Prisma, type PrismaClient } from '@ssrs/database';

/** `%`, `_` and `\` are literal in the search text. */
export function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * The ids of ACTIVE students whose student ID or full name contains `q`: the exact student ID
 * first, then by student ID. Of one generation, or of all of them.
 */
export async function searchActiveStudents(
  db: Pick<PrismaClient, '$queryRaw'>,
  options: { q: string; limit: number; generationId?: string },
): Promise<string[]> {
  const { q, limit, generationId } = options;
  const pattern = likePattern(q);
  const inGeneration = generationId
    ? Prisma.sql`AND s.generation_id = ${generationId}::uuid`
    : Prisma.empty;
  const hits = await db.$queryRaw<{ id: string }[]>`
    SELECT s.id
      FROM students s
     WHERE s.study_status = 'ACTIVE'
       ${inGeneration}
       AND (s.student_code ILIKE ${pattern} ESCAPE '\\' OR s.full_name ILIKE ${pattern} ESCAPE '\\')
     ORDER BY (upper(s.student_code) = upper(${q})) DESC, s.student_code
     LIMIT ${limit}`;
  return hits.map((h) => h.id);
}
