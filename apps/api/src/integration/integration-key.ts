import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * The Follow-up integration's shared API key (Part A). The server keeps only SHA-256 hashes
 * (`INTEGRATION_API_KEY_HASHES`); the key itself is handed to Follow-up once and never stored.
 */
export const API_KEY_PREFIX = 'ssrsk_';
const KEY_BYTES = 32;
/** `ssrsk_` + 32 bytes base64url (43 characters). Anything else is refused before hashing. */
const KEY_FORMAT = /^ssrsk_[A-Za-z0-9_-]{43}$/;
const BEARER = /^Bearer ([^\s]{1,200})$/;

/** A new key: `ssrsk_` + 32 random bytes, base64url. */
export function generateApiKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(KEY_BYTES).toString('base64url')}`;
}

/** Lowercase hex SHA-256, the form kept in `INTEGRATION_API_KEY_HASHES`. */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** The key of an `Authorization: Bearer <key>` header, or null. */
export function bearerKey(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  return BEARER.exec(header)?.[1] ?? null;
}

/**
 * The key id (first 8 hex of the matching hash) when the key matches one of the configured
 * hashes, else null. Every hash is compared in constant time, whichever matches.
 */
export function matchApiKey(key: string | null, hashes: readonly string[]): string | null {
  if (key === null || !KEY_FORMAT.test(key)) return null;
  const presented = Buffer.from(hashApiKey(key), 'hex');
  let match: string | null = null;
  for (const hash of hashes) {
    const expected = Buffer.from(hash, 'hex');
    if (expected.length === presented.length && timingSafeEqual(expected, presented)) {
      match ??= hash.slice(0, 8);
    }
  }
  return match;
}

/** What `integration:new-key` prints: the key, its hash and where each goes. Writes nothing. */
export function newKeyText(key: string = generateApiKey()): string {
  return [
    `Key:  ${key}`,
    `Hash: ${hashApiKey(key)}`,
    '',
    'Put the hash in INTEGRATION_API_KEY_HASHES (comma separated, at most 2: current and next)',
    'and give the key to Follow-up. The key is shown only now; this server keeps only the hash.',
    '',
  ].join('\n');
}
