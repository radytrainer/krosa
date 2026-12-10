import { BotArgsError, generateBotPassword, parseBotArgs } from './bot-args.js';
import { checkPasswordPolicy } from '../auth/password-policy.js';

describe('bot CLI arguments', () => {
  it('parses create with a display name and --generate, ignoring a leading --', () => {
    expect(
      parseBotArgs([
        '--',
        'create',
        '--username',
        'followup',
        '--display-name',
        ' Follow-up ',
        '--generate',
      ]),
    ).toEqual({
      command: 'create',
      username: 'followup',
      displayName: 'Follow-up',
      generate: true,
    });
    expect(parseBotArgs(['create', '--username', 'followup'])).toEqual({
      command: 'create',
      username: 'followup',
      displayName: null,
      generate: false,
    });
  });

  it('parses the other commands', () => {
    expect(parseBotArgs(['reset-password', '--username', 'followup', '--generate'])).toEqual({
      command: 'reset-password',
      username: 'followup',
      generate: true,
    });
    for (const command of ['revoke-tokens', 'disable', 'enable'] as const) {
      expect(parseBotArgs([command, '--username', 'followup'])).toEqual({
        command,
        username: 'followup',
      });
    }
    expect(parseBotArgs(['list'])).toEqual({ command: 'list' });
  });

  it.each([
    [[]],
    [['delete', '--username', 'followup']],
    [['create']],
    [['create', '--username', 'x']],
    [['create', '--username', '1bot']],
    [['create', '--username', 'followup', '--password', 'secret']],
    [['disable', '--username', 'followup', '--generate']],
    [['revoke-tokens', '--username', 'followup', 'extra']],
    [['list', '--username', 'followup']],
  ])('refuses %j', (argv) => {
    expect(() => parseBotArgs(argv)).toThrow(BotArgsError);
  });

  it('never accepts a password on the command line (it would land in shell history)', () => {
    expect(() =>
      parseBotArgs(['reset-password', '--username', 'followup', '--password=x']),
    ).toThrow(BotArgsError);
  });

  it('generates 32-character base64url passwords that pass the policy', () => {
    const a = generateBotPassword();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(generateBotPassword()).not.toBe(a);
    expect(checkPasswordPolicy(a, 'followup')).toEqual([]);
  });
});
