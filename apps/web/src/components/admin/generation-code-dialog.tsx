'use client';

import { AlertCircle, CheckCircle2, CircleHelp, Hash, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Field, fieldErrors } from '@/components/app/form';
import { Spinner } from '@/components/app/loading';
import { errorMessage } from '@/components/app/states';
import { useVisitState } from '@/components/app/use-visit-state';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { apiFetch, errorCode } from '@/lib/api';
import { plural } from '@/lib/format';
import { json, qs, useApi, useApiMutation } from '@/lib/query';
import type { CodeChangeCheck, GenerationDetail } from '@/lib/types';

/** The create rule (GENERATION_CODE_PATTERN in the API). */
const CODE_PATTERN = /^[A-Za-z0-9_-]{2,32}$/;
const CHECK_DELAY_MS = 400;
/** Save errors shown under the code field; the others show under the form. */
const FIELD_CODES = new Set(['GENERATION_CODE_EXISTS', 'CODE_UNCHANGED']);

const SAVE_ERRORS: Record<string, string> = {
  GENERATION_CODE_EXISTS: 'This code is already used by another generation.',
  CODE_UNCHANGED: 'This is already the code.',
  GENERATION_ARCHIVED:
    'This generation is archived. Only an active generation can change its code.',
  GENERATION_GRADUATED:
    'This generation has graduated. Only an active generation can change its code.',
};

/**
 * Change a generation's code (Active only). While the admin types, the server checks the code and
 * reads the `_meta` tab of each connected sheet, so the dialog can say how many sheets would stop
 * syncing until their `_meta` generation_code is updated. Sheets that cannot be read never block.
 */
