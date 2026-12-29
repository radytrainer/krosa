'use client';

import {
  Archive,
  ArchiveRestore,
  BookOpen,
  CalendarX,
  FileSpreadsheet,
  GraduationCap,
  Pencil,
  Plus,
  Users,
} from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { Can, useCan } from '@/components/app/can';
import { Confirm } from '@/components/app/confirm';
import { Field, fieldErrors, onSubmit } from '@/components/app/form';
import { PageHeader, Section } from '@/components/app/page-header';
import { GenerationStatusPill, StatusPill } from '@/components/app/status';
import { PageSkeleton, useLoading } from '@/components/app/loading';
import { ErrorState } from '@/components/app/states';
import { TermSheet } from '@/components/admin/term-sheet';
import { DeleteGenerationZone } from '@/components/admin/delete-generation';
import { GenerationCodeDialog } from '@/components/admin/generation-code-dialog';
import { GroupChatCard } from '@/components/admin/group-chat-card';
import { SyncPlanButton } from '@/components/admin/sync-confirm';
import { TermNoticeButton } from '@/components/admin/term-notice';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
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
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { apiFetch, errorCode } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { requestAutoDetect } from '@/lib/auto-detect';
import { json, useApi, useApiMutation, useFreshApi } from '@/lib/query';
import type {
  Generation,
  GenerationDetail,
  NoticeOutcome,
  Source,
  Term,
  TermDetail,
} from '@/lib/types';
import { cn } from '@/lib/utils';

