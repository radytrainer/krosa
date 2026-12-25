'use client';

import { FOLLOWUP_REASON_MAX } from '@ssrs/shared';
import { useState, type ReactNode } from 'react';
import { charCount } from '@/components/followup/text';
import { Field, onSubmit } from '@/components/app/form';
import { Spinner } from '@/components/app/loading';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';

/** The reason of a follow-up (plain text) with the dialog's buttons. */
export function ReasonForm({
  initial = '',
  submitLabel,
  pending,
  error,
  onSave,
  onCancel,
}: {
  initial?: string;
  submitLabel: string;
  pending: boolean;
  error: ReactNode;
  onSave(reason: string): void;
  onCancel(): void;
}) {
  const [reason, setReason] = useState(initial);
  const text = reason.trim();
  const length = charCount(text);
  const tooLong = length > FOLLOWUP_REASON_MAX;
  return (
    <form className="space-y-4" onSubmit={onSubmit(() => onSave(text))}>
      <Field
        label="Reason"
        required
        hint={`Plain text. ${length} of ${FOLLOWUP_REASON_MAX} characters.`}
        error={tooLong ? `Too long: ${length} of at most ${FOLLOWUP_REASON_MAX} characters.` : null}
      >
        {(f) => (
          <Textarea
            {...f}
            className="max-h-60"
            value={reason}
            disabled={pending}
            onChange={(e) => setReason(e.target.value)}
          />
        )}
      </Field>
      {error ? (
        <div className="text-sm text-destructive" role="alert">
          {error}
        </div>
      ) : null}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={pending || !text || tooLong || text === initial}
          aria-busy={pending || undefined}
        >
          {pending ? <Spinner /> : null}
          {submitLabel}
        </Button>
      </DialogFooter>
    </form>
  );
}
