import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  bearerKey,
  generateApiKey,
  hashApiKey,
  matchApiKey,
  newKeyText,
} from './integration-key.js';

describe('integration API key', () => {
  it('generates ssrsk_ + 32 random bytes base64url, different every time', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a).toMatch(/^ssrsk_[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a.slice(6), 'base64url')).toHaveLength(32);
    expect(a).not.toBe(b);
  });

  it('hashes to lowercase hex SHA-256', () => {
    const key = generateApiKey();
    expect(hashApiKey(key)).toBe(createHash('sha256').update(key).digest('hex'));
    expect(hashApiKey(key)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('reads only a Bearer header', () => {
    expect(bearerKey('Bearer abc')).toBe('abc');
    expect(bearerKey('bearer abc')).toBeNull();
    expect(bearerKey('Basic abc')).toBeNull();
    expect(bearerKey('Bearer a b')).toBeNull();
    expect(bearerKey(undefined)).toBeNull();
    expect(bearerKey(['Bearer abc'])).toBeNull();
  });

  it('matches either configured key and returns the first 8 hex of its hash', () => {
    const current = generateApiKey();
    const next = generateApiKey();
    const hashes = [hashApiKey(current), hashApiKey(next)];
    expect(matchApiKey(current, hashes)).toBe(hashes[0]!.slice(0, 8));
    expect(matchApiKey(next, hashes)).toBe(hashes[1]!.slice(0, 8));
    expect(matchApiKey(generateApiKey(), hashes)).toBeNull();
    expect(matchApiKey(null, hashes)).toBeNull();
    expect(matchApiKey(current, [])).toBeNull();
    // The hash itself is not a key.
    expect(matchApiKey(hashes[0]!, hashes)).toBeNull();
  });

  it('prints the key, its hash and where each goes', () => {
    const key = generateApiKey();
    const text = newKeyText(key);
    expect(text).toContain(`Key:  ${key}`);
    expect(text).toContain(`Hash: ${hashApiKey(key)}`);
    expect(text).toContain('INTEGRATION_API_KEY_HASHES');
    expect(text).toContain('Follow-up');
  });
});
