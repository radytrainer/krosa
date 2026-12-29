'use client';

import {
  FOLLOWUP_FILES_MAX,
  type FollowupCard,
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
  Trash2,
  XCircle,
} from 'lucide-react';
import { useRef, type ReactNode } from 'react';
import { ActionMenu, DeleteFileDialog, PickFileButton } from '@/components/followup/file-buttons';
import { FILE_RULES } from '@/components/followup/text';
import {
  useDownloadFile,
  useFileUpload,
  useFocusAfterDelete,
  type CardFilesQuery,
  type FileUpload,
} from '@/components/followup/use-card-files';
import { useCan } from '@/components/app/can';
import { Section } from '@/components/app/page-header';
import { EmptyState, ErrorState, LoadingRows } from '@/components/app/states';
import { StatusPill } from '@/components/app/status';
import { useVisitState } from '@/components/app/use-visit-state';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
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
  const heading = useRef<HTMLSpanElement>(null);
  const onDeleted = useFocusAfterDelete(data?.files, heading);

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
      title={
        <span
          ref={heading}
          tabIndex={-1}
          className="rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          Files
        </span>
      }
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
        <ul className="divide-y rounded-xl ring-1 ring-foreground/10" aria-label="Files">
          {data.files.map((f) => (
            <FileRow key={f.id} card={card} file={f} onDeleted={onDeleted} />
          ))}
        </ul>
      )}
    </Section>
  );
}

function FileRow({
  card,
  file,
  onDeleted,
}: {
  card: FollowupCard;
  file: FollowupFile;
  onDeleted(id: string): void;
}) {
  const status = STATUSES[file.status];
  return (
    <li className="flex items-start justify-between gap-2 px-3 py-2.5 text-sm">
      <div className="min-w-0 space-y-1">
        <p className="font-medium break-words">{file.name}</p>
        <p className="text-xs break-words text-muted-foreground">
          {file.kind === 'PHOTO' ? 'Photo, ' : null}
          {TYPES[file.contentType]} · {formatSize(file.sizeBytes)} · {file.uploadedBy.name} ·{' '}
          {formatDateTime(file.createdAt)}
        </p>
        {/* Read out when a check finishes. */}
        <div aria-live="polite">
          <StatusPill tone={status.tone} icon={status.icon}>
            {status.label}
          </StatusPill>
        </div>
      </div>
      <FileMenu card={card} file={file} onDeleted={onDeleted} />
    </li>
  );
}

/** What the user may do with the file as it is now; nothing at all when that is nothing. */
function FileMenu({
  card,
  file,
  onDeleted,
}: {
  card: FollowupCard;
  file: FollowupFile;
  onDeleted(id: string): void;
}) {
  const canDownload = useCan('followup.files.download') && file.status === 'CLEAN';
  const canDelete =
    useCan('followup.files.delete') && !card.readOnly && file.status !== 'UPLOADING';
  const download = useDownloadFile(card.id, file);
  const [deleting, setDeleting] = useVisitState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (!canDownload && !canDelete) return null;
  return (
    <>
      <ActionMenu ref={button} label={`Actions for ${file.name}`} busy={download.isPending}>
        {canDownload ? (
          <DropdownMenuItem disabled={download.isPending} onClick={() => download.mutate()}>
            <Download aria-hidden />
            Download
          </DropdownMenuItem>
        ) : null}
        {canDelete ? (
          <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}>
            <Trash2 aria-hidden />
            Delete
          </DropdownMenuItem>
        ) : null}
      </ActionMenu>
      <DeleteFileDialog
        cardId={card.id}
        file={file}
        open={deleting}
        onOpenChange={setDeleting}
        finalFocus={button}
        onDeleted={onDeleted}
      />
    </>
  );
}
