'use client';

import { Check, Copy, Eye, EyeOff } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { formatDateTime } from '@/lib/format';

export interface ShownCredential {
  /** What the person signs in with. */
  identifier: string;
  temporaryPassword: string;
  expiresAt: string;
}

/**
 * Shows a just-issued temporary password once. It is not kept anywhere after closing, so only
 * Done closes it: an outside click or Esc would lose the password.
 */
export function CredentialDialog({
  credential,
  person,
  identifierLabel,
  onClose,
}: {
  credential: ShownCredential | null;
  /** Who receives it, e.g. "the student". */
  person: string;
  identifierLabel: string;
  onClose(): void;
}) {
  const [copied, setCopied] = useState(false);
  // Hidden by default, like every password field; Copy works either way.
  const [shown, setShown] = useState(false);
  const password = credential?.temporaryPassword ?? '';
  return (
    <Dialog open={credential !== null}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Temporary password</DialogTitle>
          <DialogDescription>
            Give this to {person} privately. It is shown only now, expires{' '}
            {formatDateTime(credential?.expiresAt)}, and must be changed at first sign-in.
          </DialogDescription>
        </DialogHeader>
        <dl className="space-y-3 rounded-lg bg-muted p-4">
          <div>
            <dt className="text-xs text-muted-foreground">{identifierLabel}</dt>
            <dd className="font-mono break-all">{credential?.identifier}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Temporary password</dt>
            <dd className="flex flex-wrap items-center gap-2">
              <code
                id="temporary-password"
                data-slot="temporary-password"
                className="text-lg font-semibold break-all"
                aria-hidden={!shown}
              >
                {shown ? password : '•'.repeat(password.length)}
              </code>
              {shown ? null : <span className="sr-only">Hidden</span>}
              <Button
                variant="outline"
                size="sm"
                aria-controls="temporary-password"
                aria-pressed={shown}
                aria-label={shown ? 'Hide password' : 'Show password'}
                onClick={() => setShown((v) => !v)}
              >
                {shown ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
                {shown ? 'Hide' : 'Show'}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  await navigator.clipboard.writeText(password);
                  setCopied(true);
                }}
              >
                {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </dd>
          </div>
        </dl>
        <DialogFooter>
          <Button
            onClick={() => {
              setCopied(false);
              setShown(false);
              onClose();
            }}
          >
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
