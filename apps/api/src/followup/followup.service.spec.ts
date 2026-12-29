import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuditEvent, AuditService } from '../audit/audit.service.js';
import type { ApiEnv } from '../config/env.js';
import { FollowupService } from './followup.service.js';

function service(add: () => Promise<unknown>) {
  const rows: AuditEvent[] = [];
  const audit = { record: (e: AuditEvent) => void rows.push(e) } as unknown as AuditService;
  const env = { followup: { enabled: true, reason: null } } as unknown as ApiEnv;
  const svc = new FollowupService(env, audit);
  // No Redis: the queue is a fake (onModuleInit is not called).
  (svc as unknown as { queue: { add: typeof add } }).queue = { add };
  return { svc, rows };
}

describe('FollowupService.enqueueRelease', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives up on an add that never answers after 3 s: not queued, audited, never thrown', async () => {
    vi.useFakeTimers();
    const { svc, rows } = service(() => new Promise(() => undefined));
    const done = svc.enqueueRelease({ termId: 't1', trigger: 'TERM', actorUserId: 'a1' });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(rows).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(done).resolves.toBeUndefined();
    expect(rows).toEqual([
      {
        action: 'followup.release.not_queued',
        actorUserId: 'a1',
        entityType: 'term',
        entityId: 't1',
        metadata: { termId: 't1', trigger: 'TERM' },
      },
    ]);
  });

  it('queues one release job with a new key and writes nothing', async () => {
    const calls: unknown[][] = [];
    const { svc, rows } = service((...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve({});
    });
    await svc.enqueueRelease({ termId: 't1', trigger: 'SOURCE', actorUserId: 'a1' });
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('followup.release');
    expect(calls[0]![1]).toMatchObject({ termId: 't1', trigger: 'SOURCE' });
    expect(rows).toEqual([]);
  });
});
