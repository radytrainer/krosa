'use client';

import { isIsoDate, transcriptToday } from '@ssrs/shared';
import {
  CheckCircle2,
  Clock,
  Download,
  FileArchive,
  Hourglass,
  Loader2,
  XCircle,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import {
  ExportOptions,
  SKIP_REASON_LABEL,
  TranscriptWarnings,
  formatBytes,
} from '@/components/admin/transcripts';
import { Spinner } from '@/components/app/loading';
import { ErrorState, LoadingRows, errorMessage } from '@/components/app/states';
import { StatusPill } from '@/components/app/status';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Progress } from '@/components/ui/progress';
import { ApiError, apiDownload, apiFetch, saveBlob } from '@/lib/api';
import { formatDate, formatDateTime, plural } from '@/lib/format';
import { json, useFreshApi } from '@/lib/query';
import type {
  GenerationTranscriptCheck,
  TranscriptExportStatus,
  TranscriptExportView,
  TranscriptFormat,
} from '@/lib/types';

const POLL_MS = 2000;

const STATUS: Record<
  TranscriptExportStatus,
  { tone: 'success' | 'warning' | 'danger' | 'info' | 'neutral'; icon: ReactNode; label: string }
> = {
  QUEUED: { tone: 'neutral', icon: <Clock aria-hidden />, label: 'Queued' },
  RUNNING: {
    tone: 'info',
    icon: <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden />,
    label: 'Running',
  },
  SUCCEEDED: { tone: 'success', icon: <CheckCircle2 aria-hidden />, label: 'Ready' },
  FAILED: { tone: 'danger', icon: <XCircle aria-hidden />, label: 'Failed' },
  EXPIRED: { tone: 'neutral', icon: <Hourglass aria-hidden />, label: 'Expired' },
};

export function TranscriptExportStatusPill({ status }: { status: TranscriptExportStatus }) {
  const s = STATUS[status];
  return (
    <StatusPill tone={s.tone} icon={s.icon}>
      {s.label}
    </StatusPill>
  );
}

const isActive = (status: TranscriptExportStatus | undefined) =>
  status === 'QUEUED' || status === 'RUNNING';

const FAILURE_TEXT: Record<string, string> = {
  PDF_UNAVAILABLE:
    'PDF could not be made: the converter is not available on the server. Word works.',
  PDF_CONVERSION_FAILED:
    "A PDF could not be made from one student's Word file, so the export stopped. Try again, or export Word instead.",
};

/** The API may add a detail line (e.g. the student ID whose PDF failed); shown as plain text. */
type ExportView = TranscriptExportView & { failureMessage?: string | null };

