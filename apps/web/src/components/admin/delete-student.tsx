'use client';

import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Trash2, TriangleAlert } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { DeletionCountsTable } from '@/components/admin/deletion-counts';
import { Field } from '@/components/app/form';
import { Spinner } from '@/components/app/loading';
import { errorMessage } from '@/components/app/states';
import { useVisitState } from '@/components/app/use-visit-state';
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
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError, apiFetch } from '@/lib/api';
import { apiKey, json, useFreshApi } from '@/lib/query';
import type {
  Student,
  StudentDeletionCheck,
  StudentDeletionCounts,
  StudentDeletionReason,
  StudentDeletionResult,
} from '@/lib/types';

const LEFT_INSTEAD =
  'To record that a student left, set the study status to Withdrawn or Dropped out instead.';

/** Why a student cannot be deleted, in words an admin can act on. */
const REFUSALS: Record<
  Exclude<StudentDeletionReason, 'TERM_SHEET_REMOVED' | 'TERM_NO_SHEET'> | 'GENERATION_ARCHIVED',
  string
> = {
  NAME_EDITED: `An admin corrected this student's name, so the account is a real student. ${LEFT_INSTEAD}`,
  SIGNED_IN: `This student has signed in, so the account is in use. ${LEFT_INSTEAD}`,
  PASSWORD_CHANGED: `This student has chosen their own password, so the account is in use. ${LEFT_INSTEAD}`,
  HAS_FOLLOWUP_CARD: `This student has a follow-up card. ${LEFT_INSTEAD}`,
  LISTED_IN_ROSTER: 'Remove this student from the ALL tab, sync, then delete.',
  SYNC_RUNNING: 'A sync of this generation is running. Try again when it has finished.',
  GENERATION_ARCHIVED:
    'The generation is archived and read-only. Activate it first to delete a student.',
};

const LABELS: [keyof StudentDeletionCounts, string][] = [
  ['sessions', 'Signed-in sessions (ended now)'],
  ['studentTerms', 'Term enrollments (class and program per term)'],
  ['studentIssues', 'Student issues'],
  ['enrollments', 'Subject enrollments, with their teacher comments'],
  ['scores', 'Marks'],
  ['scoreRevisions', 'Mark history entries'],
];

/** The student ID as the server compares it: trimmed, upper case. */
function normalized(value: string): string {
  return value.trim().toUpperCase();
}

/** The refusal text for a reason code; TERM_SHEET_REMOVED and TERM_NO_SHEET name the term. */
function refusalText(reason: string, termNumber: unknown): string | null {
  const term = typeof termNumber === 'number' ? `Term ${termNumber}` : 'a term';
  if (reason === 'TERM_SHEET_REMOVED') {
    return `This student has data in ${term}, whose sheet was removed. Connect the correct sheet and sync, or use the Withdrawn status.`;
  }
  if (reason === 'TERM_NO_SHEET') {
    return `This student has data in ${term}, which has no connected sheet. Connect the correct sheet and sync, or use the Withdrawn status.`;
  }
  return REFUSALS[reason as keyof typeof REFUSALS] ?? null;
}

function refusalOf(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  const reason = typeof error.data.reason === 'string' ? error.data.reason : error.code;
  return refusalText(reason, error.data.termNumber);
}

/**
 * "Danger zone" at the bottom of a student page: delete a student created by mistake (a wrong sheet
 * or a wrong ID). Only an account never used is deletable, and only once the ALL tab no longer
 * lists it. The page shows why the button is disabled; the dialog lists the counts and asks for the
 * student ID.
 */
