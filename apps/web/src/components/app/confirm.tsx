'use client';

import { useState, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Spinner } from '@/components/app/loading';
import { Button } from '@/components/ui/button';

/**
 * Confirmation for consequential actions. The trigger is rendered through base-ui's `render`
 * prop, so pass a Button element. Without one (opened from a menu, which is gone by then), pass
 * `open` with `onOpenChange`, and in `finalFocus` where the focus goes afterwards. `onConfirm` may be async; the dialog closes when it settles.
 */
export function Confirm({
  trigger,
  open: controlled,
  finalFocus,
  title,
  description,
  confirmLabel,
  destructive,
  confirmDisabled,
  children,
  onOpenChange,
  onConfirm,
}: {
  trigger?: ReactElement;
  open?: boolean;
  finalFocus?: ComponentProps<typeof AlertDialogContent>['finalFocus'];
  title: string;
  description: ReactNode;
  confirmLabel: string;
  destructive?: boolean;
  /** Keeps the confirm button disabled, e.g. while what it lists is still loading. */
  confirmDisabled?: boolean;
  /** Extra content between the description and the buttons (a list, an option). */
  children?: ReactNode;
  /** Called when the dialog opens or closes, e.g. to reset an option to its default. */
  onOpenChange?(open: boolean): void;
  onConfirm(): unknown;
}) {
  const [ownOpen, setOpen] = useState(false);
  const open = controlled ?? ownOpen;
  const [busy, setBusy] = useState(false);
  const change = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };
  return (
    <AlertDialog open={open} onOpenChange={change}>
      {trigger ? <AlertDialogTrigger render={trigger} /> : null}
      <AlertDialogContent finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {children}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button
            variant={destructive ? 'destructive' : 'default'}
            disabled={busy || confirmDisabled}
            aria-busy={busy || undefined}
            onClick={async () => {
              setBusy(true);
              try {
                await onConfirm();
                change(false);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? <Spinner /> : null}
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
