import { parseLinkCommand } from './link-command.js';

const BOT = 'krosa_test_bot';

describe('parseLinkCommand', () => {
  it('reads /link CODE and /link@bot CODE', () => {
    expect(parseLinkCommand('/link ABCDEFGH23', BOT)).toEqual({ kind: 'link', code: 'ABCDEFGH23' });
    expect(parseLinkCommand('/link@krosa_test_bot ABCD-EFGH 23', BOT)).toEqual({
      kind: 'link',
      code: 'ABCD-EFGH 23',
    });
  });

  it('is case-insensitive for the command and the bot name', () => {
    expect(parseLinkCommand('/LINK abc', BOT)).toEqual({ kind: 'link', code: 'abc' });
    expect(parseLinkCommand('/Link@KROSA_TEST_BOT abc', BOT)).toEqual({
      kind: 'link',
      code: 'abc',
    });
  });

  it('ignores commands for other bots', () => {
    expect(parseLinkCommand('/link@other_bot ABCDEFGH23', BOT)).toEqual({ kind: 'none' });
  });

  it('returns an empty code when none is given', () => {
    expect(parseLinkCommand('/link', BOT)).toEqual({ kind: 'link', code: '' });
    expect(parseLinkCommand('/link@krosa_test_bot', BOT)).toEqual({ kind: 'link', code: '' });
  });

  it('ignores other text and look-alike commands', () => {
    for (const text of [
      undefined,
      '',
      'hello',
      'please /link ABC',
      '/linked ABC',
      '/start',
      '/link_x A',
    ]) {
      expect(parseLinkCommand(text, BOT)).toEqual({ kind: 'none' });
    }
  });

  it('keeps only the first line and caps the length', () => {
    expect(parseLinkCommand('/link ABC\nsecond line', BOT)).toEqual({ kind: 'link', code: 'ABC' });
    const long = parseLinkCommand(`/link ${'A'.repeat(500)}`, BOT);
    expect(long.kind === 'link' && long.code.length).toBe(64);
  });
});