/** Progress, then Download until the ZIP expires; failed and expired exports say so. */
function ExportProgress({ exportId, onNew }: { exportId: string; onNew(): void }) {
  const job = useFreshApi<ExportView>(`/admin/transcript-exports/${exportId}`, {
    refetchInterval: (q) => (isActive(q.state.data?.status) || !q.state.data ? POLL_MS : false),
  });
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<unknown>(null);
  const x = job.data;

  if (job.error) return <ErrorState error={job.error} onRetry={() => job.refetch()} />;
  if (!x) return <LoadingRows rows={2} label="Loading the export" />;

  const pct = x.progressTotal > 0 ? Math.round((x.progressCurrent / x.progressTotal) * 100) : 0;
  const download = async () => {
    setDownloading(true);
    setDownloadError(null);
    try {
      const { blob, filename } = await apiDownload(`/admin/transcript-exports/${x.id}/download`, {
        headers: { Accept: '*/*' },
      });
      saveBlob(blob, filename);
    } catch (e) {
      setDownloadError(e);
      if (e instanceof ApiError && (e.code === 'EXPORT_EXPIRED' || e.status === 410)) {
        void job.refetch();
      }
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <TranscriptExportStatusPill status={x.status} />
        <span>
          {x.format === 'PDF' ? 'PDF' : 'Word'} · issued {formatDate(x.issueDate)}
        </span>
      </div>
      {isActive(x.status) ? (
        <div className="space-y-2" role="status" aria-live="polite">
          <Progress
            value={x.status === 'QUEUED' || x.progressTotal === 0 ? null : pct}
            aria-label="Export progress"
          />
          <p className="text-sm text-muted-foreground">
            {x.status === 'QUEUED'
              ? 'Waiting for the worker to start.'
              : `${x.progressCurrent} of ${plural(x.progressTotal, 'student')} done.`}{' '}
            You can close this dialog; the export keeps running.
          </p>
        </div>
      ) : null}
      {x.status === 'SUCCEEDED' ? (
        <div className="space-y-2 text-sm">
          <p>
            {plural(x.exported, 'transcript')} in the ZIP ({formatBytes(x.zipSize)})
            {x.skipped > 0
              ? `, ${plural(x.skipped, 'student')} skipped (listed in README.txt)`
              : ''}
            .
          </p>
          <p className="text-muted-foreground">
            Available until {formatDateTime(x.expiresAt)}, then deleted from the server.
          </p>
        </div>
      ) : null}
      {x.status === 'FAILED' ? (
        <Alert variant="destructive">
          <AlertTitle>The export failed</AlertTitle>
          <AlertDescription>
            {(x.failureCode && FAILURE_TEXT[x.failureCode]) ??
              `Nothing was produced${x.failureCode ? ` (${x.failureCode})` : ''}. Try again; if it fails again, check the worker logs.`}
            {x.failureMessage ? (
              <span className="mt-1 block break-words whitespace-pre-line">{x.failureMessage}</span>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {x.status === 'EXPIRED' ? (
        <Alert>
          <Hourglass aria-hidden />
          <AlertTitle>This export has expired</AlertTitle>
          <AlertDescription>
            ZIP files are kept for one hour. Start a new export to get the files again.
          </AlertDescription>
        </Alert>
      ) : null}
      {downloadError ? (
        <Alert variant="destructive" role="alert">
          <AlertTitle>The download did not finish</AlertTitle>
          <AlertDescription>
            {downloadError instanceof ApiError && downloadError.status === 410
              ? 'This export has expired. Start a new one.'
              : errorMessage(downloadError)}
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        {x.status === 'FAILED' || x.status === 'EXPIRED' || x.status === 'SUCCEEDED' ? (
          <Button variant="outline" onClick={onNew} disabled={downloading}>
            New export
          </Button>
        ) : null}
        {x.status === 'SUCCEEDED' ? (
          <Button onClick={download} disabled={downloading} aria-busy={downloading || undefined}>
            {downloading ? <Spinner /> : <Download aria-hidden />}
            Download ZIP
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * "Export transcripts" for a whole generation. The check loads only when the dialog opens; the
 * export starts only from its button. The ZIP is built by the worker; this polls every 2 s
 * while it is queued or running, and stops when the dialog closes or the page unmounts.
 */
export function GenerationTranscriptExport({
  generation,
}: {
  generation: { id: string; code: string };
}) {
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<TranscriptFormat>('DOCX');
  const [issueDate, setIssueDate] = useState('');
  /** The export this page started or resumed (kept while the page is open). */
  const [exportId, setExportId] = useState<{ generationId: string; id: string } | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<unknown>(null);

  const ownId = exportId?.generationId === generation.id ? exportId.id : null;
  const check = useFreshApi<GenerationTranscriptCheck>(
    open && !ownId ? `/admin/generations/${generation.id}/transcript/check` : null,
  );
  const c = check.data;
  // Adopt an export already running (started earlier or by another admin), so it stays shown
  // here after it finishes. Adjusting state while rendering, guarded, as React allows.
  if (!ownId && c?.running) setExportId({ generationId: generation.id, id: c.running.id });
  const runningId = ownId ?? c?.running?.id ?? null;
  const pdfAvailable = c?.pdfAvailable ?? false;
  const effectiveFormat: TranscriptFormat = format === 'PDF' && !pdfAvailable ? 'DOCX' : format;

  const start = async () => {
    setStarting(true);
    setStartError(null);
    try {
      const res = await apiFetch<{ id: string }>(
        `/admin/generations/${generation.id}/transcript-exports`,
        json({ format: effectiveFormat, issueDate }),
      );
      setExportId({ generationId: generation.id, id: res.id });
    } catch (e) {
      setStartError(e);
      // Another export of this generation started meanwhile: the check shows it.
      if (e instanceof ApiError && e.status === 409) void check.refetch();
    } finally {
      setStarting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (starting) return;
        setOpen(next);
        if (next) {
          setFormat('DOCX');
          setIssueDate(transcriptToday());
          setStartError(null);
        }
      }}
    >
      <DialogTrigger render={<Button variant="outline" />}>
        <FileArchive aria-hidden />
        Export transcripts
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Export transcripts · {generation.code}</DialogTitle>
          <DialogDescription>
            One file per active student, all five terms, in a ZIP kept for one hour.
          </DialogDescription>
        </DialogHeader>
        {runningId ? (
          <ExportProgress
            key={runningId}
            exportId={runningId}
            onNew={() => {
              setExportId(null);
              setStartError(null);
              void check.refetch();
            }}
          />
        ) : check.error ? (
          <ErrorState error={check.error} onRetry={() => check.refetch()} />
        ) : !c ? (
          <LoadingRows rows={3} label="Checking the generation" />
        ) : (
          <>
            <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
              <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted p-3 text-sm sm:grid-cols-3">
                <div>
                  <dt className="text-xs text-muted-foreground">Students</dt>
                  <dd className="font-medium tabular-nums">{c.students}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Will be exported</dt>
                  <dd className="font-medium tabular-nums">{c.exportable}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Skipped</dt>
                  <dd className="font-medium tabular-nums">
                    {c.skipped.reduce((n, s) => n + s.count, 0)}
                  </dd>
                </div>
                {c.skipped.filter((s) => s.count > 0).length > 0 ? (
                  <div className="col-span-full">
                    <dt className="text-xs text-muted-foreground">Skipped, by reason</dt>
                    <dd>
                      <ul className="list-inside list-disc">
                        {c.skipped
                          .filter((s) => s.count > 0)
                          .map((s) => (
                            <li key={s.reason}>
                              {SKIP_REASON_LABEL[s.reason]}: {s.count}
                            </li>
                          ))}
                      </ul>
                    </dd>
                  </div>
                ) : null}
              </dl>
              {c.exportable === 0 ? (
                <Alert variant="destructive">
                  <AlertTitle>No student to export</AlertTitle>
                  <AlertDescription>
                    {c.students === 0
                      ? 'This generation has no students yet.'
                      : 'Every student is skipped. See the reasons above.'}
                  </AlertDescription>
                </Alert>
              ) : null}
              <ExportOptions
                format={effectiveFormat}
                onFormat={setFormat}
                issueDate={issueDate}
                onIssueDate={setIssueDate}
                pdfAvailable={pdfAvailable}
                disabled={starting || c.exportable === 0}
              />
              <TranscriptWarnings warnings={c.warnings} />
            </div>
            {startError ? (
              <Alert variant="destructive" role="alert">
                <AlertTitle>The export did not start</AlertTitle>
                <AlertDescription>
                  {startError instanceof ApiError && startError.status === 409
                    ? 'An export of this generation is already running.'
                    : errorMessage(startError)}
                </AlertDescription>
              </Alert>
            ) : null}
            <DialogFooter>
              <Button variant="outline" onClick={() => setOpen(false)} disabled={starting}>
                Cancel
              </Button>
              <Button
                onClick={start}
                disabled={starting || c.exportable === 0 || !isIsoDate(issueDate)}
                aria-busy={starting || undefined}
              >
                {starting ? <Spinner /> : <FileArchive aria-hidden />}
                {`Export ${plural(c.exportable, 'transcript')}`}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
