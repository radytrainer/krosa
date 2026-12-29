'use client';

import { isIsoDate, transcriptToday } from '@ssrs/shared';
import { ArrowRight, FileDown, Pencil } from 'lucide-react';
import { useState } from 'react';
import {
  ExportOptions,
  SKIP_REASON_TEXT,
  STUDY_STATUS_LABEL,
  TranscriptWarnings,
} from '@/components/admin/transcripts';
import { Field, NativeSelect, fieldErrors } from '@/components/app/form';
import { Spinner } from '@/components/app/loading';
import { ErrorState, LoadingRows, errorMessage } from '@/components/app/states';
import { StatusPill } from '@/components/app/status';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { ApiError, apiDownload, apiFetch, saveBlob } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { json, useApiMutation, useFreshApi } from '@/lib/query';
import type {
  Student,
  StudentTranscriptCheck,
  StudyStatus,
  StudyStatusBody,
  TranscriptFormat,
} from '@/lib/types';

const REASON_MAX = 200;
const STATUSES: StudyStatus[] = ['ACTIVE', 'WITHDRAWN', 'DROPPED_OUT'];

export function StudyStatusPill({ status }: { status: StudyStatus }) {
  return (
    <StatusPill tone={status === 'ACTIVE' ? 'success' : 'neutral'}>
      {STUDY_STATUS_LABEL[status]}
    </StatusPill>
  );
}

