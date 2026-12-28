'use client';

import {
  FOLLOWUP_FILES_MAX,
  type FollowupCard,
  type FollowupDeletedFile,
  type FollowupFile,
  type FollowupFileStatus,
  type FollowupFileType,
} from '@ssrs/shared';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Download,
  FileText,
  Loader2,
  ShieldAlert,
  Undo2,
  XCircle,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { DeleteFileButton, PickFileButton } from '@/components/followup/file-buttons';
import { FILE_RULES } from '@/components/followup/text';
import {
  useDownloadFile,
  useFileUpload,
  useRestoreFile,
  type CardFilesQuery,
  type FileUpload,
} from '@/components/followup/use-card-files';
import { useCan } from '@/components/app/can';
import { Spinner } from '@/components/app/loading';
import { Section } from '@/components/app/page-header';
import { EmptyState, ErrorState, LoadingRows } from '@/components/app/states';
import { StatusPill } from '@/components/app/status';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';

const TYPES: Record<FollowupFileType, string> = {
  'image/jpeg': 'JPEG image',
  'image/png': 'PNG image',
  'application/pdf': 'PDF',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel',
};

const STATUSES: Record<
  FollowupFileStatus,
  { tone: 'success' | 'danger' | 'info'; icon: ReactNode; label: string }
> = {
  UPLOADING: {
    tone: 'info',
    icon: <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden />,
    label: 'Uploading',
  },
  SCANNING: { tone: 'info', icon: <Clock aria-hidden />, label: 'Checking for viruses' },
  CLEAN: { tone: 'success', icon: <CheckCircle2 aria-hidden />, label: 'Ready' },
  BLOCKED: {
    tone: 'danger',
    icon: <ShieldAlert aria-hidden />,
    label: 'Blocked: a virus was found',
  },
  FAILED: {
    tone: 'danger',
    icon: <XCircle aria-hidden />,
    label: 'Could not be stored or checked',
  },
};

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The running upload with its progress, or why the last one was refused. */
export function UploadStatus({ upload, className }: { upload: FileUpload; className?: string }) {
  if (upload.pending) {
    const sent = upload.percent >= 100;
    return (
      <div className={cn('space-y-2 text-sm', className)}>
        <p role="status" className="break-words">
          {sent ? 'Storing' : 'Uploading'} “{upload.fileName}”…
        </p>
        <Progress value={upload.percent} aria-label="Upload progress" />
      </div>
    );
  }
  if (!upload.error) return null;
  return (
    <Alert variant="destructive" className={className}>
      <AlertCircle aria-hidden />
      <AlertTitle>Not uploaded</AlertTitle>
      <AlertDescription>{upload.error}</AlertDescription>
    </Alert>
  );
}

/** The card's files. Nothing at all when the server has no file storage. */
export function CardFiles({ card, files }: { card: FollowupCard; files: CardFilesQuery }) {
  const canUpload = useCan('followup.files.upload') && !card.readOnly;
  const upload = useFileUpload(card.id, 'FILE');
  const { data, error, refetch } = files;

  if (!data) {
    return error ? (
      <Section title="Files">
        <ErrorState error={error} onRetry={() => refetch()} />
      </Section>
    ) : (
      <LoadingRows rows={2} label="Loading files" />
    );
  }
  if (!data.enabled) return null;

  const used = data.files.filter(
    (f) => f.kind === 'FILE' && f.status !== 'BLOCKED' && f.status !== 'FAILED',
  ).length;
  const full = used >= FOLLOWUP_FILES_MAX;
  return (
    <Section
      title="Files"
      description={
        canUpload ? (
          <>
            {FILE_RULES}. Each file is checked for viruses before it can be opened.
            {full ? ` This card has ${used} files: delete one before adding another.` : null}
          </>
        ) : undefined
      }
      actions={
        canUpload ? (
          <PickFileButton
            kind="FILE"
            label="Upload file"
            pending={upload.pending}
            disabled={full}
            onPick={(file) => upload.start(file)}
          />
        ) : undefined
      }
    >
      <UploadStatus upload={upload} />
      {error ? <ErrorState error={error} onRetry={() => refetch()} /> : null}
      {data.files.length === 0 ? (
        <EmptyState icon={<FileText className="size-8" />} title="No files yet" />
      ) : (
        <FileList label="Files">
          {data.files.map((f) => (
            <FileRow key={f.id} card={card} file={f} />
          ))}
        </FileList>
      )}
      {data.deleted.length > 0 ? (
        <details className="text-sm">
          <summary className="cursor-pointer rounded text-muted-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
            Deleted files ({data.deleted.length})
          </summary>
          <div className="mt-3">
            <FileList label="Deleted files">
              {data.deleted.map((f) => (
                <DeletedRow key={f.id} card={card} file={f} />
              ))}
            </FileList>
          </div>
        </details>
      ) : null}
    </Section>
  );
}

