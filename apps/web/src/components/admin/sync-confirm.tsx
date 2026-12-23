'use client';

import { RefreshCw, TriangleAlert } from 'lucide-react';
import { useId, useState } from 'react';
import {
  ReplacementSummary,
  TermLabelInput,
  termLabelMatches,
} from '@/components/admin/replacement-summary';
import {
  RosterCheckSection,
  StudentNameIssues,
  rosterCheckNeeded,
} from '@/components/admin/roster-check';
import { useCan } from '@/components/app/can';
import { ReleaseAfterSyncOption, useReleaseStatus } from '@/components/admin/source-release';
import { useStartSync, type SyncTarget } from '@/components/admin/use-start-sync';
import { Spinner, TaskStatus } from '@/components/app/loading';
import { ErrorState, LoadingRows, errorMessage } from '@/components/app/states';
import { useVisitState } from '@/components/app/use-visit-state';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { apiFetch, withTimeout } from '@/lib/api';
import { json, qs, useApi, useApiMutation } from '@/lib/query';
import type {
  ConfirmPreviewBody,
  RemovedSubject,
  SheetPreview,
  SourceReleaseView,
} from '@/lib/types';

function RemovedLine({ subject }: { subject: RemovedSubject }) {
  return (
    <li>
      <span className="font-medium">{subject.subject}</span>: {subject.students} students,{' '}
      {subject.scores} score rows
    </li>
  );
}

/** The warning before subjects are removed, with the tick that a removal requires. */
export function RemovalWarning({
  removed,
  acknowledged,
  onAcknowledge,
}: {
  removed: RemovedSubject[];
  acknowledged: boolean;
  onAcknowledge(value: boolean): void;
}) {
  const id = useId();
  return (
    <div className="space-y-3">
      <Alert variant="destructive">
        <TriangleAlert aria-hidden />
        <AlertTitle>These subjects are no longer in the sheet</AlertTitle>
        <AlertDescription>
          <p>
            This sync removes them from the system. Students stop seeing them and they stop counting
            in totals. Their scores stay on record for audit.
          </p>
          <ul className="mt-2 list-disc pl-4">
            {removed.map((r) => (
              <RemovedLine key={r.offeringId} subject={r} />
            ))}
          </ul>
        </AlertDescription>
      </Alert>
      <div className="flex items-start gap-2">
        <Checkbox
          id={id}
          checked={acknowledged}
          onCheckedChange={(checked) => onAcknowledge(checked === true)}
        />
        <Label htmlFor={id} className="font-normal">
          I understand these subjects will be removed from the system.
        </Label>
      </div>
    </div>
  );
}