/** "Study status" card: the current status and a two-step change dialog (form, then review). */
export function StudyStatusCard({
  student,
  readOnly = false,
}: {
  student: Student;
  readOnly?: boolean;
}) {
  const current: StudyStatus = student.studyStatus;
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<'form' | 'review'>('form');
  const [status, setStatus] = useState<StudyStatus>(current);
  const [date, setDate] = useState('');
  const [reason, setReason] = useState('');
  const save = useApiMutation(
    (body: StudyStatusBody) =>
      apiFetch(`/admin/students/${student.id}/study-status`, json(body, 'PATCH')),
    {
      success: 'Study status updated.',
      invalidate: ['/admin/students', '/admin/audit'],
      onSuccess: () => setOpen(false),
    },
  );

  const active = status === 'ACTIVE';
  const errors = {
    date: active ? null : !date ? 'Required.' : !isIsoDate(date) ? 'Enter a valid date.' : null,
    reason: active
      ? null
      : !reason.trim()
        ? 'Required.'
        : reason.trim().length > REASON_MAX
          ? `At most ${REASON_MAX} characters.`
          : null,
  };
  const server = fieldErrors(save.error);
  const invalid = Boolean(errors.date || errors.reason);
  const unchanged =
    status === current &&
    (active ||
      (date === (student.studyStatusDate ?? '').slice(0, 10) &&
        reason.trim() === (student.studyStatusReason ?? '')));
  const body: StudyStatusBody = active
    ? { status, date: null, reason: null }
    : { status, date, reason: reason.trim() };

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Study status <StudyStatusPill status={current} />
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {current === 'ACTIVE' ? (
          <p className="text-sm text-muted-foreground">
            Studying. Only active students get a transcript. The sync never changes this.
          </p>
        ) : (
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-muted-foreground">Since</dt>
              <dd>{formatDate(student.studyStatusDate)}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-muted-foreground">Reason</dt>
              {/* Plain text, line breaks kept. */}
              <dd className="break-words whitespace-pre-line">
                {student.studyStatusReason || '—'}
              </dd>
            </div>
          </dl>
        )}
        {readOnly ? null : (
          <Dialog
            open={open}
            onOpenChange={(next) => {
              if (save.isPending) return;
              setOpen(next);
              if (next) {
                setStep('form');
                setStatus(current);
                setDate((student.studyStatusDate ?? '').slice(0, 10) || transcriptToday());
                setReason(student.studyStatusReason ?? '');
                save.reset();
              }
            }}
          >
            <DialogTrigger render={<Button variant="outline" size="sm" />}>
              <Pencil aria-hidden />
              Change study status
            </DialogTrigger>
            <DialogContent className="sm:max-w-md">
              <DialogHeader>
                <DialogTitle>
                  {step === 'form' ? 'Change study status' : 'Save this study status?'}
                </DialogTitle>
                <DialogDescription>
                  {step === 'form'
                    ? 'Withdrawn and dropped-out students get no transcript. Marks and the account are not changed.'
                    : 'Check the change. It is recorded in the audit log.'}
                </DialogDescription>
              </DialogHeader>
              {step === 'form' ? (
                <form
                  className="space-y-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!invalid && !unchanged) setStep('review');
                  }}
                >
                  <Field label="Status" required error={server['status']}>
                    {(p) => (
                      <NativeSelect
                        {...p}
                        value={status}
                        onChange={(e) => setStatus(e.target.value as StudyStatus)}
                      >
                        {STATUSES.map((s) => (
                          <option key={s} value={s}>
                            {STUDY_STATUS_LABEL[s]}
                          </option>
                        ))}
                      </NativeSelect>
                    )}
                  </Field>
                  {active ? null : (
                    <>
                      <Field label="Date" required error={errors.date ?? server['date']}>
                        {(p) => (
                          <Input
                            {...p}
                            type="date"
                            value={date}
                            onChange={(e) => setDate(e.target.value)}
                            className="w-48"
                          />
                        )}
                      </Field>
                      <Field
                        label="Reason"
                        required
                        hint={`${reason.trim().length} / ${REASON_MAX} characters. Managers, Coordinators and Trainers can read it; the student cannot.`}
                        error={errors.reason ?? server['reason']}
                      >
                        {(p) => (
                          <Textarea
                            {...p}
                            value={reason}
                            maxLength={REASON_MAX + 50}
                            rows={3}
                            onChange={(e) => setReason(e.target.value)}
                          />
                        )}
                      </Field>
                    </>
                  )}
                  {unchanged ? (
                    <p className="text-xs text-muted-foreground">Nothing changed yet.</p>
                  ) : null}
                  <DialogFooter>
                    <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                      Cancel
                    </Button>
                    <Button type="submit" disabled={invalid || unchanged}>
                      {unchanged ? 'No changes' : 'Review'}
                    </Button>
                  </DialogFooter>
                </form>
              ) : (
                <>
                  <dl className="space-y-3 rounded-lg bg-muted p-4 text-sm">
                    <div>
                      <dt className="text-xs text-muted-foreground">Student ID</dt>
                      <dd className="font-mono">{student.studentCode}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">Status</dt>
                      <dd className="flex flex-wrap items-center gap-2">
                        <span className={status !== current ? 'line-through decoration-1' : ''}>
                          {STUDY_STATUS_LABEL[current]}
                        </span>
                        {status !== current ? (
                          <>
                            <ArrowRight aria-label="changes to" className="size-4 shrink-0" />
                            <span className="font-medium">{STUDY_STATUS_LABEL[status]}</span>
                          </>
                        ) : (
                          <span className="text-xs text-muted-foreground">(unchanged)</span>
                        )}
                      </dd>
                    </div>
                    {active ? (
                      current !== 'ACTIVE' ? (
                        <p>The date and reason are cleared. The student gets transcripts again.</p>
                      ) : null
                    ) : (
                      <>
                        <div>
                          <dt className="text-xs text-muted-foreground">Date</dt>
                          <dd>{formatDate(date)}</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">Reason</dt>
                          <dd className="break-words whitespace-pre-line">{reason.trim()}</dd>
                        </div>
                        <p>From now on, transcript exports skip this student.</p>
                      </>
                    )}
                  </dl>
                  {save.error ? <ErrorState error={save.error} /> : null}
                  <DialogFooter>
                    <Button
                      variant="outline"
                      onClick={() => setStep('form')}
                      disabled={save.isPending}
                    >
                      Back
                    </Button>
                    <Button onClick={() => save.mutate(body)} disabled={save.isPending}>
                      {save.isPending ? <Spinner /> : null}
                      Save study status
                    </Button>
                  </DialogFooter>
                </>
              )}
            </DialogContent>
          </Dialog>
        )}
      </CardContent>
    </Card>
  );
}

