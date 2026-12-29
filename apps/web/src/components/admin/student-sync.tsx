'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, RefreshCw, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { tooManyAttemptsMessage } from '@/components/admin/deletion-counts';
import { PagedTable, type PagedColumn } from '@/components/admin/paged-issues';
import { Can, useCan } from '@/components/app/can';
import { Spinner, TaskStatus } from '@/components/app/loading';
import { errorMessage } from '@/components/app/states';
import { SyncStatusPill, isActiveJob } from '@/components/app/status';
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
import { ApiError, apiFetch } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { humanize, plural, trimDecimal } from '@/lib/format';
import { apiKey, json } from '@/lib/query';
import { can } from '@/lib/permissions';
import type { Permission, STUDENT_SYNC_REFUSALS } from '@ssrs/shared';
import type {
  GenerationLifecycle,
  Student,
  StudentChange,
  StudentMarkValue,
  StudentSyncPreview,
  StudentTerm,
  SyncJob,
  Term,
} from '@/lib/types';

/** How often the dialog asks for the job's state while it runs. */
const POLL_MS = 1500;

const RUN_FULL_SYNC = 'Run a full term sync from the sheet page for those.';
const ASK = 'Ask a Manager or Coordinator.';

type Refusal =
  | (typeof STUDENT_SYNC_REFUSALS)[number]
  // From the confirm route or as a job's failure code.
  | 'NOTHING_TO_SYNC'
  | 'STUDENT_DELETED'
  | 'STUDENT_SYNC_RETRY'
  | 'TEMPLATE_INVALID'
  | 'QUEUE_UNAVAILABLE'
  | 'ENQUEUE_FAILED'
  // Sheet access, as the full preview reports it.
  | 'SHEET_NOT_SHARED'
  | 'SHEET_NOT_FOUND'
  | 'META_MISSING'
  | 'WORKBOOK_MISMATCH';

/**
 * Why a student sync was refused, in words an admin can act on. Nothing was changed. Typed on the
 * shared STUDENT_SYNC_REFUSALS list, so a new refusal code without words fails the typecheck.
 */
const REFUSALS: Record<Refusal, string> = {
  NO_ACTIVE_SHEET: 'This term has no active sheet. Connect and sync a sheet first.',
  SOURCE_NOT_ACTIVE:
    'The term’s sheet is turned off or no longer active. Turn it on or connect a sheet, then try again.',
  GENERATION_ARCHIVED:
    'The generation is archived and read-only. Activate it first to sync this student.',
  GENERATION_GRADUATED:
    'The generation has graduated and is read-only. Move its end date forward to sync again.',
  REPLACEMENT_PENDING:
    'A new sheet is waiting to replace this term’s sheet. Sync or discard it first, from the sheet page.',
  SYNC_IN_PROGRESS: 'A sync of this term is queued or running. Try again when it has finished.',
  STUDENT_NOT_FOUND: 'This student no longer exists. Reload the page.',
  STUDENT_NOT_IN_TERM_GENERATION: 'This term does not belong to the student’s generation.',
  STUDENT_NOT_IN_SHEET:
    'This student is not in the ALL tab of the term’s active sheet. Add them to the ALL tab first.',
  DUPLICATE_IN_ROSTER:
    'This student ID is listed more than once in the ALL tab. Keep one row, then try again.',
  NO_TERM_ENROLLMENT:
    'This student has no class and program in this term. Run a full term sync, or assign a program and class first.',
  STUDENT_NAME_MISMATCH:
    'The name in the ALL tab is not this student’s name. Check the student ID in the sheet, or correct the name, then run a full term sync.',
  STUDENT_IN_OTHER_GENERATION:
    'This student ID belongs to a student of another generation. Check the student ID in the sheet.',
  STUDENT_ID_CONFLICT:
    'This student ID conflicts with another account. Check the student ID in the sheet.',
  STUDENT_SHEET_CHANGED:
    'The sheet changed after the preview, so nothing was written. Run the preview again to see the current changes.',
  NOTHING_TO_SYNC: 'Nothing to change: the sheet matches what is stored. Nothing was written.',
  STUDENT_DELETED: 'The student was deleted before the sync ran. Nothing was written.',
  STUDENT_SYNC_RETRY: 'A student sync cannot be retried. Run the preview again.',
  TEMPLATE_INVALID:
    'The sheet does not follow the template (tabs or columns could not be read). Fix the sheet, then try again.',
  QUEUE_UNAVAILABLE:
    'The sync could not be queued: the background service is unavailable. Try again shortly.',
  ENQUEUE_FAILED: 'The sync could not be queued. Try again shortly.',
  SHEET_NOT_SHARED:
    'The spreadsheet is not shared with the service account (Viewer access). Share it and try again.',
  SHEET_NOT_FOUND: 'The spreadsheet does not exist or was deleted.',
  META_MISSING: 'The sheet has no _meta tab with its generation and term. Fix the sheet first.',
  WORKBOOK_MISMATCH: 'The sheet’s _meta tab names another generation or term. Fix the sheet first.',
};