function ProblemList({ preview }: { preview: SheetPreview }) {
  const { comparison, firstErrors } = preview.summary;
  const problems = [...comparison.blockers, ...firstErrors];
  return (
    <Alert variant="destructive">
      <TriangleAlert aria-hidden />
      <AlertTitle>This sheet cannot be synced yet</AlertTitle>
      <AlertDescription>
        <ul className="list-disc pl-4">
          {problems.slice(0, 5).map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

/** The outer "Sync now" button: disabled, with a spinner, while a sync of this sheet runs. */
function SyncNowButton({
  running,
  disabled,
  onClick,
}: {
  running: boolean;
  disabled: boolean;
  onClick(): void;
}) {
  return (
    <Button disabled={disabled || running} aria-busy={running || undefined} onClick={onClick}>
      {running ? <Spinner /> : <RefreshCw aria-hidden />}
      {running ? 'Syncing…' : 'Sync now'}
    </Button>
  );
}

/** "Sync now" for an active sheet: reads the sheet first and shows what the sync would do. */
export function SyncActiveSheet({
  sourceId,
  disabled,
  running = false,
}: {
  sourceId: string;
  disabled: boolean;
  /** A sync of this sheet is queued or running. */
  running?: boolean;
}) {
  // Open only after a click on this visit: never restored when the admin comes back.
  const [open, setOpen] = useVisitState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [rosterChecked, setRosterChecked] = useState(false);
  const [typed, setTyped] = useState('');
  const [release, setRelease] = useState(false);
  const status = useReleaseStatus(open ? [sourceId] : []);
  const startSync = useStartSync();
  const run = useApiMutation(() =>
    withTimeout((signal) =>
      apiFetch<SheetPreview>(`/admin/sources/${sourceId}/preview`, { method: 'POST', signal }),
    ),
  );
  const confirm = useApiMutation(
    ({ id, ...body }: ConfirmPreviewBody & { id: string }) =>
      apiFetch<SheetPreview>(`/admin/sources/${sourceId}/preview/${id}/confirm`, json(body)),
    {
      onSuccess: (preview) => {
        startSync.mutate(
          { scope: 'SOURCE', sourceId, previewId: preview.id, releaseAfterSync: release },
          { onSuccess: () => setOpen(false) },
        );
      },
    },
  );
  const preview = run.data;
  // An active sheet is never a replacement; handled anyway, should the API ever report one.
  const replacement = preview?.summary.replacement ?? null;
  const removed = replacement ? [] : (preview?.summary.comparison.removed ?? []);
  const renames = preview?.summary.comparison.possibleRenames ?? [];
  const rosterCheck = preview?.summary.rosterCheck ?? null;
  const needsRoster = rosterCheckNeeded(rosterCheck);
  const canSync =
    Boolean(preview?.summary.canConfirm) &&
    (replacement ? termLabelMatches(typed, replacement) : removed.length === 0 || acknowledged) &&
    (!needsRoster || rosterChecked);
  const destructive = Boolean(replacement) || removed.length > 0;
  const busy = confirm.isPending || startSync.isPending;

  return (
    <>
      <SyncNowButton
        running={running || startSync.isPending}
        disabled={disabled}
        onClick={() => {
          setAcknowledged(false);
          setRosterChecked(false);
          setTyped('');
          setRelease(false);
          setOpen(true);
          run.mutate(undefined);
        }}
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {replacement
                ? `Permanently delete the data of ${replacement.termLabel} and sync?`
                : removed.length
                  ? 'Remove subjects and sync?'
                  : 'Sync this sheet?'}
            </DialogTitle>
            <DialogDescription>
              Imports the latest marks and students from the sheet.
            </DialogDescription>
          </DialogHeader>
          <TaskStatus
            running={run.isPending}
            label="Building preview…"
            error={run.error ? errorMessage(run.error) : null}
            errorTitle="The preview did not finish"
            onRetry={() => run.mutate(undefined)}
          />
          {preview && !preview.summary.canConfirm ? <ProblemList preview={preview} /> : null}
          {renames.map((r) => (
            <Alert key={r.from}>
              <TriangleAlert aria-hidden />
              <AlertTitle>
                Possible rename: {r.from} to {r.to}
              </AlertTitle>
              <AlertDescription>
                If it is the same subject, cancel, then confirm tab {r.to} with the subject name of{' '}
                {r.from}. Its data carries over instead of being removed.
              </AlertDescription>
            </Alert>
          ))}
          {preview?.summary.canConfirm && replacement ? (
            <ReplacementSummary replacement={replacement} />
          ) : null}
          {preview?.summary.canConfirm && removed.length > 0 ? (
            <RemovalWarning
              removed={removed}
              acknowledged={acknowledged}
              onAcknowledge={setAcknowledged}
            />
          ) : null}
          {preview ? <StudentNameIssues summary={preview.summary} /> : null}
          {preview?.summary.canConfirm ? (
            <RosterCheckSection
              check={rosterCheck}
              checked={rosterChecked}
              onCheckedChange={setRosterChecked}
              disabled={busy}
            />
          ) : null}
          {preview?.summary.canConfirm && replacement ? (
            <TermLabelInput
              termLabel={replacement.termLabel}
              value={typed}
              onChange={setTyped}
              disabled={busy}
            />
          ) : null}
          {preview?.summary.canConfirm ? (
            <ReleaseAfterSyncOption
              rows={status.data}
              loading={status.isPending}
              checked={release}
              onCheckedChange={setRelease}
            />
          ) : null}
          {confirm.error ? <ErrorState error={confirm.error} /> : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button
              variant={destructive ? 'destructive' : 'default'}
              disabled={!canSync || busy}
              onClick={() =>
                preview &&
                confirm.mutate({
                  id: preview.id,
                  ...(replacement
                    ? { confirmTermLabel: typed.trim() }
                    : { acknowledgeRemovals: removed.length > 0 }),
                  ...(needsRoster ? { rosterChecked: true } : {}),
                })
              }
            >
              {busy ? <Spinner /> : null}
              {replacement ? 'Delete and sync' : removed.length ? 'Remove and sync' : 'Sync now'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * "Sync now" for a pending sheet whose preview is confirmed: the sync that promotes it, with the
 * "Release scores after sync" option.
 */
export function SyncPendingSheet({
  sourceId,
  disabled,
  running = false,
}: {
  sourceId: string;
  disabled: boolean;
  /** A sync of this sheet is queued or running. */
  running?: boolean;
}) {
  // Open only after a click on this visit: never restored when the admin comes back.
  const [open, setOpen] = useVisitState(false);
  const [release, setRelease] = useState(false);
  const status = useReleaseStatus(open ? [sourceId] : []);
  const startSync = useStartSync();
  return (
    <>
      <SyncNowButton
        running={running || startSync.isPending}
        disabled={disabled}
        onClick={() => {
          setRelease(false);
          setOpen(true);
        }}
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Sync the new sheet?</DialogTitle>
            <DialogDescription>
              Imports exactly what the confirmed preview shows and makes this sheet the term&apos;s
              workbook.
            </DialogDescription>
          </DialogHeader>
          {status.error ? <ErrorState error={status.error} /> : null}
          <ReleaseAfterSyncOption
            rows={status.data}
            loading={status.isPending}
            checked={release}
            onCheckedChange={setRelease}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={startSync.isPending}>
              Cancel
            </Button>
            <Button
              disabled={startSync.isPending || !status.data}
              onClick={() =>
                startSync.mutate(
                  { scope: 'SOURCE', sourceId, releaseAfterSync: release },
                  { onSuccess: () => setOpen(false) },
                )
              }
            >
              {startSync.isPending ? <Spinner /> : null}
              Sync now
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** GET /admin/sync/plan query for a Sync Center or generation target. */
function planQuery(target: SyncTarget): string {
  return qs({
    scope: target.scope,
    generationId: target.generationId,
    termId: target.termId,
    termNumber: target.termNumber,
  });
}

/**
 * Start sync for a generation, a term or everything (Sync Center, generation page). Such a sync
 * reads no preview, and changes what students see in released terms, so it is confirmed first:
 * the workbooks it reads, each with its release state, and "Release scores after sync".
 */
export function SyncPlanButton({
  target,
  disabled,
  label = 'Start sync',
}: {
  target: SyncTarget | null;
  disabled?: boolean;
  label?: string;
}) {
  // Open only after a click on this visit: never restored when the admin comes back.
  const [open, setOpen] = useVisitState(false);
  const [release, setRelease] = useState(false);
  const canRelease = useCan('scores.release');
  const startSync = useStartSync();
  const plan = useApi<SourceReleaseView[]>(
    open && target ? `/admin/sync/plan${planQuery(target)}` : null,
  );
  const rows = plan.data ?? [];
  return (
    <>
      <Button
        disabled={disabled || !target || startSync.isPending}
        onClick={() => {
          setRelease(false);
          setOpen(true);
        }}
      >
        {startSync.isPending ? <Spinner /> : <RefreshCw aria-hidden />}
        {label}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Start this sync?</DialogTitle>
            <DialogDescription>
              Reads the confirmed tabs of each workbook below and imports students and marks.
              Subjects are never removed by this sync.
            </DialogDescription>
          </DialogHeader>
          {plan.error ? <ErrorState error={plan.error} onRetry={() => plan.refetch()} /> : null}
          {plan.isPending ? <LoadingRows rows={2} /> : null}
          {plan.data && rows.length === 0 ? (
            <Alert>
              <TriangleAlert aria-hidden />
              <AlertTitle>No workbooks to sync</AlertTitle>
              <AlertDescription>
                No confirmed workbook matches this Generation and Term.
              </AlertDescription>
            </Alert>
          ) : null}
          {rows.length ? (
            <>
              <div>
                <p className="mb-1 text-sm font-medium">
                  {rows.length} {rows.length === 1 ? 'workbook' : 'workbooks'} will be read:
                </p>
                <ul className="max-h-48 list-disc space-y-0.5 overflow-y-auto pl-5 text-sm">
                  {rows.map((r) => (
                    <li key={r.sourceId}>
                      {r.generation.name}, {r.term.name}: {r.subjects} subjects, {r.students}{' '}
                      students
                    </li>
                  ))}
                </ul>
              </div>
              {canRelease ? (
                <ReleaseAfterSyncOption
                  rows={rows}
                  checked={release}
                  onCheckedChange={setRelease}
                />
              ) : null}
            </>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={startSync.isPending}>
              Cancel
            </Button>
            <Button
              disabled={startSync.isPending || !rows.length || !target}
              onClick={() =>
                target &&
                startSync.mutate(
                  { ...target, releaseAfterSync: release },
                  { onSuccess: () => setOpen(false) },
                )
              }
            >
              {startSync.isPending ? <Spinner /> : null}
              Start sync
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