/** The calendar day after a `YYYY-MM-DD` end date: the first day a generation is Graduated. */
function dayAfter(date: string): string {
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function DatesFields({
  start,
  end,
  errors,
  startRequired,
  startDisabled,
}: {
  start: string | null;
  end: string | null;
  errors: Record<string, string>;
  startRequired?: boolean;
  /** Read-only start date (a Graduated generation changes only its end date, name and batch). */
  startDisabled?: boolean;
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field
        label="Start date"
        required={startRequired && !startDisabled}
        hint={startDisabled ? 'Locked while the generation is graduated.' : undefined}
        error={errors.startDate}
      >
        {(p) => (
          <Input
            {...p}
            name="startDate"
            type="date"
            defaultValue={start ?? ''}
            disabled={startDisabled}
          />
        )}
      </Field>
      <Field label="End date" error={errors.endDate}>
        {(p) => <Input {...p} name="endDate" type="date" defaultValue={end ?? ''} />}
      </Field>
    </div>
  );
}

function rangeError(error: unknown): Record<string, string> {
  const errors = fieldErrors(error);
  if (errorCode(error) === 'INVALID_DATE_RANGE')
    errors.endDate = 'Must be on or after the start date.';
  if (errorCode(error) === 'GENERATION_GRADUATED')
    errors.startDate = 'The start date cannot change while the generation is graduated.';
  return errors;
}

function EditGenerationDialog({ generation }: { generation: GenerationDetail }) {
  const [open, setOpen] = useState(false);
  const graduated = generation.status === 'GRADUATED';
  const update = useApiMutation(
    (body: object) =>
      apiFetch<Generation>(`/admin/generations/${generation.id}`, json(body, 'PATCH')),
    {
      success: (g) =>
        graduated && g?.status === 'ACTIVE'
          ? 'Generation updated. It is active again and can be changed.'
          : !graduated && g?.status === 'GRADUATED'
            ? 'Generation updated. Its end date has passed, so it is now graduated and read-only.'
            : 'Generation updated.',
      invalidate: ['/admin/generations', '/admin/dashboard'],
      onSuccess: () => setOpen(false),
    },
  );
  const errors = rangeError(update.error);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={
          <Button
            variant="outline"
            disabled={generation.status === 'ARCHIVED'}
            title={
              generation.status === 'ARCHIVED'
                ? 'Activate the generation before editing it.'
                : undefined
            }
          />
        }
      >
        <Pencil aria-hidden />
        Edit
      </DialogTrigger>
      <DialogContent>
        <form
          className="space-y-4"
          onSubmit={onSubmit((d) =>
            update.mutate({
              name: String(d.get('name')).trim(),
              // Graduated: the start date is locked and not sent.
              ...(graduated ? {} : { startDate: String(d.get('startDate')) }),
              endDate: String(d.get('endDate')) || null,
              batchNumber: String(d.get('batchNumber') ?? '').trim()
                ? Number(String(d.get('batchNumber')).trim())
                : null,
            }),
          )}
        >
          <DialogHeader>
            <DialogTitle>Edit {generation.code}</DialogTitle>
            <DialogDescription>
              {graduated
                ? 'This generation has graduated. You can change its name, batch and end date. Move the end date to today or later to make it active again.'
                : 'To change the code, use Change code: it links the generation to its spreadsheets.'}
            </DialogDescription>
          </DialogHeader>
          <Field label="Name" required error={errors.name}>
            {(p) => <Input {...p} name="name" defaultValue={generation.name} maxLength={120} />}
          </Field>
          <DatesFields
            start={generation.startDate}
            end={generation.endDate}
            errors={errors}
            startRequired
            startDisabled={graduated}
          />
          <Field
            label="Batch"
            hint="Printed on transcripts, e.g. 19. Leave empty if unknown."
            error={errors.batchNumber}
          >
            {(p) => (
              <Input
                {...p}
                name="batchNumber"
                type="number"
                min={1}
                max={32767}
                step={1}
                inputMode="numeric"
                className="w-32"
                defaultValue={generation.batchNumber ?? ''}
              />
            )}
          </Field>
          <DialogFooter>
            <Button type="submit" disabled={update.isPending}>
              Save changes
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function EditTermDialog({
  term,
  disabled,
  generationId,
}: {
  term: Term;
  disabled: boolean;
  generationId: string;
}) {
  const [open, setOpen] = useState(false);
  const update = useApiMutation(
    (body: object) => apiFetch(`/admin/terms/${term.id}`, json(body, 'PATCH')),
    {
      success: `${term.name} updated.`,
      invalidate: [`/admin/generations/${generationId}`],
      onSuccess: () => setOpen(false),
    },
  );
  const errors = rangeError(update.error);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button variant="ghost" size="sm" disabled={disabled} />}>
        <Pencil aria-hidden />
        <span className="sr-only sm:not-sr-only">Edit</span>
        <span className="sr-only"> {term.name}</span>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <form
          className="space-y-4"
          onSubmit={onSubmit((d) =>
            update.mutate({
              name: String(d.get('name')).trim(),
              startDate: String(d.get('startDate')) || null,
              endDate: String(d.get('endDate')) || null,
            }),
          )}
        >
          <DialogHeader>
            <DialogTitle>Edit term {term.number}</DialogTitle>
            <DialogDescription>
              Students see the term name and dates on their results.
            </DialogDescription>
          </DialogHeader>
          <Field label="Name" required error={errors.name}>
            {(p) => <Input {...p} name="name" defaultValue={term.name} maxLength={80} />}
          </Field>
          <DatesFields start={term.startDate} end={term.endDate} errors={errors} />
          <DialogFooter>
            <Button type="submit" disabled={update.isPending}>
              Save term
            </Button>
          </DialogFooter>
        </form>
        <Can permission={['sheets.read', 'sheets.manage']}>
          <TermSheet term={term} />
        </Can>
      </DialogContent>
    </Dialog>
  );
}

const SOURCE_ERRORS: Record<string, string> = {
  INVALID_URL: 'This is not a valid URL.',
  UNSUPPORTED_HOST: 'Only docs.google.com spreadsheet links are supported.',
  NOT_A_SPREADSHEET_URL: 'This link is not a Google Sheets spreadsheet.',
  SOURCE_EXISTS: 'This spreadsheet is already connected.',
  SHEET_NOT_SHARED: 'The spreadsheet is not shared with the service account (Viewer access).',
  SHEET_NOT_FOUND: 'The spreadsheet does not exist or was deleted.',
};