function FileList({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ul className="divide-y rounded-xl ring-1 ring-foreground/10" aria-label={label}>
      {children}
    </ul>
  );
}

function Row({
  file,
  children,
  actions,
}: {
  file: FollowupFile;
  children: ReactNode;
  actions: ReactNode;
}) {
  return (
    <li className="flex flex-col gap-2 px-3 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1">
        <p className="font-medium break-words">{file.name}</p>
        <p className="text-xs break-words text-muted-foreground">
          {file.kind === 'PHOTO' ? 'Photo, ' : null}
          {TYPES[file.contentType]} · {formatSize(file.sizeBytes)} · {file.uploadedBy.name} ·{' '}
          {formatDateTime(file.createdAt)}
        </p>
        {children}
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>
    </li>
  );
}

function FileRow({ card, file }: { card: FollowupCard; file: FollowupFile }) {
  const canDownload = useCan('followup.files.download');
  const canDelete = useCan('followup.files.delete') && !card.readOnly;
  const download = useDownloadFile(card.id, file);
  const status = STATUSES[file.status];
  const refused = file.status === 'BLOCKED' || file.status === 'FAILED';
  return (
    <Row
      file={file}
      actions={
        <>
          {canDownload && !refused ? (
            <Button
              variant="outline"
              size="sm"
              disabled={file.status !== 'CLEAN' || download.isPending}
              aria-busy={download.isPending || undefined}
              onClick={() => download.mutate()}
            >
              {download.isPending ? <Spinner /> : <Download aria-hidden />}
              <span>
                Download<span className="sr-only"> {file.name}</span>
              </span>
            </Button>
          ) : null}
          {canDelete ? <DeleteFileButton cardId={card.id} file={file} size="sm" /> : null}
        </>
      }
    >
      {/* Read out when a check finishes. */}
      <div aria-live="polite">
        <StatusPill tone={status.tone} icon={status.icon}>
          {status.label}
        </StatusPill>
      </div>
    </Row>
  );
}

function DeletedRow({ card, file }: { card: FollowupCard; file: FollowupDeletedFile }) {
  const canRestore = useCan('followup.files.delete') && !card.readOnly;
  const restore = useRestoreFile(card.id, file);
  return (
    <Row
      file={file}
      actions={
        canRestore ? (
          <Button
            variant="outline"
            size="sm"
            disabled={restore.isPending}
            aria-busy={restore.isPending || undefined}
            onClick={() => restore.mutate()}
          >
            {restore.isPending ? <Spinner /> : <Undo2 aria-hidden />}
            <span>
              Restore<span className="sr-only"> {file.name}</span>
            </span>
          </Button>
        ) : null
      }
    >
      <p className="text-xs break-words text-muted-foreground">
        Deleted by {file.deletedBy.name} · {formatDateTime(file.deletedAt)} · Can be restored until{' '}
        {formatDateTime(file.restorableUntil)}
      </p>
    </Row>
  );
}
