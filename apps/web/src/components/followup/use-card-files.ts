import {
  FOLLOWUP_FILE_MAX_BYTES,
  type FollowupFile,
  type FollowupFileKind,
  type FollowupFileLink,
  type FollowupFiles,
} from '@ssrs/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { toast } from 'sonner';
import { followupError } from '@/components/followup/text';
import { ApiError, apiFetch, apiUpload, openDownload } from '@/lib/api';
import { apiKey, qs, useFreshApi } from '@/lib/query';

const POLL_MS = 5_000;

const cardPath = (cardId: string) => `/admin/followup/cards/${cardId}`;

const isWaiting = (f: FollowupFile | null) => f?.status === 'UPLOADING' || f?.status === 'SCANNING';

/** The card's photo and files; asked for again only while one of them is being stored or checked. */
export function useCardFiles(cardId: string) {
  return useFreshApi<FollowupFiles>(`${cardPath(cardId)}/files`, {
    refetchOnReconnect: false,
    refetchInterval: ({ state }) =>
      state.status === 'success' &&
      [state.data?.photo ?? null, ...(state.data?.files ?? [])].some(isWaiting)
        ? POLL_MS
        : false,
  });
}
export type CardFilesQuery = ReturnType<typeof useCardFiles>;

/** Loads the files again. Never the card itself: that is one more opening. */
function useRefresh(cardId: string) {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: apiKey(`${cardPath(cardId)}/files`) });
}

const PHOTO_TYPES = ['jpg', 'jpeg', 'png'];
const FILE_TYPES = [...PHOTO_TYPES, 'pdf', 'docx', 'xlsx'];
/** For the file dialog. A phone turns its own photo format into JPEG when only these are asked for. */
export const ACCEPT: Record<FollowupFileKind, string> = {
  PHOTO: 'image/jpeg,image/png',
  FILE: FILE_TYPES.map((t) => `.${t}`).join(','),
};
const PHOTO_ONLY = 'A photo must be a JPEG or PNG image.';

/** What is plainly wrong before anything is sent. The server decides from the content. */
function fileProblem(file: File, kind: FollowupFileKind): string | null {
  const refusal = (code: string) => followupError(new ApiError(0, code, ''));
  const extension = /\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase();
  if (kind === 'PHOTO') {
    // Some phones give a photo without an extension in its name.
    const ok = extension
      ? PHOTO_TYPES.includes(extension)
      : ACCEPT.PHOTO.split(',').includes(file.type);
    if (!ok) return PHOTO_ONLY;
  } else if (/^(doc|dot|xls|xlt)m$|^xlsb$/.test(extension ?? '')) {
    return refusal('FILE_HAS_MACROS');
  } else if (extension && !FILE_TYPES.includes(extension)) {
    return refusal('FILE_TYPE_NOT_ALLOWED');
  }
  if (file.size === 0) return refusal('FILE_INVALID');
  if (file.size > FOLLOWUP_FILE_MAX_BYTES) return refusal('FILE_TOO_LARGE');
  return null;
}

/** Why the server refused an upload, in words that fit what was sent. */
function uploadError(error: Error, kind: FollowupFileKind): string {
  if (error instanceof ApiError) {
    if (error.status === 429) return 'Too many uploads at the moment. Try again in a moment.';
    if (kind === 'PHOTO' && error.code === 'FILE_TYPE_NOT_ALLOWED') return PHOTO_ONLY;
  }
  return followupError(error);
}

/** One upload at a time, with its progress and its refusal in words. */
export function useFileUpload(cardId: string, kind: FollowupFileKind) {
  const refresh = useRefresh(cardId);
  const [percent, setPercent] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const send = useMutation<FollowupFile, Error, { file: File; replace: boolean }>({
    mutationFn: ({ file, replace }) => {
      const body = new FormData();
      body.append('file', file);
      const query = qs({ kind, replace: replace || undefined });
      return apiUpload<FollowupFile>(`${cardPath(cardId)}/files${query}`, body, setPercent);
    },
    onSuccess: () => {
      toast.success('Uploaded. It can be opened once it has been checked for viruses.');
    },
    // After a refusal too: the list may hold a failed upload, or a photo someone else added.
    onSettled: refresh,
  });
  const refused = send.error ? uploadError(send.error, kind) : null;
  return {
    start(file: File, replace = false) {
      const found = fileProblem(file, kind);
      setProblem(found);
      setPercent(0);
      if (found) send.reset();
      else send.mutate({ file, replace });
    },
    pending: send.isPending,
    percent,
    fileName: send.variables?.file.name ?? '',
    error: problem ?? refused,
  };
}
export type FileUpload = ReturnType<typeof useFileUpload>;

function useFileAction(cardId: string, run: () => Promise<unknown>, success?: string) {
  const refresh = useRefresh(cardId);
  return useMutation({
    mutationFn: run,
    onSuccess: () => {
      if (!success) return;
      toast.success(success);
      void refresh();
    },
    onError: (error) => {
      toast.error(followupError(error));
      void refresh();
    },
  });
}

export function useDeleteFile(cardId: string, file: FollowupFile) {
  return useFileAction(
    cardId,
    () => apiFetch(`/admin/followup/files/${file.id}`, { method: 'DELETE' }),
    file.kind === 'PHOTO' ? 'Photo deleted.' : 'File deleted.',
  );
}

/**
 * A deleted file takes its "…" button with it, and the focus on that: `target` gets it, unless the
 * user has gone on to something else. Call the result with the file's id once it is deleted.
 */
export function useFocusAfterDelete(
  files: (FollowupFile | null)[] | undefined,
  target: RefObject<HTMLElement | null>,
) {
  const deleted = useRef<string | null>(null);
  useEffect(() => {
    if (!deleted.current || !files || files.some((f) => f?.id === deleted.current)) return;
    deleted.current = null;
    if (document.activeElement === document.body) target.current?.focus();
  }, [files, target]);
  return (id: string) => {
    deleted.current = id;
  };
}

export function useDownloadFile(cardId: string, file: FollowupFile) {
  return useFileAction(cardId, async () => {
    const path = `/admin/followup/files/${file.id}/download`;
    const { url } = await apiFetch<FollowupFileLink>(path, { method: 'POST' });
    openDownload(url, file.name);
  });
}