export function DeleteStudentZone({ student }: { student: Student }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const check = useFreshApi<StudentDeletionCheck>(`/admin/students/${student.id}/deletion-check`);
  // Open only after a click on this visit; never restored when the admin comes back.
  const [open, setOpen] = useVisitState(false);
  const [typed, setTyped] = useVisitState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const c = check.data;
  const checkRefusal = refusalOf(check.error);
  const reason =
    c && !c.allowed
      ? ((c.reason ? refusalText(c.reason, c.termNumber) : null) ??
        'This student cannot be deleted.')
      : checkRefusal;
  const allowed = !!c?.allowed;
  const matches = normalized(typed) === normalized(student.studentCode);

  const change = (next: boolean) => {
    if (busy) return;
    setOpen(next);
    setTyped('');
    setError(null);
  };

  const submit = async () => {
    if (!allowed || !matches || busy) return;
    setBusy(true);
    setError(null);
    try {
      await apiFetch<StudentDeletionResult>(
        `/admin/students/${student.id}`,
        json({ confirmStudentId: typed.trim() }, 'DELETE'),
      );
      setOpen(false);
      router.push('/admin/students');
      // The page being left must not refetch a student who no longer exists.
      queryClient.removeQueries({ queryKey: apiKey(`/admin/students/${student.id}`) });
      await Promise.all(
        ['/admin/students', '/admin/dashboard', '/admin/generations', '/admin/monitoring'].map(
          (path) => queryClient.invalidateQueries({ queryKey: apiKey(path) }),
        ),
      );
      toast.success(`Student ${student.studentCode} was deleted.`);
    } catch (e) {
      setError(e);
      // The reason may have changed (a sync started, the student signed in): ask again.
      if (e instanceof ApiError && e.status === 409) void check.refetch();
    } finally {
      setBusy(false);
    }
  };

  const submitError =
    error instanceof ApiError && error.code === 'CONFIRMATION_MISMATCH'
      ? null
      : (refusalOf(error) ?? (error ? errorMessage(error) : null));
  const typedError =
    error instanceof ApiError && error.code === 'CONFIRMATION_MISMATCH'
      ? 'This is not the student ID shown above.'
      : null;

  return (
    <section
      aria-labelledby="danger-zone-student"
      className="rounded-xl border border-destructive/40 p-4"
    >
      <h2 id="danger-zone-student" className="text-base font-semibold">
        Danger zone
      </h2>
      <div className="mt-2 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-sm">
          <p className="font-medium">Delete this student</p>
          <p className="text-muted-foreground">
            Only for an account created by mistake: a wrong sheet or a wrong student ID.{' '}
            {LEFT_INSTEAD}
          </p>
          {check.error && !checkRefusal ? (
            <p className="mt-1 flex flex-wrap items-center gap-1.5 text-destructive" role="alert">
              <AlertCircle className="size-4 shrink-0" aria-hidden />
              Could not check whether this student can be deleted: {errorMessage(check.error)}
              <Button variant="outline" size="sm" onClick={() => check.refetch()}>
                Try again
              </Button>
            </p>
          ) : !c && !check.error ? (
            <span className="mt-1 block" aria-hidden>
              <Skeleton className="h-4 w-56" />
            </span>
          ) : reason ? (
            <p
              className="mt-1 flex items-start gap-1.5 text-muted-foreground"
              id="delete-student-reason"
            >
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
              {reason}
            </p>
          ) : null}
        </div>
        <Button
          variant="destructive"
          className="shrink-0"
          disabled={!allowed}
          aria-describedby={reason ? 'delete-student-reason' : undefined}
          aria-busy={(!c && !check.error) || undefined}
          onClick={() => change(true)}
        >
          <Trash2 aria-hidden />
          Delete student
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
              <DialogTitle>
                Delete student <span className="font-mono">{student.studentCode}</span> permanently?
              </DialogTitle>
              <DialogDescription>
                For an account created by a wrong sheet or a wrong ID. The student, the account and
                everything below are deleted. {LEFT_INSTEAD}
              </DialogDescription>
            </DialogHeader>
            {c ? (
              <DeletionCountsTable
                caption="The student, the account and these records are deleted. Kinds with nothing stored are not listed."
                rows={LABELS.map(([key, label]) => ({
                  label,
                  count: c.counts[key],
                }))}
              />
            ) : null}
            <p className="flex items-start gap-2 rounded-lg bg-destructive/10 p-3 text-sm font-medium text-destructive">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
              Permanent. Cannot be undone.
            </p>
            <Field
              label={
                <>
                  Type the student ID <span className="font-mono">{student.studentCode}</span> to
                  confirm
                </>
              }
              required
              error={typedError}
            >
              {(f) => (
                <Input
                  {...f}
                  name="confirmStudentId"
                  autoComplete="off"
                  spellCheck={false}
                  autoCorrect="off"
                  className="font-mono"
                  value={typed}
                  disabled={busy}
                  onChange={(e) => setTyped(e.target.value)}
                />
              )}
            </Field>
            {submitError ? (
              <p className="text-sm text-destructive" role="alert">
                {submitError}
              </p>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => change(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="destructive"
                disabled={!allowed || !matches || busy}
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