/**
 * The refusals whose fix needs a permission: what someone without it (a Trainer) reads instead.
 * The fact only, followed by whom to ask.
 */
const FACTS: Partial<Record<Refusal, { needs: Permission; fact: string }>> = {
  NO_ACTIVE_SHEET: { needs: 'sheets.manage', fact: 'This term has no active sheet.' },
  SOURCE_NOT_ACTIVE: {
    needs: 'sheets.manage',
    fact: 'The term’s sheet is turned off or no longer active.',
  },
  GENERATION_ARCHIVED: {
    needs: 'generations.manage',
    fact: 'The generation is archived and read-only.',
  },
  GENERATION_GRADUATED: {
    needs: 'generations.manage',
    fact: 'The generation has graduated and is read-only.',
  },
  REPLACEMENT_PENDING: {
    needs: 'sheets.manage',
    fact: 'A new sheet is waiting to replace this term’s sheet.',
  },
  STUDENT_NOT_IN_SHEET: {
    needs: 'sheets.manage',
    fact: 'This student is not in the ALL tab of the term’s active sheet.',
  },
  DUPLICATE_IN_ROSTER: {
    needs: 'sheets.manage',
    fact: 'This student ID is listed more than once in the ALL tab.',
  },
  NO_TERM_ENROLLMENT: {
    needs: 'sheets.manage',
    fact: 'This student has no class and program in this term.',
  },
  STUDENT_NAME_MISMATCH: {
    needs: 'sheets.manage',
    fact: 'The name in the ALL tab is not this student’s name.',
  },
  STUDENT_IN_OTHER_GENERATION: {
    needs: 'sheets.manage',
    fact: 'This student ID belongs to a student of another generation.',
  },
  STUDENT_ID_CONFLICT: {
    needs: 'sheets.manage',
    fact: 'This student ID conflicts with another account.',
  },
  TEMPLATE_INVALID: {
    needs: 'sheets.manage',
    fact: 'The sheet does not follow the template (tabs or columns could not be read).',
  },
  SHEET_NOT_SHARED: {
    needs: 'sheets.manage',
    fact: 'The spreadsheet is not shared with the service account.',
  },
  SHEET_NOT_FOUND: {
    needs: 'sheets.manage',
    fact: 'The spreadsheet does not exist or was deleted.',
  },
  META_MISSING: {
    needs: 'sheets.manage',
    fact: 'The sheet has no _meta tab with its generation and term.',
  },
  WORKBOOK_MISMATCH: {
    needs: 'sheets.manage',
    fact: 'The sheet’s _meta tab names another generation or term.',
  },
};

type Viewer = Parameters<typeof can>[0];

/** The words for a refusal or failure code, or null when the code is not one of them. */
function refusalText(code: string, me: Viewer): string | null {
  if (!Object.hasOwn(REFUSALS, code)) return null;
  const other = FACTS[code as Refusal];
  return other && !can(me, other.needs) ? `${other.fact} ${ASK}` : REFUSALS[code as Refusal];
}

/** The plain-words refusal for an API error, or its own message when the code is not known. */
function refusalOf(error: unknown, me: Viewer): string {
  if (error instanceof ApiError) {
    if (error.code === 'RATE_LIMITED' || error.status === 429) {
      return tooManyAttemptsMessage(error);
    }
    return refusalText(error.code, me) ?? error.message;
  }
  return errorMessage(error);
}

/** The words for a stored or sheet mark: never a bare blank. */
function markText(value: StudentMarkValue | null): string {
  if (!value) return 'Not entered';
  switch (value.status) {
    case 'CLEARED':
      return 'Cleared (not entered)';
    case 'ABSENT':
      return 'Absent (ABS)';
    case 'RECORDED':
      return value.mark === null ? 'Not entered' : trimDecimal(value.mark);
    default:
      return value.mark === null
        ? humanize(value.status)
        : `${humanize(value.status)} ${value.mark}`;
  }
}