/** A failed export, in words: the API's codes for this route get a specific message. */
function exportErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'NAME_NOT_SPLIT') return SKIP_REASON_TEXT.NAME_NOT_SPLIT;
    if (error.code === 'STUDENT_NOT_EXPORTABLE')
      return 'This student is not active, so no transcript can be made.';
    if (error.code === 'PDF_UNAVAILABLE')
      return 'PDF is not available on this server right now. Choose Word instead.';
    if (error.code === 'PDF_BUSY') return 'Another PDF is being made; try again in a moment.';
    if (error.code === 'PDF_CONVERSION_FAILED')
      return 'The PDF could not be made from the Word file. Try again, or export Word instead.';
  }
  return errorMessage(error);
}

/**
 * "Export transcript": the check runs only once the dialog is open (opening the page starts
 * nothing). The file is fetched with the session and saved from a Blob; no token in any URL.
 */
export function ExportTranscriptButton({ student }: { student: Student }) {
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<TranscriptFormat>('DOCX');
  const [issueDate, setIssueDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const check = useFreshApi<StudentTranscriptCheck>(
    open ? `/admin/students/${student.id}/transcript/check` : null,
  );
  const c = check.data;
  const pdfAvailable = c?.pdfAvailable ?? false;
  const effectiveFormat: TranscriptFormat = format === 'PDF' && !pdfAvailable ? 'DOCX' : format;

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const { blob, filename } = await apiDownload(`/admin/students/${student.id}/transcript`, {
        ...json({ format: effectiveFormat, issueDate }),
        headers: { Accept: '*/*' },
      });
      saveBlob(blob, filename);
      setOpen(false);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        if (next) {
          setFormat('DOCX');
          setIssueDate(transcriptToday());
          setError(null);
        }
      }}
    >
      <DialogTrigger render={<Button variant="outline" />}>
        <FileDown aria-hidden />
        Export transcript
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Export transcript</DialogTitle>
          <DialogDescription>
            <span className="font-mono">{student.studentCode}</span>: all five terms, in the
            official layout. Nothing is saved on the server.
          </DialogDescription>
        </DialogHeader>
        {check.error ? (
          <ErrorState error={check.error} onRetry={() => check.refetch()} />
        ) : !c ? (
          <LoadingRows rows={3} label="Checking the transcript data" />
        ) : (
          <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
            {!c.exportable ? (
              <Alert variant="destructive">
                <AlertTitle>No transcript for this student</AlertTitle>
                <AlertDescription>
                  {c.skipReason
                    ? SKIP_REASON_TEXT[c.skipReason]
                    : 'This student cannot be exported.'}
                </AlertDescription>
              </Alert>
            ) : null}
            <ExportOptions
              format={effectiveFormat}
              onFormat={setFormat}
              issueDate={issueDate}
              onIssueDate={setIssueDate}
              pdfAvailable={pdfAvailable}
              disabled={busy || !c.exportable}
            />
            <TranscriptWarnings warnings={c.warnings} />
          </div>
        )}
        {error ? (
          <Alert variant="destructive" role="alert">
            <AlertTitle>The export did not finish</AlertTitle>
            <AlertDescription>{exportErrorText(error)}</AlertDescription>
          </Alert>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            onClick={run}
            disabled={busy || !c || !c.exportable || !isIsoDate(issueDate)}
            aria-busy={busy || undefined}
          >
            {busy ? <Spinner /> : <FileDown aria-hidden />}
            {busy
              ? effectiveFormat === 'PDF'
                ? 'Making the PDF…'
                : 'Making the file…'
              : `Export ${effectiveFormat === 'PDF' ? 'PDF' : 'Word'}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
