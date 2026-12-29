'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { setDraft, useDraftState } from '@/components/followup/comment-draft';
import type { CommentEditorProps } from '@/components/followup/comment-editor';
import { Spinner } from '@/components/app/loading';
import { Button } from '@/components/ui/button';

/**
 * The editor, downloaded when it is first needed. A query rather than next/dynamic: when the
 * download fails, only this box says so and offers another try, instead of the whole page failing.
 */
function useEditorChunk(enabled: boolean) {
  return useQuery({
    queryKey: ['comment-editor-chunk'],
    queryFn: () => import('@/components/followup/comment-editor').then((m) => ({ ...m })),
    enabled,
    staleTime: Infinity,
    gcTime: Infinity,
    structuralSharing: false,
  });
}

/** Without a `path` it opens at once. `closedLabel`: a plain box until someone clicks it, or an unsent text is waiting in it. */
export function LazyCommentEditor({
  closedLabel,
  ...props
}: CommentEditorProps & { closedLabel?: string }) {
  const queryClient = useQueryClient();
  const { path } = props;
  const open = useDraftState(path).open || !path;
  const [near, setNear] = useState(false);
  const chunk = useEditorChunk(open || near);
  const Editor = chunk.data?.CommentEditor;

  if (open && Editor) return <Editor {...props} />;
  if (open && chunk.error) {
    return (
      <div role="alert" className="space-y-2 rounded-lg border border-destructive p-2.5 text-sm">
        <p>The editor could not be loaded. Check the connection.</p>
        <Button variant="outline" size="sm" onClick={() => chunk.refetch()}>
          Try again
        </Button>
        {props.onCancel ? (
          <Button variant="outline" size="sm" className="ml-2" onClick={props.onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <button
      type="button"
      aria-label={props.label}
      aria-busy={open || undefined}
      className="flex min-h-11 w-full cursor-text items-center gap-2 rounded-lg border border-input bg-card px-2.5 text-left text-sm text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
      onFocus={() => setNear(true)}
      onClick={() => {
        if (path) setDraft(queryClient, path, { doc: null, focus: true });
      }}
    >
      {open ? <Spinner /> : null}
      {open ? 'Opening the editor…' : closedLabel}
    </button>
  );
}