function asMark(value: StudentChange['old']): StudentMarkValue | null {
  return value !== null && typeof value === 'object' ? value : null;
}

function asText(value: StudentChange['old']): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** A teacher comment as plain text, line breaks kept. Never parsed as HTML. */
function CommentText({ value }: { value: string | null }) {
  if (value === null) return <span className="text-muted-foreground italic">No comment</span>;
  return <span className="block max-w-sm break-words whitespace-pre-wrap">{value}</span>;
}

function ChangeValue({ change, side }: { change: StudentChange; side: 'old' | 'new' }) {
  const value = change[side];
  switch (change.kind) {
    case 'MARK':
      return <span className="tabular-nums">{markText(asMark(value))}</span>;
    case 'COMMENT':
      return <CommentText value={asText(value)} />;
    case 'ENROLLMENT_NEW':
      return <>{side === 'old' ? 'Not enrolled' : 'Enrolled (new subject)'}</>;
    case 'ENROLLMENT_MISSING':
      return <>{side === 'old' ? 'Listed in the tab' : 'Flagged as not listed; marks kept'}</>;
    case 'ENROLLMENT_RELISTED':
      return <>{side === 'old' ? 'Flagged as not listed' : 'Listed again'}</>;
  }
}

function changeItem(change: StudentChange): string {
  switch (change.kind) {
    case 'MARK':
      return change.criterionLabel ?? change.criterionKey ?? 'Mark';
    case 'COMMENT':
      return 'Teacher comment';
    case 'ENROLLMENT_NEW':
      return 'New subject';
    case 'ENROLLMENT_MISSING':
      return 'No longer listed in the tab';
    case 'ENROLLMENT_RELISTED':
      return 'Listed again in this subject';
  }
}

const CHANGE_COLUMNS: PagedColumn<StudentChange>[] = [
  {
    header: 'Subject',
    cell: (c) => (
      <>
        <span className="font-medium">{c.subject}</span>
        {c.sheetTab && c.sheetTab !== c.subject ? (
          <span className="block text-xs text-muted-foreground">Tab {c.sheetTab}</span>
        ) : null}
      </>
    ),
  },
  { header: 'What', cell: changeItem },
  { header: 'Now', cell: (c) => <ChangeValue change={c} side="old" /> },
  {
    header: 'After the sync',
    cell: (c) => (
      <span className="font-medium">
        <ChangeValue change={c} side="new" />
      </span>
    ),
  },
];

type Warning = StudentSyncPreview['warnings'][number];
type SkippedTab = StudentSyncPreview['skippedTabs'][number];

const WARNING_COLUMNS: PagedColumn<Warning>[] = [
  { header: 'Tab', cell: (w) => w.sheetTab ?? '—' },
  { header: 'Warning', cell: (w) => <span className="break-words">{w.message}</span> },
];

const SKIPPED_COLUMNS: PagedColumn<SkippedTab>[] = [
  {
    header: 'Tab',
    cell: (t) => (
      <>
        <span className="font-medium">{t.sheetTab}</span>
        {t.subject && t.subject !== t.sheetTab ? (
          <span className="block text-xs text-muted-foreground">{t.subject}</span>
        ) : null}
      </>
    ),
  },
  { header: 'Why', cell: (t) => <span className="break-words">{t.message}</span> },
];

const COUNT_LABELS: [keyof StudentSyncPreview['counts'], string][] = [
  ['marksNew', 'New marks'],
  ['marksChanged', 'Changed marks'],
  ['marksCleared', 'Cleared marks'],
  ['commentsChanged', 'Changed comments'],
  ['commentsCleared', 'Cleared comments'],
  ['enrollmentsNew', 'New subjects'],
  ['enrollmentsMissing', 'No longer listed'],
  ['enrollmentsRelisted', 'Listed again'],
  ['unchanged', 'Unchanged'],
];

