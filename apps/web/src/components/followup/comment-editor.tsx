'use client';

import { FOLLOWUP_COMMENT_MAX } from '@ssrs/shared';
import { Bold, Italic, Link2, List } from 'lucide-react';
import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { charCount } from '@/components/followup/text';
import { Field, onSubmit } from '@/components/app/form';
import { Spinner } from '@/components/app/loading';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';

type Format = 'bold' | 'italic' | 'list' | 'link';

const TOOLS = [
  { format: 'bold', label: 'Bold', icon: Bold },
  { format: 'italic', label: 'Italic', icon: Italic },
  { format: 'list', label: 'List', icon: List },
  { format: 'link', label: 'Link', icon: Link2 },
] as const;

/** Applies a format to the selected text; returns the new text and what is selected after it. */
function applyFormat(format: Format, text: string, start: number, end: number) {
  const replace = (from: number, to: number, insert: string, selFrom: number, selTo: number) => ({
    text: text.slice(0, from) + insert + text.slice(to),
    start: from + selFrom,
    end: from + selTo,
  });
  const selected = text.slice(start, end);
  if (format === 'bold' || format === 'italic') {
    const mark = format === 'bold' ? '**' : '*';
    const from = mark.length;
    return replace(start, end, mark + selected + mark, from, from + selected.length);
  }
  if (format === 'link') {
    const label = selected || 'link text';
    const insert = `[${label}](https://)`;
    // The cursor waits after "https://", or on the label when there was no selection.
    return selected
      ? replace(start, end, insert, insert.length - 1, insert.length - 1)
      : replace(start, end, insert, 1, 1 + label.length);
  }
  // A list takes whole lines.
  const from = text.lastIndexOf('\n', start - 1) + 1;
  const next = text.indexOf('\n', end);
  const to = next === -1 ? text.length : next;
  const lines = text
    .slice(from, to)
    .split('\n')
    .map((line) => `- ${line}`)
    .join('\n');
  return replace(from, to, lines, lines.length, lines.length);
}

/** Writes or edits a comment. The text stays when saving fails. */
export function CommentEditor({
  label,
  initial = '',
  submitLabel,
  pending,
  error,
  onSave,
  onCancel,
}: {
  label: string;
  initial?: string;
  submitLabel: string;
  pending: boolean;
  error: string | null;
  /** `clear` empties the box, once the comment is saved. */
  onSave(body: string, clear: () => void): void;
  onCancel?: () => void;
}) {
  const [body, setBody] = useState(initial);
  const box = useRef<HTMLTextAreaElement>(null);
  const text = body.trim();
  const length = charCount(text);
  const tooLong = length > FOLLOWUP_COMMENT_MAX;

  const format = (kind: Format) => {
    const el = box.current;
    if (!el) return;
    const next = applyFormat(kind, body, el.selectionStart, el.selectionEnd);
    flushSync(() => setBody(next.text));
    el.focus();
    el.setSelectionRange(next.start, next.end);
  };

  return (
    <form className="space-y-2" onSubmit={onSubmit(() => onSave(text, () => setBody('')))}>
      <Field
        label={label}
        hint="For a link, use the link button or type [text](https://…); a pasted address stays plain text. Students never see comments."
        error={
          tooLong ? `Too long: ${length} of at most ${FOLLOWUP_COMMENT_MAX} characters.` : error
        }
      >
        {(f) => (
          <>
            <div className="flex gap-1" role="group" aria-label="Text format">
              {TOOLS.map((t) => (
                <Button
                  key={t.format}
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label={t.label}
                  title={t.label}
                  disabled={pending}
                  onClick={() => format(t.format)}
                >
                  <t.icon aria-hidden />
                </Button>
              ))}
            </div>
            <Textarea
              {...f}
              ref={box}
              className="max-h-96 min-h-24"
              value={body}
              disabled={pending}
              onChange={(e) => setBody(e.target.value)}
            />
          </>
        )}
      </Field>
      <div className="flex justify-end gap-2">
        {onCancel ? (
          <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button
          type="submit"
          disabled={pending || !text || tooLong || text === initial}
          aria-busy={pending || undefined}
        >
          {pending ? <Spinner /> : null}
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
