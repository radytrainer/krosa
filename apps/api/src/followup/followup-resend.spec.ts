import { describe, expect, it } from 'vitest';
import {
  databaseTarget,
  parseResendArgs,
  resendFollowupRelease,
  ResendRefused,
  type EnqueueRelease,
  type ResendInput,
} from './followup-resend.js';

type Prisma = Parameters<typeof resendFollowupRelease>[0];

function fakePrisma(opts: { term?: boolean; released?: number }) {
  const audits: unknown[] = [];
  const prisma = {
    term: {
      findFirst: () =>
        Promise.resolve(opts.term === false ? null : { id: 't1', generationId: 'g1' }),
    },
    courseOffering: { count: () => Promise.resolve(opts.released ?? 2) },
    auditLog: {
      create: (args: { data: unknown }) => {
        audits.push(args.data);
        return Promise.resolve({});
      },
    },
  };
  return { prisma: prisma as unknown as Prisma, audits };
}

const noop: EnqueueRelease = () => Promise.reject(new Error('must not enqueue'));
const on: ResendInput = { generationCode: 'GEN2027', termNumber: 2, enabled: true, reason: null };

describe('followup:resend', () => {
  it('queues one release job (RESEND) and writes one SYSTEM audit entry', async () => {
    const { prisma, audits } = fakePrisma({});
    const jobs: Parameters<EnqueueRelease>[0][] = [];
    const result = await resendFollowupRelease(
      prisma,
      async (job) => void jobs.push(job),
      on,
      'rel-1',
    );
    expect(result).toEqual({ releaseKey: 'rel-1', termId: 't1' });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      name: 'followup.release',
      data: { releaseKey: 'rel-1', termId: 't1', trigger: 'RESEND' },
      opts: { jobId: 'rel-1', attempts: 3 },
    });
    expect(audits).toEqual([
      {
        actorType: 'SYSTEM',
        action: 'followup.resend',
        entityType: 'term',
        entityId: 't1',
        metadata: { termId: 't1', generationId: 'g1', termNumber: 2, releaseKey: 'rel-1' },
      },
    ]);
  });

  it('refuses when the feature is off, the term is unknown or nothing is released', async () => {
    const cases: [ReturnType<typeof fakePrisma>, ResendInput][] = [
      [fakePrisma({}), { ...on, enabled: false, reason: 'FOLLOWUP_PASSWORD not set' }],
      [fakePrisma({ term: false }), on],
      [fakePrisma({ released: 0 }), on],
    ];
    for (const [{ prisma, audits }, input] of cases) {
      await expect(resendFollowupRelease(prisma, noop, input, 'rel-2')).rejects.toBeInstanceOf(
        ResendRefused,
      );
      expect(audits).toEqual([]);
    }
  });

  it('writes no audit entry when the enqueue fails', async () => {
    const { prisma, audits } = fakePrisma({});
    await expect(
      resendFollowupRelease(prisma, () => Promise.reject(new Error('redis down')), on, 'rel-3'),
    ).rejects.toThrow('redis down');
    expect(audits).toEqual([]);
  });

  it('names the target database without credentials', () => {
    const t = databaseTarget(
      'postgresql://app_user:s3cret-pw@db.internal:5432/ssrs_test?sslmode=require',
    );
    expect(t).toBe('db.internal:5432/ssrs_test');
    expect(t).not.toContain('s3cret');
    expect(t).not.toContain('app_user');
    expect(databaseTarget('not a url')).toBe('(unreadable DATABASE_URL)');
  });

  it('parses --generation and --term', () => {
    expect(parseResendArgs({ generation: ' GEN2027 ', term: '2' })).toEqual({
      generationCode: 'GEN2027',
      termNumber: 2,
    });
    expect(parseResendArgs({ term: '2' })).toHaveProperty('error');
    expect(parseResendArgs({ generation: 'GEN2027' })).toHaveProperty('error');
    expect(parseResendArgs({ generation: 'GEN2027', term: 'x' })).toHaveProperty('error');
    expect(parseResendArgs({ generation: 'GEN 2027', term: '1' })).toHaveProperty('error');
  });
});