export function GenerationCodeDialog({ generation }: { generation: GenerationDetail }) {
  const active = generation.status === 'ACTIVE';
  // Open only after a click on this visit; never restored when the admin comes back.
  const [open, setOpen] = useVisitState(false);
  const [code, setCode] = useState(generation.code);
  const [checked, setChecked] = useState<string | null>(null);

  const typed = code.trim();
  const valid = CODE_PATTERN.test(typed);
  const changed = typed !== generation.code;

  // Debounced: ask the server only once the admin pauses typing.
  useEffect(() => {
    if (!open || !valid || !changed) return;
    const t = setTimeout(() => setChecked(typed), CHECK_DELAY_MS);
    return () => clearTimeout(t);
  }, [open, typed, valid, changed]);
  // A code checked earlier counts only while it is still what the field says.
  const toCheck = open && valid && changed && checked === typed ? checked : null;

  const check = useApi<CodeChangeCheck>(
    toCheck ? `/admin/generations/${generation.id}/code-change${qs({ code: toCheck })}` : null,
    { staleTime: 0, gcTime: 0, retry: false },
  );
  const save = useApiMutation(
    (next: string) =>
      apiFetch<GenerationDetail>(
        `/admin/generations/${generation.id}/code`,
        json({ code: next }, 'PATCH'),
      ),
    {
      success: (g) => `Code changed to ${g.code}.`,
      invalidate: ['/admin/generations', '/admin/sync', '/admin/monitoring', '/admin/students'],
      onSuccess: () => setOpen(false),
    },
  );

  const change = (next: boolean) => {
    if (save.isPending) return;
    setOpen(next);
    setCode(generation.code);
    setChecked(null);
    save.reset();
  };

  const result = check.data && check.data.code === typed ? check.data : null;
  const checking = valid && changed && (!result || check.isFetching) && !check.error;
  const saveCode = errorCode(save.error) ?? '';
  const serverFieldError =
    fieldErrors(save.error).code ?? (FIELD_CODES.has(saveCode) ? SAVE_ERRORS[saveCode] : null);
  const formError =
    save.error && !serverFieldError ? (SAVE_ERRORS[saveCode] ?? save.error.message) : null;
  const codeError = !typed
    ? null
    : !valid
      ? 'Use 2 to 32 letters, digits, "_" or "-", with no spaces.'
      : result && !result.valid
        ? 'This code is not allowed.'
        : result?.taken
          ? 'This code is already used by another generation.'
          : serverFieldError;
  const canSave =
    active && valid && changed && !!result && result.valid && !result.taken && !save.isPending;
  const s = result?.sheets;
  /** Sheets whose `_meta` names a third code (neither the old nor the new one). */
  const other = s?.other ?? 0;

  return (
    <>
      <Button
        variant="outline"
        disabled={!active}
        title={active ? undefined : 'Only an active generation can change its code.'}
        onClick={() => change(true)}
      >
        <Hash aria-hidden />
        Change code
      </Button>
      <Dialog open={open} onOpenChange={change}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (canSave) save.mutate(typed);
            }}
          >
            <DialogHeader>
              <DialogTitle>Change the code of {generation.code}</DialogTitle>
              <DialogDescription>
                Each connected sheet&apos;s <code>_meta</code> tab names its generation by this
                code. A sheet whose <code>_meta</code> still says the old code cannot sync until it
                is updated.
              </DialogDescription>
            </DialogHeader>
            <Field label="New code" required error={codeError}>
              {(p) => (
                <Input
                  {...p}
                  name="code"
                  value={code}
                  maxLength={32}
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  className="font-mono"
                  disabled={save.isPending}
                  onChange={(e) => setCode(e.target.value)}
                />
              )}
            </Field>

            <div role="status" aria-live="polite" className="space-y-2 text-sm">
              {!changed ? (
                <p className="text-muted-foreground">Type the new code to see its effect.</p>
              ) : !valid ? null : check.error ? (
                <Alert variant="destructive">
                  <AlertCircle aria-hidden />
                  <AlertTitle>Could not check the code</AlertTitle>
                  <AlertDescription>
                    <p>{errorMessage(check.error)}</p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="mt-2"
                      onClick={() => check.refetch()}
                    >
                      Try again
                    </Button>
                  </AlertDescription>
                </Alert>
              ) : checking ? (
                <p className="flex items-center gap-2 text-muted-foreground">
                  <Spinner />
                  Checking the code and the connected sheets…
                </p>
              ) : s && result.valid && !result.taken ? (
                s.total === 0 ? (
                  <p className="flex items-center gap-2">
                    <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden />
                    No connected sheets to check.
                  </p>
                ) : (
                  <>
                    {s.willMismatch > 0 ? (
                      <Alert>
                        <TriangleAlert aria-hidden />
                        <AlertTitle>{plural(s.willMismatch, 'sheet')} will stop syncing</AlertTitle>
                        <AlertDescription>
                          {s.willMismatch === 1
                            ? '1 connected sheet has'
                            : `${s.willMismatch} connected sheets have`}{' '}
                          <code>_meta</code> generation_code ={' '}
                          <span className="font-mono">{generation.code}</span>;{' '}
                          {s.willMismatch === 1 ? 'it' : 'they'} will be blocked from syncing until{' '}
                          {s.willMismatch === 1 ? 'its' : 'their'} <code>_meta</code> is updated to{' '}
                          <span className="font-mono">{typed}</span>.
                        </AlertDescription>
                      </Alert>
                    ) : null}
                    <ul className="space-y-1">
                      <li className="flex items-center gap-2">
                        <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden />
                        <span>
                          {s.alreadyNew === 1
                            ? '1 sheet already says'
                            : `${s.alreadyNew} sheets already say`}{' '}
                          <span className="font-mono">{typed}</span>.
                        </span>
                      </li>
                      {other > 0 ? (
                        <li className="flex items-center gap-2">
                          <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden />
                          {other === 1
                            ? '1 sheet names another generation code.'
                            : `${other} sheets name another generation code.`}
                        </li>
                      ) : null}
                      {s.unreadable > 0 ? (
                        <li className="flex items-start gap-2">
                          <CircleHelp
                            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                            aria-hidden
                          />
                          <span>
                            {plural(s.unreadable, 'sheet')} could not be read (no access or no{' '}
                            <code>_meta</code>). Check {s.unreadable === 1 ? 'it' : 'them'} by hand;
                            this does not block the change.
                          </span>
                        </li>
                      ) : null}
                      <li className="text-muted-foreground">
                        {plural(s.total, 'connected sheet')} checked.
                      </li>
                    </ul>
                  </>
                )
              ) : null}
            </div>

            {formError ? (
              <p className="text-sm text-destructive" role="alert">
                {formError}
              </p>
            ) : null}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={save.isPending}
                onClick={() => change(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={!canSave} aria-busy={save.isPending || undefined}>
                {save.isPending ? <Spinner /> : null}
                Change code
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
