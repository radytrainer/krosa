'use client';

import { FOLLOWUP_FILE_RESTORE_DAYS, type FollowupCard, type FollowupFile } from '@ssrs/shared';
import { useQuery } from '@tanstack/react-query';
import { UserRound } from 'lucide-react';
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
    <div className="w-32 shrink-0 space-y-2">
      <div className="flex size-32 items-center justify-center overflow-hidden rounded-xl bg-muted ring-1 ring-foreground/10">
        {photo?.status === 'CLEAN' && canView ? (
          <PhotoImage key={photo.id} photo={photo} alt={`Photo of ${card.student.fullName}`} />
        ) : (
          <div
            role="status"
            className="flex flex-col items-center gap-1 p-2 text-center text-xs text-muted-foreground"
          >
            <UserRound className="size-10" aria-hidden />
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
      <div className="flex flex-col items-start gap-1">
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
            label="Replace photo"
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
