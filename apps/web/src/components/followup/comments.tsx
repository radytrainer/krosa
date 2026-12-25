'use client';

import type { FollowupComment, FollowupCommentVersion } from '@ssrs/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { MessageSquare, Pencil } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { CommentEditor } from '@/components/followup/comment-editor';
import { CommentMarkdown } from '@/components/followup/comment-markdown';
import { followupError } from '@/components/followup/text';
import { Pagination } from '@/components/app/pagination';
import { EmptyState, ErrorState, LoadingRows } from '@/components/app/states';
import { useVisitState } from '@/components/app/use-visit-state';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { apiFetch } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { apiKey, json, qs, useApi } from '@/lib/query';
import type { Paginated } from '@/lib/types';

const PAGE_SIZE = 10;

/** Saves a comment, then loads the thread (and the board's counts) again. */
function useSaveComment(cardId: string, path: string, method: 'POST' | 'PATCH') {
  const queryClient = useQueryClient();
  return useMutation<FollowupComment, Error, string>({
    mutationFn: (body) => apiFetch<FollowupComment>(path, json({ body }, method)),
    onSuccess: async () => {
      toast.success('Comment saved.');
      void queryClient.invalidateQueries({ queryKey: apiKey('/admin/followup/boards') });
      await queryClient.invalidateQueries({
        queryKey: apiKey(`/admin/followup/cards/${cardId}/comments`),
      });
    },
  });
}

/** The card's thread, newest first. `canWrite`: may comment, and the board is not read-only. */
export function Comments({ cardId, canWrite }: { cardId: string; canWrite: boolean }) {
  const [page, setPage] = useState(1);
  const path = `/admin/followup/cards/${cardId}/comments`;
  const { data, error, refetch } = useApi<Paginated<FollowupComment>>(
    `${path}${qs({ page, pageSize: PAGE_SIZE })}`,
    { keepPrevious: true, staleTime: 0, refetchOnReconnect: false },
  );
  const add = useSaveComment(cardId, path, 'POST');

  return (
    <div className="space-y-4">
      {canWrite ? (
        <CommentEditor
          label="New comment"
          submitLabel="Add comment"
          pending={add.isPending}
          error={add.error ? followupError(add.error) : null}
          onSave={(body, clear) =>
            add.mutate(body, {
              onSuccess: () => {
                clear();
                setPage(1);
              },
            })
          }
        />
      ) : null}
      {error ? (
        <ErrorState error={error} onRetry={() => refetch()} />
      ) : !data ? (
        <LoadingRows rows={3} label="Loading comments" />
      ) : data.data.length === 0 ? (
        <EmptyState icon={<MessageSquare className="size-8" />} title="No comments yet" />
      ) : (
        <>
          <ul className="space-y-3" aria-label="Comments">
            {data.data.map((c) => (
              <Comment key={c.id} cardId={cardId} comment={c} canWrite={canWrite} />
            ))}
          </ul>
          <Pagination {...data.meta} onPage={setPage} />
        </>
      )}
    </div>
  );
}

function Comment({
  cardId,
  comment,
  canWrite,
}: {
  cardId: string;
  comment: FollowupComment;
  canWrite: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const save = useSaveComment(cardId, `/admin/followup/comments/${comment.id}`, 'PATCH');
  const stop = () => {
    setEditing(false);
    save.reset();
  };
  return (
    <li className="space-y-2 rounded-xl p-3 ring-1 ring-foreground/10">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span className="text-sm font-medium break-words text-foreground">
          {comment.author.name}
        </span>
        <span>{formatDateTime(comment.createdAt)}</span>
        {comment.editedAt ? <EarlierVersions comment={comment} /> : null}
        {comment.isOwn && canWrite && !editing ? (
          <Button variant="ghost" size="xs" className="ml-auto" onClick={() => setEditing(true)}>
            <Pencil aria-hidden />
            Edit<span className="sr-only"> your comment</span>
          </Button>
        ) : null}
      </div>
      {editing ? (
        <CommentEditor
          label="Edit your comment"
          initial={comment.body}
          submitLabel="Save comment"
          pending={save.isPending}
          error={save.error ? followupError(save.error) : null}
          onSave={(body) => save.mutate(body, { onSuccess: stop })}
          onCancel={stop}
        />
      ) : (
        <CommentMarkdown body={comment.body} />
      )}
    </li>
  );
}

/** "edited": opens the earlier texts, loaded only then. */
function EarlierVersions({ comment }: { comment: FollowupComment }) {
  const [open, setOpen] = useVisitState(false);
  const { data, error, refetch } = useApi<FollowupCommentVersion[]>(
    open ? `/admin/followup/comments/${comment.id}/versions` : null,
    { staleTime: 0, refetchOnReconnect: false },
  );
  return (
    <>
      <button
        type="button"
        className="rounded underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
        onClick={() => setOpen(true)}
      >
        edited {formatDateTime(comment.editedAt)}
        <span className="sr-only">, show earlier texts</span>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Earlier texts</DialogTitle>
            <DialogDescription>
              What this comment by {comment.author.name} said before each edit, newest first.
            </DialogDescription>
          </DialogHeader>
          {error ? (
            <ErrorState error={error} onRetry={() => refetch()} />
          ) : !data ? (
            <LoadingRows rows={2} label="Loading earlier texts" />
          ) : (
            <ul className="space-y-3">
              {data.map((v) => (
                <li key={v.id} className="space-y-1 rounded-lg bg-muted/50 p-3">
                  <p className="text-xs text-muted-foreground">
                    Until {formatDateTime(v.replacedAt)}
                  </p>
                  <CommentMarkdown body={v.body} />
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
