import type { FollowupDoc } from '@ssrs/shared';
import { skipToken, useQuery, type QueryClient } from '@tanstack/react-query';

/** A comment being written: null once it is sent or cancelled and its box is closed. */
export interface CommentDraft {
  /** What the editor holds, once something was typed. */
  doc: FollowupDoc | null;
  /** Opened by a click just now: the cursor goes into it, once. */
  focus: boolean;
}

/**
 * Unsent comments, by the API path they go to. In the query cache, in memory only: they outlive the
 * page (Next.js hides or drops one that was left), can be cleared while no page is there, and are
 * gone with everything else at logout.
 */
const draftKey = (path: string | undefined) => ['comment-draft', path];

export const getDraft = (client: QueryClient, path: string) =>
  client.getQueryData<CommentDraft | null>(draftKey(path)) ?? null;

export const setDraft = (client: QueryClient, path: string, draft: CommentDraft | null) =>
  client.setQueryData<CommentDraft | null>(draftKey(path), draft);

/** Whether a box is open and has something typed in it (without a path: no draft is kept); does not render again at every key. */
export function useDraftState(path: string | undefined): { open: boolean; typed: boolean } {
  const { data } = useQuery({
    queryKey: draftKey(path),
    queryFn: skipToken as typeof skipToken | (() => CommentDraft | null),
    select: (draft) => ({ open: draft !== null, typed: !!draft?.doc }),
    gcTime: Infinity,
    staleTime: Infinity,
  });
  return data ?? { open: false, typed: false };
}
