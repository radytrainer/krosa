import type { PrismaClient } from '@ssrs/database';
import { followupReleaseJob, type FollowupReleaseJobData } from '@ssrs/shared';

/** Why a resend was refused; the CLI prints the message and exits 1. */
export class ResendRefused extends Error {}

export interface ResendInput {
  generationCode: string;
  termNumber: number;
  /** Whether Follow-up posts are switched on and configured (followupConfigStatus). */
  enabled: boolean;
  /** Why it is off, variables only. */
  reason: string | null;
}

export type EnqueueRelease = (job: {
  name: string;
  data: FollowupReleaseJobData;
  opts: Record<string, unknown>;
}) => Promise<unknown>;

/**
 * `followup:resend`: one more `followup.release` job for a term, trigger RESEND. Refused unless
 * the feature is on and the term has a released subject (an ACTIVE + VISIBLE offering). Writes
 * one `followup.resend` audit entry (SYSTEM) after the job is queued; nothing else.
 */
export async function resendFollowupRelease(
  prisma: PrismaClient,
  enqueue: EnqueueRelease,
  input: ResendInput,
  releaseKey: string,
): Promise<{ releaseKey: string; termId: string }> {
  if (!input.enabled) {
    throw new ResendRefused(`Follow-up posts are off: ${input.reason ?? 'not configured'}`);
  }
  const term = await prisma.term.findFirst({
    where: { number: input.termNumber, generation: { code: input.generationCode } },
    select: { id: true, generationId: true },
  });
  if (!term) throw new ResendRefused('No such generation and term.');
  const released = await prisma.courseOffering.count({
    where: { termId: term.id, status: 'ACTIVE', visibility: 'VISIBLE' },
  });
  if (released === 0) throw new ResendRefused('This term has no released subject.');
  const job = followupReleaseJob({ termId: term.id, trigger: 'RESEND' }, releaseKey);
  await enqueue(job);
  await prisma.auditLog.create({
    data: {
      actorType: 'SYSTEM',
      action: 'followup.resend',
      entityType: 'term',
      entityId: term.id,
      metadata: {
        termId: term.id,
        generationId: term.generationId,
        termNumber: input.termNumber,
        releaseKey,
      },
    },
  });
  return { releaseKey, termId: term.id };
}

/** `host:port/database` of a postgres URL, never the user or password (as db-guard prints). */
export function databaseTarget(url: string): string {
  try {
    const u = new URL(url);
    const db = decodeURIComponent(u.pathname.replace(/^\//, '')) || '(none)';
    return `${u.hostname}${u.port ? `:${u.port}` : ''}/${db}`;
  } catch {
    return '(unreadable DATABASE_URL)';
  }
}

/** `--generation <CODE> --term <N>`; null with a message when wrong. */
export function parseResendArgs(values: {
  generation?: string | undefined;
  term?: string | undefined;
}): { generationCode: string; termNumber: number } | { error: string } {
  const generationCode = values.generation?.trim() ?? '';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(generationCode)) {
    return { error: '--generation <CODE> is required' };
  }
  const termNumber = Number(values.term);
  if (!values.term || !Number.isInteger(termNumber) || termNumber < 1 || termNumber > 99) {
    return { error: '--term <N> is required (a term number)' };
  }
  return { generationCode, termNumber };
}
