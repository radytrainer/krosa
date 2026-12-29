'use client';

import type { FollowupDoc } from '@ssrs/shared';
import type { ReactNode } from 'react';
import { LazyCommentEditor } from '@/components/followup/lazy-comment-editor';

/**
 * The reason of a follow-up with the dialog's buttons. Closing the dialog discards the text: it is
 * kept nowhere else, so it can never show up for another student.
 */
export function ReasonForm(props: {
  initial?: { doc: FollowupDoc | null; body: string };
  submitLabel: string;
  pending: boolean;
  error: ReactNode;
  onSave(doc: FollowupDoc): void;
  onCancel(): void;
}) {
  return (
    <div className="space-y-1.5">
      <p aria-hidden className="text-sm font-medium">
        Reason <span className="text-destructive">*</span>
      </p>
      <LazyCommentEditor kind="reason" label="Reason" {...props} />
    </div>
  );
}
