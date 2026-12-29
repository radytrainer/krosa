'use client';

import type { FollowupFile, FollowupFileKind } from '@ssrs/shared';
import { Ellipsis, Upload } from 'lucide-react';
import { useRef, type ReactNode, type RefObject } from 'react';
import { ACCEPT, useDeleteFile } from '@/components/followup/use-card-files';
import { Confirm } from '@/components/app/confirm';
import { Spinner } from '@/components/app/loading';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

/** The browser's file dialog, opened with `ref.current.click()`. */
export function FileInput({
  ref,
  kind,
  onPick,
}: {
  ref: RefObject<HTMLInputElement | null>;
  kind: FollowupFileKind;
  onPick(file: File): void;
}) {
  return (
    <input
      ref={ref}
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
  );
}

export function PickFileButton({
  ref,
  kind,
  label,
  pending,
  disabled,
  size,
  onPick,
}: {
  ref?: RefObject<HTMLButtonElement | null>;
  kind: FollowupFileKind;
  label: ReactNode;
  pending: boolean;
  disabled?: boolean;
  size?: 'xs';
  onPick(file: File): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <FileInput ref={input} kind={kind} onPick={onPick} />
      <Button
        ref={ref}
        variant="outline"
        size={size}
        disabled={pending || disabled}
        aria-busy={pending || undefined}
        onClick={() => input.current?.click()}
      >
        {pending ? <Spinner /> : <Upload aria-hidden />}
        {label}
      </Button>
    </>
  );
}

/** The "…" button with its menu. `ref`: the button, for the focus after a confirmation. */
export function ActionMenu({
  ref,
  label,
  busy,
  className,
  children,
}: {
  ref: RefObject<HTMLButtonElement | null>;
  label: string;
  busy: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        ref={ref}
        render={
          <Button
            variant="outline"
            size="icon"
            aria-label={label}
            title={label}
            aria-busy={busy || undefined}
            className={className}
          />
        }
      >
        {busy ? <Spinner /> : <Ellipsis aria-hidden />}
      </DropdownMenuTrigger>
      <DropdownMenuContent>{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

export function DeleteFileDialog({
  cardId,
  file,
  open,
  onOpenChange,
  finalFocus,
  onDeleted,
}: {
  cardId: string;
  file: FollowupFile;
  open: boolean;
  onOpenChange(open: boolean): void;
  finalFocus: RefObject<HTMLElement | null>;
  onDeleted(id: string): void;
}) {
  const remove = useDeleteFile(cardId, file);
  const deleted = useRef(false);
  const what = file.kind === 'PHOTO' ? 'photo' : 'file';
  return (
    <Confirm
      open={open}
      onOpenChange={onOpenChange}
      // Once deleted, `onDeleted` sees to the focus: the button is about to go.
      finalFocus={() => (deleted.current ? false : finalFocus.current)}
      title={`Delete this ${what}?`}
      description={
        <>
          <span className="block font-medium wrap-anywhere text-foreground">{file.name}</span>
          It is deleted for good and cannot be restored.
        </>
      }
      confirmLabel={`Delete ${what}`}
      destructive
      onConfirm={() =>
        remove.mutateAsync().then(
          () => {
            deleted.current = true;
            onDeleted(file.id);
          },
          () => undefined,
        )
      }
    />
  );
}
