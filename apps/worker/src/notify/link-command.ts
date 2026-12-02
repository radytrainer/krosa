/**
 * Pure parser for the group link command (docs/plan-group-chat-notifications.md §3):
 * `/link CODE` or `/link@<bot> CODE`. The command is case-insensitive; a command addressed to
 * another bot is ignored. Anything else is not a link command.
 */
export type LinkCommand =
  | { kind: 'link'; /** As typed after the command (trimmed); may be empty. */ code: string }
  | { kind: 'none' };

const COMMAND = /^\/link(?:@([A-Za-z0-9_]{1,64}))?(?=\s|$)([\s\S]*)$/i;

export function parseLinkCommand(text: string | undefined, botUsername: string): LinkCommand {
  if (typeof text !== 'string') return { kind: 'none' };
  const match = COMMAND.exec(text.trimStart());
  if (!match) return { kind: 'none' };
  const target = match[1];
  if (target !== undefined && target.toLowerCase() !== botUsername.toLowerCase()) {
    return { kind: 'none' };
  }
  // Only the first line counts; a code is short, so cap what is looked at.
  const code = (match[2] ?? '').split(/\r?\n/, 1)[0]?.trim().slice(0, 64) ?? '';
  return { kind: 'link', code };
}
