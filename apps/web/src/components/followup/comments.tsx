'use client';

import type {
  FollowupCardEvent,
  FollowupComment,
  FollowupCommentVersion,
  FollowupDoc,
} from '@ssrs/shared';
import {
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { Bot, MessageSquare, Pencil } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { CommentDoc } from '@/components/followup/comment-doc-view';
import { setDraft, useDraftState } from '@/components/followup/comment-draft';
import { CommentMarkdown } from '@/components/followup/comment-markdown';
import { LazyCommentEditor } from '@/components/followup/lazy-comment-editor';
import { commentError, personName } from '@/components/followup/text';
import { itemId, thread, type CommentItem, type MoveItem } from '@/components/followup/thread';
import { Spinner } from '@/components/app/loading';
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
import { formatDateTime, formatTime, initials } from '@/lib/format';
import { apiKey, json, qs, useApi } from '@/lib/query';
import type { Paginated } from '@/lib/types';
import { cn } from '@/lib/utils';

const PAGE_SIZE = 20;

const commentsPath = (cardId: string) => `/admin/followup/cards/${cardId}/comments`;
const eventsPath = (cardId: string) => `/admin/followup/cards/${cardId}/events`;
const movesKey = (cardId: string) => [...apiKey(eventsPath(cardId)), 'moves'];

/**
 * Saves a comment, clears its draft and loads the thread (and the board's counts) again. All of it
 * in the mutation's own callbacks and state, which go on when the page is left meanwhile: a comment
 * that was sent never comes back as a draft, nor can it be sent again while it is on its way.
 */
function useSaveComment(cardId: string, path: string, method: 'POST' | 'PATCH') {
  const queryClient = useQueryClient();
  const mutationKey = ['save-comment', path];
  const { mutate } = useMutation<FollowupComment, Error, FollowupDoc>({
    mutationKey,
    mutationFn: (doc) => apiFetch<FollowupComment>(path, json({ doc }, method)),
    onSuccess: async () => {
      toast.success('Comment saved.');
      void queryClient.invalidateQueries({ queryKey: apiKey('/admin/followup/boards') });
      if (method === 'POST') setDraft(queryClient, path, { doc: null, focus: false });
      // Someone may have moved the student meanwhile.
      void queryClient.invalidateQueries({ queryKey: movesKey(cardId) });
      await queryClient.invalidateQueries({ queryKey: apiKey(commentsPath(cardId)) });
      // An edit closes once the thread has the new text.
      if (method === 'PATCH') setDraft(queryClient, path, null);
    },
  });
  const last = useMutationState({
    filters: { mutationKey, exact: true },
    select: ({ state }) => ({ status: state.status, error: state.error }),
  }).at(-1);
  return {
    save: mutate,
    pending: last?.status === 'pending',
    error: last?.error ? commentError(last.error) : null,
    /** Forgets the text and what went wrong. */
    cancel: () => {
      const cache = queryClient.getMutationCache();
      for (const m of cache.findAll({ mutationKey, exact: true })) cache.remove(m);
      setDraft(queryClient, path, null);
    },
  };
}

/** Every move out and back, newest first. */
function useMoves(cardId: string) {
  const path = eventsPath(cardId);
  return useQuery({
    queryKey: movesKey(cardId),
    queryFn: async () => {
      const moves: FollowupCardEvent[] = [];
      // One page, but for a student moved more than a hundred times.
      for (let page = 1; ; page++) {
        const { data, meta } = await apiFetch<Paginated<FollowupCardEvent>>(
          `${path}${qs({ page, pageSize: 100, moves: true })}`,
        );
        moves.push(...data);
        if (data.length === 0 || meta.page * meta.pageSize >= meta.total) return moves;
      }
    },
    staleTime: 0,
    refetchOnReconnect: false,
  });
}

function CommentText({ comment }: { comment: { doc: FollowupDoc | null; body: string } }) {
  return comment.doc ? <CommentDoc doc={comment.doc} /> : <CommentMarkdown body={comment.body} />;
}

/**
 * The card's comments as a chat: the newest at the bottom, the box to write below them.
 * `canWrite`: may comment, and the board is not read-only. `studentName`: for what System writes.
 */
export function Comments({
  cardId,
  studentName,
  canWrite,
}: {
  cardId: string;
  studentName: string;
  canWrite: boolean;
}) {
  const path = commentsPath(cardId);
  const add = useSaveComment(cardId, path, 'POST');
  const { data, error, refetch, hasNextPage, isFetchingNextPage, fetchNextPage } = useInfiniteQuery(
    {
      queryKey: [...apiKey(path), 'thread'],
      queryFn: ({ pageParam }) =>
        apiFetch<Paginated<FollowupComment>>(
          `${path}${qs({ page: pageParam, pageSize: PAGE_SIZE })}`,
        ),
      initialPageParam: 1,
      getNextPageParam: ({ meta }) =>
        meta.page * meta.pageSize < meta.total ? meta.page + 1 : undefined,
      staleTime: 0,
      refetchOnReconnect: false,
    },
  );
  const moves = useMoves(cardId);
  const items = data
    ? thread(
        data.pages.flatMap((p) => p.data),
        moves.data,
        !hasNextPage,
      )
    : [];

  const box = useRef<HTMLDivElement>(null);
  /** Measured from the bottom, which stays in place when earlier comments come in on top. */
  const fromBottom = useRef(0);
  const lastNewest = useRef<string | undefined>(undefined);
  const latest = items.at(-1);
  const newest = latest && itemId(latest);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (lastNewest.current !== newest) fromBottom.current = el.clientHeight;
    lastNewest.current = newest;
    el.scrollTop = el.scrollHeight - fromBottom.current;
  }, [newest, items.length]);
  // The box gets lower when the editor opens or grows: the newest comment stays in view.
  useEffect(() => {
    const el = box.current;
    if (!el) return undefined;
    let height = el.clientHeight;
    const observer = new ResizeObserver(() => {
      if (fromBottom.current <= height + 2) el.scrollTop = el.scrollHeight;
      height = el.clientHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <section
      aria-labelledby="comments-title"
      className="flex max-h-[85dvh] flex-col rounded-xl bg-muted/60 ring-1 ring-foreground/10 lg:max-h-[calc(100dvh-4rem)]"
    >
      <h2 id="comments-title" className="border-b px-3 py-2.5 text-base font-semibold">
        Comments
      </h2>
      {/* Not in the thread, which opens at its end. */}
      {data && moves.error ? (
        <p role="alert" className="border-b px-3 py-1.5 text-xs text-muted-foreground">
          Moves out and back could not be loaded.{' '}
          <Button variant="link" size="xs" onClick={() => moves.refetch()}>
            Try again
          </Button>
        </p>
      ) : null}
      <div
        ref={box}
        role="region"
        aria-label="Comment thread"
        tabIndex={0}
        className="relative min-h-32 flex-1 overflow-y-auto overscroll-contain px-3 py-3 outline-none [overflow-anchor:none] focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
        onScroll={(e) => {
          fromBottom.current = e.currentTarget.scrollHeight - e.currentTarget.scrollTop;
        }}
      >
        {error && data ? (
          <div className="mb-3">
            <ErrorState error={error} onRetry={() => refetch()} />
          </div>
        ) : null}
        {hasNextPage ? (
          <div className="mb-3 flex justify-center">
            <Button
              variant="outline"
              size="sm"
              disabled={isFetchingNextPage}
              aria-busy={isFetchingNextPage || undefined}
              onClick={() => void fetchNextPage()}
            >
              {isFetchingNextPage ? <Spinner /> : null}
              Show earlier comments
            </Button>
          </div>
        ) : null}
        {!data ? (
          error ? (
            <ErrorState error={error} onRetry={() => refetch()} />
          ) : (
            <LoadingRows rows={3} label="Loading comments" />
          )
        ) : items.length === 0 ? (
          <EmptyState icon={<MessageSquare className="size-8" />} title="No comments yet" />
        ) : (
          <ul aria-label="Comments">
            {items.map((item) =>
              'move' in item ? (
                <Move key={itemId(item)} item={item} />
              ) : (
                <Comment
                  key={itemId(item)}
                  cardId={cardId}
                  studentName={studentName}
                  item={item}
                  canWrite={canWrite}
                />
              ),
            )}
          </ul>
        )}
      </div>
      {canWrite ? (
        <div className="relative max-h-[min(50dvh,calc(85dvh-11.5rem))] shrink-0 overflow-y-auto rounded-b-xl border-t bg-card p-3">
          <LazyCommentEditor
            closedLabel="Write a comment…"
            label="New comment"
            submitLabel="Add comment"
            path={path}
            pending={add.pending}
            error={add.error}
            onSave={add.save}
          />
        </div>
      ) : null}
    </section>
  );
}

function Day({ day }: { day: string | null }) {
  return day ? (
    <p className="my-3 text-center text-xs">
      <span className="inline-block rounded-full bg-card px-2.5 py-1 font-medium text-muted-foreground ring-1 ring-foreground/10">
        {day}
      </span>
    </p>
  ) : null;
}

/** Not a comment: a dark line in the middle, where a day is a light one. */
function Move({ item: { move, day } }: { item: MoveItem }) {
  return (
    <li className="mt-3 first:mt-0">
      <Day day={day} />
      <p className="text-center text-xs">
        <span className="inline-block max-w-full rounded-2xl bg-muted-foreground px-3 py-1 wrap-anywhere text-card">
          <span className="font-semibold">{personName(move.actor)}</span>{' '}
          {move.type === 'MOVED_OUT' ? 'moved the student out' : 'moved the student back in'}{' '}
          <time
            dateTime={move.createdAt}
            title={formatDateTime(move.createdAt)}
            className="ml-1 whitespace-nowrap"
          >
            {formatTime(move.createdAt)}
          </time>
        </span>
      </p>
    </li>
  );
}

function Comment({
  cardId,
  studentName,
  item: { comment, day, first, last, tone },
  canWrite,
}: {
  cardId: string;
  studentName: string;
  item: CommentItem;
  canWrite: boolean;
}) {
  const queryClient = useQueryClient();
  const path = `/admin/followup/comments/${comment.id}`;
  const { save, pending, error, cancel } = useSaveComment(cardId, path, 'PATCH');
  const editing = useDraftState(path).open && canWrite && !!comment.author;
  /** The Edit button gets the focus back when the editor it opened closes. */
  const [edited, setEdited] = useState(false);
  const system = !comment.author;
  const own = comment.isOwn && !system;
  return (
    <li className={first ? 'mt-3 first:mt-0' : 'mt-1'}>
      <Day day={day} />
      {editing ? (
        <div className="space-y-2 rounded-xl bg-card p-2.5 ring-1 ring-foreground/10">
          <p className="text-sm font-medium">Edit your comment</p>
          <LazyCommentEditor
            label="Edit your comment"
            initial={comment}
            submitLabel="Save comment"
            path={path}
            pending={pending}
            error={error}
            onSave={save}
            onCancel={cancel}
          />
        </div>
      ) : (
        <div className={cn('flex items-end gap-2', own ? 'justify-end pl-8' : 'pr-4')}>
          {own ? null : (
            <span
              aria-hidden
              className={cn(
                'flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
                last ? tone.avatar : 'invisible',
              )}
            >
              {comment.author ? initials(comment.author.name) : <Bot className="size-4.5" />}
            </span>
          )}
          <div
            className={cn(
              'min-w-0 rounded-2xl px-3 py-2 ring-1',
              own ? 'bg-accent ring-primary/15' : 'bg-card ring-foreground/10',
              last && (own ? 'rounded-br-sm' : 'rounded-bl-sm'),
            )}
          >
            <p
              className={cn(
                'text-xs font-semibold wrap-anywhere',
                first && !own ? tone.name : 'sr-only',
              )}
            >
              {personName(comment.author)}
            </p>
            {system ? (
              <div className="mb-1 text-sm leading-relaxed wrap-anywhere">
                <p className="font-semibold">Term {comment.termNumber}</p>
                <p>{studentName}</p>
              </div>
            ) : null}
            <CommentText comment={comment} />
            <div className="mt-1 flex flex-wrap items-center justify-end gap-x-2 text-xs text-muted-foreground">
              {own && canWrite ? (
                <Button
                  variant="ghost"
                  size="xs"
                  className="mr-auto -ml-2 text-muted-foreground"
                  autoFocus={edited}
                  onClick={() => {
                    setEdited(true);
                    setDraft(queryClient, path, { doc: null, focus: true });
                  }}
                >
                  <Pencil aria-hidden />
                  Edit<span className="sr-only"> your comment</span>
                </Button>
              ) : null}
              {comment.editedAt ? <EarlierVersions comment={comment} /> : null}
              <time dateTime={comment.createdAt} title={formatDateTime(comment.createdAt)}>
                {formatTime(comment.createdAt)}
              </time>
            </div>
          </div>
        </div>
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
        title={`Edited ${formatDateTime(comment.editedAt)}`}
        className="rounded underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
        onClick={() => setOpen(true)}
      >
        edited
        <span className="sr-only"> {formatDateTime(comment.editedAt)}, show earlier texts</span>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Earlier texts</DialogTitle>
            <DialogDescription>
              What this comment by {personName(comment.author)} said before each edit, newest first.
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
                  <CommentText comment={v} />
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
