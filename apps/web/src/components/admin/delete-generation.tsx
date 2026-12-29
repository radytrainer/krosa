'use client';

import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Trash2, TriangleAlert } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { DeletionCountsTable, tooManyAttemptsMessage } from '@/components/admin/deletion-counts';
import { Field } from '@/components/app/form';
import { Spinner } from '@/components/app/loading';
import { PasswordInput } from '@/components/app/password-input';
import { LoadingRows, errorMessage } from '@/components/app/states';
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
import { ApiError, apiFetch } from '@/lib/api';
import { apiKey, json, useFreshApi } from '@/lib/query';
import type {
  GenerationDeletionCounts,
  GenerationDeletionPreview,
  GenerationDeletionResult,
  GenerationDetail,
} from '@/lib/types';

/** Row labels, in the order an admin thinks about them: people first, then marks, then setup. */
const LABELS: [keyof GenerationDeletionCounts, string][] = [
  ['students', 'Students'],
  ['users', 'Student accounts'],
  ['sessions', 'Signed-in sessions (ended now)'],
  ['studentTerms', 'Term enrollments (class and program per term)'],
  ['studentIssues', 'Student issues'],
  ['enrollments', 'Subject enrollments, with their teacher comments'],
  ['scores', 'Marks'],
  ['scoreRevisions', 'Mark history entries'],
  ['terms', 'Terms'],
  ['offerings', 'Subjects'],
  ['criteria', 'Assessment criteria'],
  ['schemes', 'Grading schemes'],
  ['schemeItems', 'Grading scheme items'],
  ['gradeScales', 'Grade scales'],
  ['gradeBands', 'Grade bands'],
  ['termClasses', 'Term classes'],
  ['termPrograms', 'Term programs'],
  ['sources', 'Connected sheets'],
  ['tabMappings', 'Tab mappings'],
  ['columnMappings', 'Column mappings'],
  ['previews', 'Sheet previews'],
  ['syncJobs', 'Sync jobs'],
  ['syncErrors', 'Sync problems'],
  ['chatLinks', 'Telegram group links'],
  ['chatLinkCodes', 'Telegram link codes'],
  ['notifications', 'Telegram notices'],
  ['transcriptExports', 'Transcript exports'],
  ['followupCards', 'Follow-up cards'],
  ['followupComments', 'Follow-up comments'],
  ['followupFiles', 'Follow-up files'],
];

type FieldErrorKey = 'confirmCode' | 'password' | 'form';

function deleteErrors(error: unknown): Partial<Record<FieldErrorKey, string>> {
  if (!(error instanceof ApiError)) return error ? { form: errorMessage(error) } : {};
  if (error.status === 429) return { form: tooManyAttemptsMessage(error) };
  switch (error.code) {
    case 'INVALID_PASSWORD':
      return { password: 'The password is not correct.' };
    case 'CONFIRMATION_MISMATCH':
      return { confirmCode: 'Type the code exactly as shown, with the same capital letters.' };
    case 'GENERATION_NOT_ARCHIVED':
      return { form: 'Archive the generation first. Only an archived generation can be deleted.' };
    case 'GENERATION_BUSY':
      return {
        form: 'A sync or a transcript export of this generation is running. Wait for it to finish, then try again.',
      };
    case 'CROSS_GENERATION_DATA':
      return {
        form: 'Some of its students have data in another generation, so it cannot be deleted. Nothing was deleted.',
      };
    default:
      return { form: error.message };
  }
}

/**
 * "Danger zone" at the bottom of a generation page: permanently delete an archived generation and
 * everything in it. The dialog lists the counts, asks for the code and the admin's own password.
 * The password lives only in this dialog's state: cleared on close, on leaving the page and after
 * a failed attempt; never logged, never in a URL.
 */
