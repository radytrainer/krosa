import { createHash, randomInt } from 'node:crypto';
import { LINK_CODE_ALPHABET, LINK_CODE_LENGTH, normalizeLinkCode } from '../notifications.js';

/**
 * A new one-time group link code: LINK_CODE_LENGTH characters drawn uniformly (crypto.randomInt)
 * from LINK_CODE_ALPHABET. Shown to the admin once; only its hash is stored.
 */
export function generateLinkCode(): string {
  let code = '';
  for (let i = 0; i < LINK_CODE_LENGTH; i += 1) {
    code += LINK_CODE_ALPHABET[randomInt(LINK_CODE_ALPHABET.length)];
  }
  return code;
}

/** SHA-256 hex of the normalized code (the value stored in `chat_link_codes.code_hash`). */
export function hashLinkCode(code: string): string {
  return createHash('sha256').update(normalizeLinkCode(code), 'utf8').digest('hex');
}
