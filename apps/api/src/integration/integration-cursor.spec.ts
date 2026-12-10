import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  cursorKey,
  decodeCursor,
  encodeCursor,
  InvalidCursorError,
  type SyncCursor,
} from './integration-cursor.js';
import { auditPathValues } from './integration-request.js';
import { likePattern } from './integration-students.service.js';
import { SyncStudentsQueryDto } from './integration.dto.js';

const key = cursorKey('x'.repeat(32));
const cursor: SyncCursor = {
  v: 1,
  t: '2027-03-01T08:15:30.123Z',
  id: '0193f6c2-7d4e-7b1a-9c3e-1f2a3b4c5d6e',
  g: '0193f6c2-0000-7000-8000-000000000001',
  s: null,
  a: '2027-03-01T08:00:00.000Z',
};
const expected = { generationId: cursor.g, updatedSince: null };

describe('sync cursor', () => {
  it('round-trips', () => {
    expect(decodeCursor(key, encodeCursor(key, cursor), expected)).toEqual(cursor);
  });

  it('uses a key derived from the secret, not the secret itself', () => {
    expect(key).toHaveLength(32);
    expect(key.equals(Buffer.from('x'.repeat(32)))).toBe(false);
    expect(cursorKey('y'.repeat(32)).equals(key)).toBe(false);
  });

  it('refuses a cursor signed with another key', () => {
    const other = encodeCursor(cursorKey('y'.repeat(32)), cursor);
    expect(() => decodeCursor(key, other, expected)).toThrow(InvalidCursorError);
  });

  it('refuses a cursor whose body was changed', () => {
    const [, sig] = encodeCursor(key, cursor).split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...cursor, t: '2020-01-01T00:00:00.000Z' }),
    ).toString('base64url');
    expect(() => decodeCursor(key, `${forged}.${sig}`, expected)).toThrow(InvalidCursorError);
  });

  it('is bound to the generation and to updatedSince', () => {
    const raw = encodeCursor(key, cursor);
    expect(() => decodeCursor(key, raw, { generationId: 'another', updatedSince: null })).toThrow(
      InvalidCursorError,
    );
    expect(() =>
      decodeCursor(key, raw, { generationId: cursor.g, updatedSince: '2027-01-01T00:00:00.000Z' }),
    ).toThrow(InvalidCursorError);
    const since = { ...cursor, s: '2027-01-01T00:00:00.000Z' };
    expect(
      decodeCursor(key, encodeCursor(key, since), {
        generationId: cursor.g,
        updatedSince: since.s,
      }),
    ).toEqual(since);
  });

  it.each(['', '.', 'abc', 'a.b.c', 'x'.repeat(2000), 'eyJ2IjoxfQ.'])(
    'refuses garbage: %s',
    (raw) => {
      expect(() => decodeCursor(key, raw, expected)).toThrow(InvalidCursorError);
    },
  );

  it('refuses a correctly signed body of the wrong shape', () => {
    const bad = encodeCursor(key, { ...cursor, v: 2 } as unknown as SyncCursor);
    expect(() => decodeCursor(key, bad, expected)).toThrow(InvalidCursorError);
  });
});

describe('search pattern', () => {
  it('treats %, _ and \\ literally', () => {
    expect(likePattern('PNC_1')).toBe('%PNC\\_1%');
    expect(likePattern('50%')).toBe('%50\\%%');
    expect(likePattern('a\\b')).toBe('%a\\\\b%');
    expect(likePattern('ដារា')).toBe('%ដារា%');
  });
});

describe('audited path values (review L2)', () => {
  it('keeps well-formed values (student ID normalised) and cuts anything else to 64', () => {
    expect(auditPathValues({ generationCode: 'GEN2027', studentId: ' pnc2027-001 ' })).toEqual({
      generationCode: 'GEN2027',
      studentId: 'PNC2027-001',
    });
    const long = 'x y'.repeat(100);
    const out = auditPathValues({ generationCode: long, studentId: long });
    expect(out.generationCode).toHaveLength(64);
    expect(out.studentId).toHaveLength(64);
    expect(auditPathValues({})).toEqual({});
  });
});

const errorsFor = async (updatedSince: string) =>
  (await validate(plainToInstance(SyncStudentsQueryDto, { updatedSince }))).length;

describe('updatedSince (review N6)', () => {
  it('requires Z or a UTC offset', async () => {
    expect(await errorsFor('2027-03-01T08:15:30.123Z')).toBe(0);
    expect(await errorsFor('2027-03-01T15:15:30+07:00')).toBe(0);
    expect(await errorsFor('2027-03-01T15:15:30+0700')).toBe(0);
    expect(await errorsFor('2027-03-01T08:15:30')).toBeGreaterThan(0);
    expect(await errorsFor('2027-03-01')).toBeGreaterThan(0);
  });
});