function ConnectWorkbookDialog({
  generation,
  term,
}: {
  generation: GenerationDetail;
  term: TermDetail;
}) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const account = useApi<{ configured: boolean; email: string | null }>(
    open ? '/admin/sources/service-account' : null,
  );
  const add = useApiMutation(
    (body: { url: string; label: string }) =>
      apiFetch<Source>(`/admin/terms/${term.id}/sources`, json(body)),
    {
      success: (s) => `Connected "${s.label}". Reading its tabs…`,
      invalidate: [`/admin/generations/${generation.id}`],
      // Its tabs are read once, automatically, when its page opens.
      onSuccess: (s) => {
        requestAutoDetect(s.id);
        router.push(`/admin/sources/${s.id}`);
      },
    },
  );
  const errors = fieldErrors(add.error);
  const code = errorCode(add.error);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={<Button variant="outline" size="sm" disabled={generation.status !== 'ACTIVE'} />}
      >
        <Plus aria-hidden />
        Connect workbook
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <form
          className="space-y-4"
          onSubmit={onSubmit((d) =>
            add.mutate({ url: String(d.get('url')).trim(), label: String(d.get('label')).trim() }),
          )}
        >
          <DialogHeader>
            <DialogTitle>Connect the {term.name} workbook</DialogTitle>
            <DialogDescription>
              One workbook per term, one tab per subject, with the student list in the{' '}
              <code>ALL</code> tab. Its <code>_meta</code> tab must say{' '}
              <code>{generation.code}</code> and term {term.number}.
            </DialogDescription>
          </DialogHeader>
          {account.data ? (
            account.data.configured ? (
              <Alert>
                <FileSpreadsheet aria-hidden />
                <AlertTitle>Share the file first</AlertTitle>
                <AlertDescription>
                  Give <strong className="break-all">{account.data.email}</strong> Viewer access to
                  the spreadsheet.
                </AlertDescription>
              </Alert>
            ) : (
              <Alert variant="destructive">
                <AlertTitle>Google access is not configured</AlertTitle>
                <AlertDescription>
                  The server has no service-account key, so spreadsheets cannot be read yet.
                </AlertDescription>
              </Alert>
            )
          ) : null}
          <Field
            label="Spreadsheet URL"
            required
            error={errors.url ?? (code && SOURCE_ERRORS[code]) ?? null}
          >
            {(p) => (
              <Input
                {...p}
                name="url"
                type="url"
                placeholder="https://docs.google.com/spreadsheets/d/…"
                autoFocus
              />
            )}
          </Field>
          <Field
            label="Label"
            required
            hint="How the workbook appears in lists, e.g. “Term 1 scores”."
            error={errors.label}
          >
            {(p) => (
              <Input {...p} name="label" maxLength={120} defaultValue={`${term.name} scores`} />
            )}
          </Field>
          {add.error && code && !SOURCE_ERRORS[code] && !errors.url ? (
            <p className="text-sm text-destructive" role="alert">
              {add.error.message}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="submit" disabled={add.isPending}>
              {add.isPending ? 'Checking the file…' : 'Connect'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ReleaseButton({
  term,
  disabled,
  groupActive,
}: {
  term: TermDetail;
  disabled: boolean;
  groupActive: boolean;
}) {
  const released = term.subjects > 0 && term.visibleSubjects === term.subjects;
  const [notify, setNotify] = useState(true);
  const notifyId = useId();
  // Hide notice: offered only when hiding a fully released term (the Hide button
  // shows only then) to an active group; unticked by default.
  const [hideNotify, setHideNotify] = useState(false);
  const hideNotifyId = useId();
  const release = useApiMutation(
    (body: { visible: boolean; notifyGroup?: boolean }) =>
      apiFetch<{ visible: boolean; notice?: NoticeOutcome }>(
        `/admin/terms/${term.id}/release`,
        json(body),
      ),
    {
      success: (r) =>
        !r.visible
          ? r.notice === 'QUEUED'
            ? `${term.name} hidden from students. Notice queued.`
            : r.notice === 'NOT_SENT'
              ? `${term.name} hidden from students. The group notice was not sent (one was sent in the last 10 minutes, or the group is off).`
              : `${term.name} hidden from students.`
          : r.notice === 'QUEUED'
            ? `${term.name} released to students. Notice queued.`
            : r.notice === 'NOT_SENT'
              ? `${term.name} released to students. The group notice was not sent (one notice per term per hour, and only to an active group).`
              : `${term.name} released to students.`,
      invalidate: ['/admin/generations', '/admin/dashboard'],
    },
  );
  if (term.subjects === 0) return null;
  // Shown only when this release makes the whole term released (plan N2).
  const offerNotice = groupActive && !released;
  return released ? (
    <Confirm
      trigger={
        <Button variant="outline" size="sm" disabled={disabled}>
          Hide scores
        </Button>
      }
      title={`Hide ${term.name} from students?`}
      description="Students stop seeing the scores of this term until you release it again. Nothing is deleted."
      confirmLabel="Hide scores"
      // Unticked by default every time the dialog opens.
      onOpenChange={(open) => {
        if (open) setHideNotify(false);
      }}
      onConfirm={() =>
        release.mutateAsync(
          groupActive ? { visible: false, notifyGroup: hideNotify } : { visible: false },
        )
      }
    >
      {groupActive ? (
        <div className="flex items-start gap-2 text-left" data-slot="notify-group">
          <Checkbox
            id={hideNotifyId}
            checked={hideNotify}
            disabled={release.isPending}
            onCheckedChange={(value) => setHideNotify(value === true)}
          />
          <div className="grid gap-1">
            <Label htmlFor={hideNotifyId} className="font-normal">
              Notify the Telegram group
            </Label>
            <p className="text-xs text-muted-foreground">
              A short notice that {term.name} results are temporarily unavailable, without names or
              marks. At most one per term every 10 minutes.
            </p>
          </div>
        </div>
      ) : null}
    </Confirm>
  ) : (
    <Confirm
      trigger={
        <Button size="sm" disabled={disabled}>
          Release scores
        </Button>
      }
      title={`Release ${term.name} to students?`}
      description={`Students will see their scores for all ${term.subjects} subjects of this term.`}
      confirmLabel="Release scores"
      // Ticked by default every time the dialog opens.
      onOpenChange={(open) => {
        if (open) setNotify(true);
      }}
      onConfirm={() =>
        release.mutateAsync(
          offerNotice ? { visible: true, notifyGroup: notify } : { visible: true },
        )
      }
    >
      {offerNotice ? (
        <div className="flex items-start gap-2 text-left" data-slot="notify-group">
          <Checkbox
            id={notifyId}
            checked={notify}
            disabled={release.isPending}
            onCheckedChange={(value) => setNotify(value === true)}
          />
          <div className="grid gap-1">
            <Label htmlFor={notifyId} className="font-normal">
              Notify the Telegram group
            </Label>
            <p className="text-xs text-muted-foreground">
              A short notice that {term.name} results are available, without names or marks.
            </p>
          </div>
        </div>
      ) : null}
    </Confirm>
  );
}

export default function GenerationDetailPage() {
  const { id } = useParams<{ id: string }>();
  const canManage = useCan('generations.manage');
  /** Without it: no sources request, no workbook columns and no link to a sheet's page. */
  const canReadSheets = useCan('sheets.read');
  const {
    data: g,
    error,
    isPending,
    refetch,
  } = useApi<GenerationDetail>(`/admin/generations/${id}`);
  // Fresh on every visit: a sync may have promoted a waiting sheet since it was last shown.
  const sources = useFreshApi<Source[]>(canReadSheets ? `/admin/generations/${id}/sources` : null);
  const setStatus = useApiMutation(
    (action: 'archive' | 'activate') =>
      apiFetch<Generation | null>(`/admin/generations/${id}/${action}`, { method: 'POST' }),
    {
      success: (r) =>
        r?.status === 'GRADUATED'
          ? 'Generation activated. Its end date has passed, so it is graduated and read-only.'
          : r?.status === 'ARCHIVED'
            ? 'Generation archived.'
            : 'Generation status updated.',
      invalidate: ['/admin/generations', '/admin/dashboard'],
    },
  );

  const loading = useLoading(isPending);

  if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
  if (loading || isPending) return <PageSkeleton summary columns={5} />;
  const archived = g.status === 'ARCHIVED';
  const graduated = g.status === 'GRADUATED';
  /** Graduated and Archived generations are read-only: no syncs, releases or sheet changes. */
  const readOnly = g.status !== 'ACTIVE';
  const activeSources = sources.data?.filter((s) => s.status === 'ACTIVE').length ?? 0;

  return (
    <>
      <PageHeader
        back={{ href: '/admin/generations', label: 'Generations' }}
        title={
          <span className="flex flex-wrap items-center gap-2">
            {g.name}
            <GenerationStatusPill status={g.status} />
          </span>
        }
        description={
          <>
            <span className="font-mono">{g.code}</span> · {formatDate(g.startDate)} –{' '}
            {g.endDate ? formatDate(g.endDate) : 'ongoing'}
            {' · '}
            {g.endDate
              ? `Academic period ${g.startDate.slice(0, 4)} - ${g.endDate.slice(0, 4)}`
              : canManage
                ? 'Academic period: set an end date for transcripts'
                : 'Academic period not set'}
            {' · '}
            {g.batchNumber ? `Batch ${g.batchNumber}` : 'Batch not set'}
          </>
        }
        actions={
          <>
            <Can permission="generations.manage">
              <EditGenerationDialog generation={g} />
              <GenerationCodeDialog generation={g} />
              {archived ? (
                <Button
                  variant="outline"
                  onClick={() => setStatus.mutate('activate')}
                  disabled={setStatus.isPending}
                >
                  <ArchiveRestore aria-hidden />
                  Activate
                </Button>
              ) : (
                <Confirm
                  trigger={
                    <Button variant="outline">
                      <Archive aria-hidden />
                      Archive
                    </Button>
                  }
                  title={`Archive ${g.code}?`}
                  description="Terms and workbooks become read-only and syncs are refused. Students keep seeing their results. You can activate it again later."
                  confirmLabel="Archive generation"
                  onConfirm={() => setStatus.mutateAsync('archive')}
                />
              )}
            </Can>
            <Can permission={['sync.read', 'sync.run']}>
              <SyncPlanButton
                target={{ scope: 'GENERATION', generationId: g.id }}
                disabled={readOnly || activeSources === 0}
                label="Sync all workbooks"
              />
            </Can>
          </>
        }
      />

      {archived ? (
        <Alert className="mb-6">
          <Archive aria-hidden />
          <AlertTitle>This generation is archived</AlertTitle>
          <AlertDescription>
            Configuration is read-only and syncs are refused until it is activated.
          </AlertDescription>
        </Alert>
      ) : null}

      {graduated && g.endDate ? (
        <Alert className="mb-6" data-slot="graduated-banner">
          <GraduationCap aria-hidden />
          <AlertTitle>Graduated on {formatDate(dayAfter(g.endDate))}</AlertTitle>
          <AlertDescription>
            {canManage ? 'Read-only: move the end date forward to make changes.' : 'Read-only.'}{' '}
            Syncing, releasing scores and sheet changes are turned off. Students keep seeing their
            released results, and transcripts can still be exported.
          </AlertDescription>
        </Alert>
      ) : null}

      {g.endDateMissing && !archived && canManage ? (
        <Alert className="mb-6" data-slot="end-date-missing">
          <CalendarX aria-hidden />
          <AlertTitle>Set an end date</AlertTitle>
          <AlertDescription>
            Without an end date this generation never becomes Graduated, and transcripts show no
            academic period. Set it with Edit.
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="space-y-8">
        <div className={cn('grid gap-4', canReadSheets ? 'sm:grid-cols-3' : 'sm:grid-cols-2')}>
          {[
            {
              label: 'Students',
              value: g.counts.students,
              href: `/admin/students?generationId=${g.id}`,
              icon: Users,
            },
            {
              label: 'Subjects',
              value: g.counts.offerings,
              href: '#terms',
              icon: BookOpen,
            },
            ...(canReadSheets
              ? [
                  {
                    label: 'Workbooks',
                    value: g.counts.sources,
                    href: '#terms',
                    icon: FileSpreadsheet,
                  },
                ]
              : []),
          ].map((s) => (
            <Link
              key={s.label}
              href={s.href}
              className="rounded-xl focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <Card className="transition-colors hover:bg-muted/40">
                <CardHeader>
                  <CardDescription className="flex items-center gap-2">
                    <s.icon className="size-4" aria-hidden />
                    {s.label}
                  </CardDescription>
                  <CardTitle className="text-2xl tabular-nums">{s.value}</CardTitle>
                </CardHeader>
              </Card>
            </Link>
          ))}
        </div>

        <div id="terms" className="scroll-mt-20">
          <Section
            title="Terms"
            description={
              canReadSheets
                ? 'Connect one workbook per term, confirm its tabs and sync. Scores stay hidden from students until you release the term.'
                : 'Scores stay hidden from students until the term is released.'
            }
          >
            {sources.error ? (
              <ErrorState error={sources.error} onRetry={() => sources.refetch()} />
            ) : null}
            <div className="overflow-x-auto rounded-xl ring-1 ring-foreground/10">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-12">#</TableHead>
                    <TableHead>Name</TableHead>
                    {canReadSheets ? (
                      <>
                        <TableHead>Workbook</TableHead>
                        <TableHead className="whitespace-nowrap">Last sync</TableHead>
                      </>
                    ) : null}
                    <TableHead>Scores</TableHead>
                    <TableHead className="text-right">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {g.terms.map((t) => {
                    const own = sources.data?.filter((s) => s.term.id === t.id);
                    const source = own?.find((s) => s.status === 'ACTIVE');
                    const pending = own?.find((s) => s.status === 'PENDING');
                    return (
                      <TableRow key={t.id}>
                        <TableCell className="tabular-nums">{t.number}</TableCell>
                        <TableCell className="font-medium">
                          {t.name}
                          <span className="block text-xs font-normal text-muted-foreground">
                            {t.startDate || t.endDate
                              ? `${formatDate(t.startDate)} – ${formatDate(t.endDate)}`
                              : 'No dates'}
                          </span>
                        </TableCell>
                        {canReadSheets ? (
                          <>
                            <TableCell>
                              {!own && !sources.error ? (
                                <span className="loading-delayed block" aria-hidden>
                                  <Skeleton className="h-4 w-32" />
                                </span>
                              ) : source ? (
                                <Link
                                  href={`/admin/sources/${source.id}`}
                                  className="hover:underline"
                                >
                                  {source.label}
                                </Link>
                              ) : !own || pending ? null : own.some((s) => s.lastSyncedAt) ? (
                                <span className="text-muted-foreground">
                                  No sheet connected
                                  <span className="block text-xs">
                                    Scores stay. Connect a new sheet from Edit.
                                  </span>
                                </span>
                              ) : (
                                <Can
                                  permission="sheets.manage"
                                  fallback={
                                    <span className="text-muted-foreground">
                                      No sheet connected
                                    </span>
                                  }
                                >
                                  <ConnectWorkbookDialog generation={g} term={t} />
                                </Can>
                              )}
                              {pending ? (
                                <Link
                                  href={`/admin/sources/${pending.id}`}
                                  className="mt-1 block hover:underline"
                                >
                                  <StatusPill tone="warning">
                                    New sheet connected, not synced yet
                                  </StatusPill>
                                  <span className="block text-xs text-muted-foreground">
                                    {pending.label}
                                  </span>
                                </Link>
                              ) : null}
                            </TableCell>
                            <TableCell className="whitespace-nowrap">
                              {!own && !sources.error ? (
                                <span className="loading-delayed block" aria-hidden>
                                  <Skeleton className="h-4 w-24" />
                                </span>
                              ) : source ? (
                                <Link
                                  href={`/admin/sources/${source.id}`}
                                  className="text-xs text-muted-foreground hover:underline"
                                >
                                  Last sync {formatDateTime(source.lastSyncedAt)}
                                </Link>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </TableCell>
                          </>
                        ) : null}
                        <TableCell>
                          {t.subjects === 0 ? (
                            <span className="text-muted-foreground">Not synced</span>
                          ) : (
                            <StatusPill tone={t.visibleSubjects ? 'success' : 'neutral'}>
                              {t.visibleSubjects === t.subjects
                                ? 'Released'
                                : t.visibleSubjects
                                  ? `${t.visibleSubjects} of ${t.subjects} released`
                                  : 'Hidden'}
                            </StatusPill>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <span className="inline-flex items-center gap-2 whitespace-nowrap">
                            <Link
                              href={`/admin/terms/${t.id}`}
                              className="text-sm font-medium whitespace-nowrap underline-offset-4 hover:underline"
                            >
                              Classes and students
                            </Link>
                            {g.groupActive && t.subjects > 0 && t.visibleSubjects === t.subjects ? (
                              <Can permission="notices.manage">
                                <TermNoticeButton
                                  term={t}
                                  generationId={g.id}
                                  generationName={g.name}
                                  disabled={readOnly}
                                />
                              </Can>
                            ) : null}
                            <Can permission="scores.release">
                              <ReleaseButton
                                term={t}
                                disabled={readOnly}
                                groupActive={g.groupActive === true}
                              />
                            </Can>
                            <Can permission="generations.manage">
                              <EditTermDialog term={t} disabled={readOnly} generationId={g.id} />
                            </Can>
                          </span>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </Section>
        </div>

        <Can permission="notices.manage">
          <GroupChatCard generationId={g.id} generationName={g.name} readOnly={readOnly} />
        </Can>

        <Can permission="generations.delete">
          <DeleteGenerationZone generation={g} />
        </Can>
      </div>
    </>
  );
}
