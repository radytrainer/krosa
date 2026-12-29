import type { FollowupDoc } from '@ssrs/shared';
import { CommentDoc } from '@/components/followup/comment-doc-view';

/** All of a reason with its formatting; one from before the formatted editor is plain text. */
export function ReasonText({ doc, text }: { doc: FollowupDoc | null; text: string }) {
  return doc ? (
    <CommentDoc doc={doc} />
  ) : (
    <p className="text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap">{text}</p>
  );
}
