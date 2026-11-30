import { createHash } from 'node:crypto';
import { LINK_CODE_ALPHABET, LINK_CODE_LENGTH, isLinkCodeShape } from '../notifications.js';
import { generateLinkCode, hashLinkCode } from './link-code.js';

describe('generateLinkCode', () => {
  it('returns codes of the right length from the alphabet', () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generateLinkCode();
      expect(code).toHaveLength(LINK_CODE_LENGTH);
      for (const ch of code) expect(LINK_CODE_ALPHABET).toContain(ch);
      expect(isLinkCodeShape(code)).toBe(true);
    }
  });

  it('does not repeat', () => {
    const codes = new Set(Array.from({ length: 1000 }, () => generateLinkCode()));
    expect(codes.size).toBe(1000);
  });
});

describe('hashLinkCode', () => {
  it('is the sha256 hex of the normalized code', () => {
    const expected = createHash('sha256').update('ABCDEFGH23').digest('hex');
    expect(hashLinkCode('ABCDEFGH23')).toBe(expected);
    expect(hashLinkCode(' abcd-efgh 23 ')).toBe(expected);
    expect(hashLinkCode('ABCDEFGH23')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('differs for different codes', () => {
    expect(hashLinkCode('ABCDEFGH23')).not.toBe(hashLinkCode('ABCDEFGH24'));
  });
});