function PreviewBody({ preview }: { preview: StudentSyncPreview }) {
  const fullSync = useCan('sync.run') ? RUN_FULL_SYNC : `Those need a full term sync. ${ASK}`;
  const profileDiffers = preview.warnings.some((w) => w.code === 'STUDENT_PROFILE_DIFFERS');
  const missingFromTab = preview.warnings.some((w) => w.code === 'STUDENT_MISSING_FROM_TAB');
  return (
    <div className="space-y-5">
      <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3" aria-label="Counts">
        {COUNT_LABELS.map(([key, label]) => (
          <div key={key} className="rounded-lg bg-muted/50 px-3 py-2">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="font-semibold tabular-nums">{preview.counts[key]}</dd>
          </div>
        ))}
      </dl>

      {preview.warnings.length > 0 ? (
        <section aria-labelledby="student-sync-warnings" className="space-y-2">
          <h3
            id="student-sync-warnings"
            className="flex items-center gap-1.5 text-sm font-semibold"
          >
            <TriangleAlert className="size-4 text-warning" aria-hidden />
            Warnings
          </h3>
          {profileDiffers ? (
            <p className="text-sm text-muted-foreground">
              Name, gender, class and program are never changed by this sync. {fullSync}
            </p>
          ) : null}
          {missingFromTab ? (
            <p className="text-sm text-muted-foreground">
              The student’s program takes a subject whose tab does not list them. Ask the teacher to
              add the student to that tab; nothing is changed for that subject meanwhile.
            </p>
          ) : null}
          <PagedTable
            label="Warnings"
            rows={preview.warnings}
            columns={WARNING_COLUMNS}
            rowKey={(w, i) => `${w.code}:${w.sheetTab ?? ''}:${i}`}
            noun={['warning', 'warnings']}
          />
        </section>
      ) : null}

      {preview.skippedTabs.length > 0 ? (
        <section aria-labelledby="student-sync-skipped" className="space-y-2">
          <h3 id="student-sync-skipped" className="flex items-center gap-1.5 text-sm font-semibold">
            <TriangleAlert className="size-4 text-warning" aria-hidden />
            Tabs not synced here
          </h3>
          <p className="text-sm text-muted-foreground">
            These subjects are new or their criteria changed in the sheet. {fullSync}
          </p>
          <PagedTable
            label="Tabs not synced here"
            rows={preview.skippedTabs}
            columns={SKIPPED_COLUMNS}
            rowKey={(t, i) => `${t.sheetTab}:${i}`}
            noun={['tab', 'tabs']}
          />
        </section>
      ) : null}

      <section aria-labelledby="student-sync-changes" className="space-y-2">
        <h3 id="student-sync-changes" className="text-sm font-semibold">
          Changes
        </h3>
        {preview.canConfirm && preview.changes.length > 0 ? (
          <PagedTable
            label="Changes"
            rows={preview.changes}
            columns={CHANGE_COLUMNS}
            rowKey={(c, i) => `${c.courseKey}:${c.kind}:${c.criterionKey ?? ''}:${i}`}
            noun={['change', 'changes']}
          />
        ) : (
          <p className="flex items-center gap-2 rounded-lg border border-dashed p-4 text-sm">
            <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden />
            Nothing to change: the sheet matches.
          </p>
        )}
      </section>
    </div>
  );
}

/** Ends a wait early when the dialog's owner goes away. */
class Stopped extends Error {}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** "Term 2 · Class D · SNAC" for the dialog title area. */
function termLine(term: Pick<Term, 'name'>, current: StudentTerm | undefined): string {
  return current
    ? `${term.name} · Class ${current.className} · ${current.program.code}`
    : term.name;
}

/** What this dialog reads of a job. A Trainer's route leaves out the optional part. */
type FollowedJob = Pick<SyncJob, 'id' | 'status' | 'failureCode'> &
  Partial<Pick<SyncJob, 'errorCount' | 'warningCount' | 'failureMessage'>>;

/**
 * "Sync this student" for one term: preview the marks and comments the term's active sheet would
 * change for this student, then sync exactly those after the admin confirms. Opens only on a
 * click; nothing runs on page load.
 */
