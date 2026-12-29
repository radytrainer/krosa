'use client';

import type { FollowupCard, FollowupFile } from '@ssrs/shared';
import { useQuery } from '@tanstack/react-query';
import { Trash2, Upload, UserRound } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActionMenu,
  DeleteFileDialog,
  FileInput,
  PickFileButton,
} from '@/components/followup/file-buttons';
import { useFocusAfterDelete, type FileUpload } from '@/components/followup/use-card-files';
import { BlobImage } from '@/components/app/blob-image';
import { useCan } from '@/components/app/can';
import { Confirm } from '@/components/app/confirm';
import { useVisitState } from '@/components/app/use-visit-state';
import { Button } from '@/components/ui/button';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { apiDownload } from '@/lib/api';

/** The photo beside the student's name, or a placeholder that says why there is none. */
export function CardPhoto({
  card,
  photo,
  upload,
}: {
  card: FollowupCard;
  photo: FollowupFile | null;
  upload: FileUpload;
}) {
  const canView = useCan('followup.files.download');
  const canUpload = useCan('followup.files.upload') && !card.readOnly;
  const canDelete = useCan('followup.files.delete') && !card.readOnly;
  const add = useRef<HTMLButtonElement>(null);
  const shown = useMemo(() => [photo], [photo]);
  const onDeleted = useFocusAfterDelete(shown, add);
  return (
    <div className="w-40 shrink-0 space-y-2 sm:w-56 lg:w-40 xl:w-56">
      <div className="relative">
        <div className="flex size-40 items-center justify-center overflow-hidden rounded-xl bg-muted ring-1 ring-foreground/10 sm:size-56 lg:size-40 xl:size-56">
          {photo?.status === 'CLEAN' && canView ? (
            <PhotoImage key={photo.id} photo={photo} alt={`Photo of ${card.student.fullName}`} />
          ) : (
            <div
              role="status"
              className="flex flex-col items-center gap-1 p-2 text-center text-xs text-muted-foreground"
            >
              <UserRound className="size-14" aria-hidden />
              {!photo
                ? 'No photo'
                : photo.status === 'UPLOADING'
                  ? 'Photo uploading'
                  : photo.status === 'SCANNING'
                    ? 'Checking the photo for viruses'
                    : 'Photo not shown to your role'}
            </div>
          )}
        </div>
        {canDelete && photo && photo.status !== 'UPLOADING' ? (
          <PhotoMenu
            cardId={card.id}
            photo={photo}
            upload={canUpload ? upload : null}
            onDeleted={onDeleted}
          />
        ) : null}
      </div>
      {canUpload && !photo ? (
        <PickFileButton
          ref={add}
          kind="PHOTO"
          label="Add photo"
          size="xs"
          pending={upload.pending}
          onPick={(file) => upload.start(file)}
        />
      ) : null}
    </div>
  );
}

/** On the photo's corner. `upload` null: may not replace it. */
function PhotoMenu({
  cardId,
  photo,
  upload,
  onDeleted,
}: {
  cardId: string;
  photo: FollowupFile;
  upload: FileUpload | null;
  onDeleted(id: string): void;
}) {
  const [asking, setAsking] = useVisitState<'replace' | 'delete' | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const busy = upload?.pending ?? false;
  const onOpenChange = (open: boolean) => {
    if (!open) setAsking(null);
  };
  return (
    <>
      <ActionMenu
        ref={button}
        label="Photo actions"
        busy={busy}
        className="absolute top-2 right-2 rounded-full bg-card shadow-md"
      >
        {upload ? (
          <DropdownMenuItem disabled={busy} onClick={() => setAsking('replace')}>
            <Upload aria-hidden />
            Replace photo
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem variant="destructive" disabled={busy} onClick={() => setAsking('delete')}>
          <Trash2 aria-hidden />
          Delete photo
        </DropdownMenuItem>
      </ActionMenu>
      {/* Not in the menu or the dialog: both are gone while the file is chosen. */}
      <FileInput ref={input} kind="PHOTO" onPick={(file) => upload?.start(file, true)} />
      <Confirm
        open={asking === 'replace'}
        onOpenChange={onOpenChange}
        finalFocus={button}
        title="Replace the photo?"
        description="Choose a JPEG or PNG image, up to 10 MB. The current photo is then deleted for good and cannot be restored. If the virus check refuses the new photo, the card has no photo."
        confirmLabel="Choose a new photo"
        onConfirm={() => input.current?.click()}
      />
      <DeleteFileDialog
        cardId={cardId}
        file={photo}
        open={asking === 'delete'}
        onOpenChange={onOpenChange}
        finalFocus={button}
        onDeleted={onDeleted}
      />
    </>
  );
}

/**
 * The photo on a board card, loaded once the card comes into view: a board can have a hundred, and
 * everyone on one network shares a request limit. The page works without it, so a failure shows the
 * placeholder.
 */
export function BoardPhoto({ photoId, name }: { photoId: string | null; name: string }) {
  const canView = useCan('followup.files.download');
  const box = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (!box.current) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      setSeen(true);
      observer.disconnect();
    });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  const image = useQuery({
    queryKey: ['followup-thumbnail', photoId],
    queryFn: async () =>
      (
        await apiDownload(`/admin/followup/files/${photoId}/thumbnail`, {
          headers: { Accept: 'image/jpeg' },
        })
      ).blob,
    enabled: seen && photoId !== null && canView,
    // Kept shortly, so a change of filter does not load every photo again.
    gcTime: 60_000,
    staleTime: Infinity,
  });
  return (
    <div
      ref={box}
      className="flex size-20 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground ring-1 ring-foreground/10"
    >
      {image.data ? (
        <BlobImage blob={image.data} alt={`Photo of ${name}`} className="size-full object-cover" />
      ) : image.isLoading ? (
        <Skeleton className="size-full" />
      ) : (
        <UserRound className="size-8" aria-hidden />
      )}
    </div>
  );
}

function PhotoImage({ photo, alt }: { photo: FollowupFile; alt: string }) {
  const image = useQuery({
    queryKey: ['followup-photo', photo.id],
    queryFn: async () =>
      (
        await apiDownload(`/admin/followup/files/${photo.id}/photo`, {
          headers: { Accept: 'image/jpeg' },
        })
      ).blob,
    gcTime: 0,
    staleTime: Infinity,
  });
  if (image.error) {
    return (
      <div role="alert" className="space-y-1 p-2 text-center text-xs">
        <p>The photo could not be loaded.</p>
        <Button variant="outline" size="xs" onClick={() => image.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  if (!image.data) return <Skeleton className="size-full" aria-label="Loading the photo" />;
  return <BlobImage blob={image.data} alt={alt} className="size-full object-cover" />;
}
