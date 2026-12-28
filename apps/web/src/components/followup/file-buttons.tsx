'use client';

import { FOLLOWUP_FILE_RESTORE_DAYS, type FollowupFile, type FollowupFileKind } from '@ssrs/shared';
import { Trash2, Upload } from 'lucide-react';
import { useRef, type ReactNode } from 'react';
import { ACCEPT, useDeleteFile } from '@/components/followup/use-card-files';
import { Confirm } from '@/components/app/confirm';
import { Spinner } from '@/components/app/loading';
import { Button } from '@/components/ui/button';

/** Opens the file dialog, after a confirmation when there is something to confirm. */
export function PickFileButton({
  kind,
  label,
  pending,
  disabled,
  size,
  confirm,
  onPick,
}: {
  kind: FollowupFileKind;
  label: string;
  pending: boolean;
  disabled?: boolean;
  size?: 'xs';
  confirm?: { title: string; description: ReactNode; confirmLabel: string };
  onPick(file: File): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const choose = () => input.current?.click();
  const button = (
    <Button
      variant="outline"
      size={size}
      disabled={pending || disabled}
      aria-busy={pending || undefined}
      onClick={confirm ? undefined : choose}
    >
      {pending ? <Spinner /> : <Upload aria-hidden />}
      {label}
    </Button>
  );
  return (
    <>
      <input
        ref={input}
        type="file"
        accept={ACCEPT[kind]}
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = ''; // the same file can be chosen again
          if (file) onPick(file);
        }}
      />
      {confirm ? <Confirm trigger={button} {...confirm} onConfirm={choose} /> : button}
    </>
  );
}

export function DeleteFileButton({
  cardId,
  file,
  size,
}: {
  cardId: string;
  file: FollowupFile;
  size: 'xs' | 'sm';
}) {
  const remove = useDeleteFile(cardId, file);
  const what = file.kind === 'PHOTO' ? 'photo' : 'file';
  const restorable = file.status !== 'BLOCKED' && file.status !== 'FAILED';
  /** Beside the name; a refused photo is a row in the list of files. */
  const currentPhoto = file.kind === 'PHOTO' && restorable;
  return (
    <Confirm
      trigger={
        <Button variant="outline" size={size} disabled={file.status === 'UPLOADING'}>
          <Trash2 aria-hidden />
          {currentPhoto ? (
            'Delete photo'
          ) : (
            <span>
              Delete<span className="sr-only"> {file.name}</span>
            </span>
          )}
        </Button>
      }
      title={`Delete this ${what}?`}
      description={
        <span className="break-words">
          “{file.name}”{' '}
          {restorable
            ? `is removed from the card. It can be restored for ${FOLLOWUP_FILE_RESTORE_DAYS} days under “Deleted files”, and is then deleted for good.`
            : 'was never available. It is removed from the list and cannot be restored.'}
        </span>
      }
      confirmLabel={`Delete ${what}`}
      destructive
      onConfirm={() => remove.mutateAsync().catch(() => undefined)}
    />
  );
}