export function StudentSyncButton({
  student,
  term,
  current,
  disabledReason,
}: {
  student: Pick<Student, 'id' | 'studentCode'>;
  term: Pick<Term, 'id' | 'name'>;
  current?: StudentTerm | undefined;
  /** Shown under the button, which is then disabled. Null when the sync is allowed. */
  disabledReason: string | null;
}) {
  const { me } = useAuth();
  const queryClient = useQueryClient();
  // Open only after a click on this visit; never restored when the admin comes back.
  const [open, setOpen] = useVisitState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const jobs = useCan('sync.read') ? '/admin/sync' : '/admin/followup/student-syncs';
  const base = `/admin/students/${student.id}/terms/${term.id}`;
  const preview = useMutation<StudentSyncPreview, Error, void>({
    mutationFn: () => apiFetch<StudentSyncPreview>(`${base}/sync-preview`, { method: 'POST' }),
  });
  const sync = useMutation<
    FollowedJob,
    Error,
    { changeHash: string; onJob(job: FollowedJob): void }
  >({
    mutationFn: async ({ changeHash, onJob }) => {
      const { jobId } = await apiFetch<{ jobId: string }>(`${base}/sync`, json({ changeHash }));
      for (;;) {
        const job = await apiFetch<FollowedJob>(`${jobs}/${jobId}`);
        onJob(job);
        if (!isActiveJob(job.status)) return job;
        await wait(POLL_MS);
        if (!alive.current) throw new Stopped('Stopped following the sync.');
      }
    },
    onSuccess: async (job) => {
      await Promise.all(
        [
          `/admin/students/${student.id}`,
          `/admin/followup/students/${student.id}`,
          `/admin/sources`,
          '/admin/sync',
          '/admin/term-workbooks',
          '/admin/monitoring',
          '/admin/dashboard',
        ].map((path) => queryClient.invalidateQueries({ queryKey: apiKey(path) })),
      );
      if (job.status === 'SUCCEEDED') {
        toast.success(`Student ${student.studentCode} synced in ${term.name}.`);
        setOpen(false);
      } else if (job.status === 'SUCCEEDED_WITH_ERRORS') {
        toast.warning(`Student ${student.studentCode} synced in ${term.name}, with issues.`);
      } else if (job.failureCode === 'STUDENT_SHEET_CHANGED') {
        toast.error('The sheet changed after the preview, so nothing was written.');
      } else {
        toast.error(`The sync of student ${student.studentCode} did not finish.`);
      }
    },
  });
  /** The job's last known state while it runs. */
  const [followed, setFollowed] = useState<FollowedJob | null>(null);

  const runPreview = () => {
    sync.reset();
    setFollowed(null);
    preview.mutate();
  };

  const start = () => {
    setOpen(true);
    // Reopening while our sync runs shows its progress instead of a new preview.
    if (!sync.isPending) runPreview();
  };

  const change = (next: boolean) => {
    if (!next && sync.isPending) {
      toast.info('The sync goes on. A message appears when it finishes.');
    }
    setOpen(next);
  };

  const p = preview.data;
  const job = sync.data;
  const sheetChanged =
    (job?.status === 'FAILED' && job.failureCode === 'STUDENT_SHEET_CHANGED') ||
    (sync.error instanceof ApiError && sync.error.code === 'STUDENT_SHEET_CHANGED');
  const changeCount = p?.changes.length ?? 0;
  const confirmable = !!p && p.canConfirm && changeCount > 0;
  const showPreview = !!p && !sync.isPending && !job && !sync.error;
  const reasonId = `student-sync-reason-${term.id}`;
  // While our own sync runs the term shows as busy; the button then reopens its progress.
  const reason = sync.isPending ? null : disabledReason;

  return (
    <>
      <div className="flex flex-col items-end gap-1">
        <Button
          variant="outline"
          size="sm"
          disabled={!!reason}
          aria-describedby={reason ? reasonId : undefined}
          onClick={start}
        >
          {sync.isPending ? <Spinner /> : <RefreshCw aria-hidden />}
          {sync.isPending ? 'Syncing…' : 'Sync this student'}
          <span className="sr-only"> in {term.name}</span>
        </Button>
        {reason ? (
          <p
            id={reasonId}
            className="max-w-56 text-right text-xs whitespace-normal text-muted-foreground"
          >
            {reason}
          </p>
        ) : null}
      </div>

      <Dialog open={open} onOpenChange={change}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>
              Sync student <span className="font-mono">{student.studentCode}</span>
            </DialogTitle>
            <DialogDescription>
              <span className="block font-medium text-foreground">{termLine(term, current)}</span>
              Marks and teacher comments from this term’s active sheet, for this student only.
              Nothing is written until you confirm.
            </DialogDescription>
          </DialogHeader>

          <TaskStatus running={preview.isPending} label="Reading the sheet…" />
          {preview.error ? (
            <Alert variant="destructive">
              <AlertCircle aria-hidden />
              <AlertTitle>Nothing was changed</AlertTitle>
              <AlertDescription>
                <p>{refusalOf(preview.error, me)}</p>
                <Button variant="outline" size="sm" className="mt-2" onClick={runPreview}>
                  Try again
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}

          {showPreview ? <PreviewBody preview={p} /> : null}

          {sync.isPending ? (
            <div role="status" aria-live="polite" className="space-y-1 text-sm">
              <p className="flex items-center gap-2">
                <Spinner />
                Syncing {plural(changeCount, 'change')}…
              </p>
              {followed ? <SyncStatusPill status={followed.status} /> : null}
            </div>
          ) : null}

          {sheetChanged ? (
            <Alert variant="destructive">
              <AlertCircle aria-hidden />
              <AlertTitle>The sheet changed</AlertTitle>
              <AlertDescription>
                <p>{REFUSALS.STUDENT_SHEET_CHANGED}</p>
                <Button variant="outline" size="sm" className="mt-2" onClick={runPreview}>
                  <RefreshCw aria-hidden />
                  Run the preview again
                </Button>
              </AlertDescription>
            </Alert>
          ) : sync.error && !(sync.error instanceof Stopped) ? (
            <Alert variant="destructive">
              <AlertCircle aria-hidden />
              <AlertTitle>The sync did not start</AlertTitle>
              <AlertDescription>
                <p>{refusalOf(sync.error, me)}</p>
                <Button variant="outline" size="sm" className="mt-2" onClick={runPreview}>
                  <RefreshCw aria-hidden />
                  Run the preview again
                </Button>
              </AlertDescription>
            </Alert>
          ) : job && job.status !== 'SUCCEEDED' ? (
            <Alert variant={job.status === 'SUCCEEDED_WITH_ERRORS' ? 'default' : 'destructive'}>
              {job.status === 'SUCCEEDED_WITH_ERRORS' ? (
                <TriangleAlert aria-hidden />
              ) : (
                <AlertCircle aria-hidden />
              )}
              <AlertTitle>
                {job.status === 'SUCCEEDED_WITH_ERRORS'
                  ? 'Synced, with issues'
                  : 'The sync did not finish'}
              </AlertTitle>
              <AlertDescription>
                <p>
                  {job.status === 'SUCCEEDED_WITH_ERRORS'
                    ? job.errorCount === undefined || job.warningCount === undefined
                      ? 'Some rows of the sheet have problems and were not imported.'
                      : `${plural(job.errorCount, 'error')} and ${plural(job.warningCount, 'warning')}.`
                    : job.failureCode
                      ? (refusalText(job.failureCode, me) ??
                        job.failureMessage ??
                        humanize(job.failureCode))
                      : (job.failureMessage ?? humanize(job.status))}
                </p>
                <Can permission="sync.read">
                  <Link
                    href={`/admin/sync/${job.id}`}
                    className="mt-1 inline-block font-medium underline underline-offset-4"
                  >
                    View the sync job
                  </Link>
                </Can>
              </AlertDescription>
            </Alert>
          ) : null}

          <DialogFooter>
            <Button variant="outline" onClick={() => change(false)}>
              {confirmable && showPreview ? 'Cancel' : 'Close'}
            </Button>
            {showPreview && confirmable ? (
              <Button
                onClick={() =>
                  sync.mutate({
                    changeHash: p.changeHash,
                    onJob: setFollowed,
                  })
                }
              >
                <RefreshCw aria-hidden />
                Sync {plural(changeCount, 'change')}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Why "Sync this student" is not available in a term, or null when it is. */
export function studentSyncDisabledReason({
  canAssign,
  generationStatus,
  enrolled,
  activeSheet,
  syncRunning,
}: {
  /** The viewer may assign a class or run a full sync, so the words say how to fix it. */
  canAssign: boolean;
  /** Undefined while loading. */
  generationStatus: GenerationLifecycle | undefined;
  enrolled: boolean;
  /** Undefined while loading; null when the sheets could not be loaded. */
  activeSheet: boolean | undefined | null;
  syncRunning: boolean;
}): string | null {
  if (generationStatus === undefined || activeSheet === undefined) return 'Checking…';
  if (generationStatus === 'GRADUATED') return 'The generation has graduated and is read-only.';
  if (generationStatus === 'ARCHIVED') return 'The generation is archived and read-only.';
  if (activeSheet === null) return 'Could not check this term’s sheet. Reload the page.';
  if (!activeSheet) return 'This term has no active sheet.';
  if (!enrolled) {
    return canAssign
      ? 'Not enrolled in this term. Run a full term sync or assign a class.'
      : 'Not enrolled in this term.';
  }
  if (syncRunning) return 'A sync of this term is running.';
  return null;
}
