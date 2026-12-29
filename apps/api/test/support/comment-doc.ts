import type { FollowupDoc } from '@ssrs/shared';

/** The document of a comment without formatting: one paragraph per line. */
export const textDoc = (text: string): FollowupDoc => ({
  type: 'doc',
  content: text
    .split('\n')
    .map((line) =>
      line === ''
        ? { type: 'paragraph' as const }
        : { type: 'paragraph' as const, content: [{ type: 'text' as const, text: line }] },
    ),
});
