'use client';

import { FOLLOWUP_FILE_RESTORE_DAYS, type FollowupCard, type FollowupFile } from '@ssrs/shared';
import { useQuery } from '@tanstack/react-query';
import { UserRound } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { DeleteFileButton, PickFileButton } from '@/components/followup/file-buttons';
import type { FileUpload } from '@/components/followup/use-card-files';
import { BlobImage } from '@/components/app/blob-image';
import { useCan } from '@/components/app/can';
import { Button } from '@/components/ui/button';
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
  return (
    <div className="w-40 shrink-0 space-y-2 sm:w-56 lg:w-40 xl:w-56">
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
      <div className="flex flex-wrap gap-1">
        {canUpload && !photo ? (
          <PickFileButton
            kind="PHOTO"
            label="Add photo"
            size="xs"
            pending={upload.pending}
            onPick={(file) => upload.start(file)}
          />
        ) : null}
        {canUpload && canDelete && photo ? (
          <PickFileButton
            kind="PHOTO"
            label={
              <span>
                Replace<span className="sr-only"> photo</span>
              </span>
            }
            size="xs"
            pending={upload.pending}
            disabled={photo.status === 'UPLOADING'}
            confirm={{
              title: 'Replace the photo?',
              description: `Choose a JPEG or PNG image, up to 10 MB. When you send it, the current photo moves to “Deleted files”. If the new one is refused, the current photo can be restored for ${FOLLOWUP_FILE_RESTORE_DAYS} days.`,
              confirmLabel: 'Choose a new photo',
            }}
            onPick={(file) => upload.start(file, true)}
          />
        ) : null}
        {canDelete && photo ? <DeleteFileButton cardId={card.id} file={photo} size="xs" /> : null}
      </div>
    </div>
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
