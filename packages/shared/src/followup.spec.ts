import { describe, expect, it } from 'vitest';
import {
  FOLLOWUP_BACKOFF_MS,
  FOLLOWUP_MAX_ATTEMPTS,
  followupBackoffMs,
  followupConfigStatus,
  followupIdempotencyKey,
  followupReleaseJob,
  followupSendJobOptions,
  FollowupTimeoutError,
  withTimeout,
} from './followup.js';

const full = {
  FOLLOWUP_POSTS_ENABLED: true,
  FOLLOWUP_BASE_URL: 'https://followup.example.org',
  FOLLOWUP_USERNAME: 'ssrs',
  FOLLOWUP_PASSWORD: 'secret-value-123',
};

describe('followupConfigStatus', () => {
  it('is on with all three and an https URL', () => {
    for (const NODE_ENV of ['production', 'development', 'test']) {
      expect(followupConfigStatus({ ...full, NODE_ENV })).toEqual({ enabled: true, reason: null });
    }
  });

  it('is off by default, even fully configured', () => {
    for (const FOLLOWUP_POSTS_ENABLED of [undefined, false]) {
      expect(
        followupConfigStatus({ ...full, NODE_ENV: 'production', FOLLOWUP_POSTS_ENABLED }),
      ).toEqual({ enabled: false, reason: 'FOLLOWUP_POSTS_ENABLED is not true' });
    }
  });

  it('is off when any variable is missing or blank, naming it but never a value', () => {
    const r = followupConfigStatus({ ...full, NODE_ENV: 'production', FOLLOWUP_PASSWORD: '  ' });
    expect(r).toEqual({ enabled: false, reason: 'FOLLOWUP_PASSWORD not set' });
    expect(
      followupConfigStatus({ NODE_ENV: 'production', FOLLOWUP_POSTS_ENABLED: true }).reason,
    ).toBe('FOLLOWUP_BASE_URL, FOLLOWUP_USERNAME, FOLLOWUP_PASSWORD not set');
  });

  it('refuses http outside development and test', () => {
    const http = { ...full, FOLLOWUP_BASE_URL: 'http://127.0.0.1:9999' };
    expect(followupConfigStatus({ ...http, NODE_ENV: 'production' })).toEqual({
      enabled: false,
      reason: 'FOLLOWUP_BASE_URL must be https outside development and test',
    });
    expect(followupConfigStatus({ ...http, NODE_ENV: 'test' }).enabled).toBe(true);
    expect(followupConfigStatus({ ...http, NODE_ENV: 'development' }).enabled).toBe(true);
  });

  it('refuses other schemes, bad URLs and URLs carrying credentials or a query', () => {
    for (const url of [
      'ftp://followup.example.org',
      'not a url',
      'https://user:pw@followup.example.org',
      'https://followup.example.org/?k=v',
    ]) {
      const r = followupConfigStatus({ ...full, FOLLOWUP_BASE_URL: url, NODE_ENV: 'test' });
      expect(r.enabled).toBe(false);
      expect(r.reason).not.toContain('pw');
      expect(r.reason).not.toContain(full.FOLLOWUP_PASSWORD);
    }
  });
});

describe('backoff and keys', () => {
  it('follows the B4 schedule: 7 waits between 8 attempts, about 4 hours', () => {
    expect(FOLLOWUP_MAX_ATTEMPTS).toBe(8);
    expect(FOLLOWUP_BACKOFF_MS).toHaveLength(FOLLOWUP_MAX_ATTEMPTS - 1);
    expect([1, 2, 3, 4, 5, 6, 7].map((a) => followupBackoffMs(a) / 60_000)).toEqual([
      1, 2, 5, 15, 30, 60, 120,
    ]);
    expect(followupBackoffMs(99)).toBe(120 * 60_000);
  });

  it('honours Retry-After up to one hour', () => {
    expect(followupBackoffMs(1, 5_000)).toBe(5_000);
    expect(followupBackoffMs(1, 0)).toBe(0);
    expect(followupBackoffMs(1, 5 * 3_600_000)).toBe(3_600_000);
    expect(followupBackoffMs(3, null)).toBe(5 * 60_000);
  });

  it('builds the key and the job options', () => {
    expect(followupIdempotencyKey('rel-1', 'TEST-0014')).toBe('rel-1.TEST-0014');
    const release = followupReleaseJob(
      { termId: 't1', trigger: 'TERM' },
      'rel-1',
      new Date('2027-01-02T03:04:05.000Z'),
    );
    expect(release).toEqual({
      name: 'followup.release',
      data: {
        releaseKey: 'rel-1',
        termId: 't1',
        releasedAt: '2027-01-02T03:04:05.000Z',
        trigger: 'TERM',
      },
      opts: {
        jobId: 'rel-1',
        attempts: 3,
        backoff: { type: 'exponential', delay: 10_000 },
        removeOnComplete: { age: 86_400, count: 1_000 },
        removeOnFail: { age: 7 * 86_400, count: 1_000 },
      },
    });
    expect(followupSendJobOptions('rel-1', 'TEST-0014')).toEqual({
      jobId: 'rel-1.TEST-0014',
      attempts: 8,
      backoff: { type: 'followup' },
      removeOnComplete: { age: 86_400, count: 1_000 },
      removeOnFail: { age: 7 * 86_400, count: 1_000 },
    });
  });
});

describe('withTimeout', () => {
  it('passes a settled promise through and rejects one that never settles', async () => {
    await expect(withTimeout(Promise.resolve(7), 50)).resolves.toBe(7);
    await expect(withTimeout(Promise.reject(new Error('boom')), 50)).rejects.toThrow('boom');
    await expect(withTimeout(new Promise(() => undefined), 20)).rejects.toBeInstanceOf(
      FollowupTimeoutError,
    );
  });
});
