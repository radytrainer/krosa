import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/**
 * The sync cursor of contract A6: base64url(JSON) + "." + base64url(HMAC-SHA256). It is bound to
 * the generation and to `updatedSince`, and carries the first page's `syncedAt` so every page of
 * one sync returns the same value. The key is derived (HKDF, fixed label) from the API's JWT
 * secret, so no new secret is needed and the JWT key itself never signs a cursor.
 */
export const CURSOR_MAX_LENGTH = 1024;
const KEY_LABEL = 'ssrs:integration-cursor:v1';

export interface SyncCursor {
  v: 1;
  /** `profile_updated_at` of the last student returned (ISO, ms). */
  t: string;
  /** Id of the last student returned. */
  id: string;
  /** Generation id. */
  g: string;
  /** `updatedSince` of the first page (ISO), or null. */
  s: string | null;
  /** The first page's `syncedAt` (ISO). */
  a: string;
}

export class InvalidCursorError extends Error {
  constructor() {
    super('Invalid cursor');
  }
}

export function cursorKey(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), KEY_LABEL, 32));
}

function sign(key: Buffer, body: string): string {
  return createHmac('sha256', key).update(body).digest('base64url');
}

export function encodeCursor(key: Buffer, cursor: SyncCursor): string {
  const body = Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
  return `${body}.${sign(key, body)}`;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Verifies the signature, the shape, and that the cursor belongs to this generation and this
 * `updatedSince`. Any failure is the same InvalidCursorError (400 INVALID_CURSOR).
 */
export function decodeCursor(
  key: Buffer,
  raw: string,
  expected: { generationId: string; updatedSince: string | null },
): SyncCursor {
  if (raw.length > CURSOR_MAX_LENGTH) throw new InvalidCursorError();
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot !== raw.lastIndexOf('.')) throw new InvalidCursorError();
  const body = raw.slice(0, dot);
  const presented = Buffer.from(raw.slice(dot + 1), 'base64url');
  const wanted = Buffer.from(sign(key, body), 'base64url');
  if (presented.length !== wanted.length || !timingSafeEqual(presented, wanted)) {
    throw new InvalidCursorError();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidCursorError();
  }
  const c = parsed as Partial<SyncCursor> | null;
  if (
    !c ||
    typeof c !== 'object' ||
    c.v !== 1 ||
    typeof c.t !== 'string' ||
    !ISO.test(c.t) ||
    typeof c.id !== 'string' ||
    !UUID.test(c.id) ||
    typeof c.g !== 'string' ||
    typeof c.a !== 'string' ||
    !ISO.test(c.a) ||
    !(c.s === null || (typeof c.s === 'string' && ISO.test(c.s)))
  ) {
    throw new InvalidCursorError();
  }
  if (c.g !== expected.generationId || c.s !== expected.updatedSince) {
    throw new InvalidCursorError();
  }
  return c as SyncCursor;
}