export function DeleteGenerationZone({ generation }: { generation: GenerationDetail }) {
  const archived = generation.status === 'ARCHIVED';
  const router = useRouter();
  const queryClient = useQueryClient();
  // Open only after a click on this visit; never restored when the admin comes back.
  const [open, setOpen] = useVisitState(false);
  const [confirmCode, setConfirmCode] = useVisitState('');
  const [password, setPassword] = useVisitState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const preview = useFreshApi<GenerationDeletionPreview>(
    open ? `/admin/generations/${generation.id}/deletion-preview` : null,
  );

  const change = (next: boolean) => {
    if (busy) return;
    setOpen(next);
    setPassword('');
    setConfirmCode('');
    setError(null);
  };

  const p = preview.data;
  const errors = deleteErrors(error);
  const codeMatches = p ? confirmCode === p.code : false;
  const canDelete = !!p && p.archived && !p.busy && codeMatches && password.length > 0 && !busy;

  const submit = async () => {
    if (!canDelete || !p) return;
    setBusy(true);
    setError(null);
    try {
      await apiFetch<GenerationDeletionResult>(
        `/admin/generations/${generation.id}`,
        json({ confirmCode, password }, 'DELETE'),
      );
      setPassword('');
      setOpen(false);
      router.push('/admin/generations');
      // The page being left must not refetch a generation that no longer exists.
      queryClient.removeQueries({ queryKey: apiKey(`/admin/generations/${generation.id}`) });
      await Promise.all(
        [
          '/admin/generations',
          '/admin/dashboard',
          '/admin/students',
          '/admin/sync',
          '/admin/monitoring',
        ].map((path) => queryClient.invalidateQueries({ queryKey: apiKey(path) })),
      );
      toast.success(`Generation ${p.code} was deleted.`);
    } catch (e) {
      setError(e);
      // A wrong password, or too many attempts: the field starts empty again.
      setPassword('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby="danger-zone-generation"
      className="rounded-xl border border-destructive/40 p-4"
    >
      <h2 id="danger-zone-generation" className="text-base font-semibold">
        Danger zone
      </h2>
      <div className="mt-2 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-sm">
          <p className="font-medium">Delete this generation</p>
          <p className="text-muted-foreground">
            Removes its terms, students, accounts, marks, sheets and history for good. The audit log
            keeps a record of the deletion.
          </p>
          {!archived ? (
            <p
              className="mt-1 flex items-center gap-1.5 text-muted-foreground"
              id="delete-gen-reason"
            >
              <AlertCircle className="size-4 shrink-0" aria-hidden />
              Archive the generation first. Only an archived generation can be deleted.
            </p>
          ) : null}
        </div>
        <Button
          variant="destructive"
          className="shrink-0"
          disabled={!archived}
          aria-describedby={!archived ? 'delete-gen-reason' : undefined}
          onClick={() => change(true)}
        >
          <Trash2 aria-hidden />
          Delete generation
        </Button>
      </div>

      <Dialog open={open} onOpenChange={change}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <DialogHeader>
              <DialogTitle>Delete {generation.code} permanently?</DialogTitle>
              <DialogDescription>
                Everything below is deleted. This is permanent and cannot be undone. Restoring it
                needs a database backup.
              </DialogDescription>
            </DialogHeader>

            {preview.error ? (
              <Alert variant="destructive">
                <AlertCircle aria-hidden />
                <AlertTitle>Could not count what would be deleted</AlertTitle>
                <AlertDescription>
                  <p>{errorMessage(preview.error)}</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-2"
                    onClick={() => preview.refetch()}
                  >
                    Try again
                  </Button>
                </AlertDescription>
              </Alert>
            ) : !p ? (
              <LoadingRows rows={4} label="Counting what would be deleted" />
            ) : (
              <>
                {!p.archived ? (
                  <Alert variant="destructive">
                    <AlertCircle aria-hidden />
                    <AlertTitle>Not archived</AlertTitle>
                    <AlertDescription>
                      Archive the generation first. Only an archived generation can be deleted.
                    </AlertDescription>
                  </Alert>
                ) : null}
                {p.busy ? (
                  <Alert variant="destructive">
                    <TriangleAlert aria-hidden />
                    <AlertTitle>Work in progress</AlertTitle>
                    <AlertDescription>
                      A sync or a transcript export of this generation is running. Wait for it to
                      finish, then open this dialog again.
                    </AlertDescription>
                  </Alert>
                ) : null}
                <DeletionCountsTable
                  caption={`Generation ${p.code} and these records are deleted. Kinds with nothing stored are not listed.`}
                  rows={LABELS.map(([key, label]) => ({ label, count: p.counts[key] }))}
                />
                <p className="flex items-start gap-2 rounded-lg bg-destructive/10 p-3 text-sm font-medium text-destructive">
                  <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
                  Permanent. Cannot be undone.
                </p>
              </>
            )}

            <Field
              label={
                <>
                  Type <span className="font-mono">{generation.code}</span> to confirm
                </>
              }
              required
              error={errors.confirmCode}
            >
              {(f) => (
                <Input
                  {...f}
                  name="confirmCode"
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  value={confirmCode}
                  disabled={busy}
                  onChange={(e) => setConfirmCode(e.target.value)}
                />
              )}
            </Field>
            <Field
              label="Your password"
              required
              hint="Your own admin password, to confirm it is you."
              error={errors.password}
            >
              {(f) => (
                <PasswordInput
                  {...f}
                  name="password"
                  autoComplete="current-password"
                  value={password}
                  disabled={busy}
                  onChange={(e) => setPassword(e.target.value)}
                />
              )}
            </Field>

            {errors.form ? (
              <p className="text-sm text-destructive" role="alert">
                {errors.form}
              </p>
            ) : null}

            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => change(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="destructive"
                disabled={!canDelete}
                aria-busy={busy || undefined}
              >
                {busy ? <Spinner /> : <Trash2 aria-hidden />}
                Delete permanently
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
