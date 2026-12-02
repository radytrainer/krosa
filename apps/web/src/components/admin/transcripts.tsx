'use client';

import { isIsoDate } from '@ssrs/shared';
import { TriangleAlert } from 'lucide-react';
import { PagedTable } from '@/components/admin/paged-issues';
import { Field } from '@/components/app/form';
import { Input } from '@/components/ui/input';
import type {
  StudyStatus,
  TranscriptCategory,
  TranscriptFormat,
  TranscriptSkipReason,
  TranscriptWarning,
  TranscriptWarningCode,
} from '@/lib/types';

export const CATEGORY_LABEL: Record<TranscriptCategory, string> = {
  IT_TRAINING: 'IT Training',
  GENERAL_TRAINING: 'General Training',
  NONE: 'None',
};

export const STUDY_STATUS_LABEL: Record<StudyStatus, string> = {
  ACTIVE: 'Active',
  WITHDRAWN: 'Withdrawn',
  DROPPED_OUT: 'Dropped out',
};

export const SKIP_REASON_LABEL: Record<TranscriptSkipReason, string> = {
  WITHDRAWN: 'Withdrawn',
  DROPPED_OUT: 'Dropped out',
  NAME_NOT_SPLIT: 'First or last name missing',
};

/** Why one student gets no transcript, in a sentence. */
export const SKIP_REASON_TEXT: Record<TranscriptSkipReason, string> = {
  WITHDRAWN: 'This student is marked as withdrawn. Only active students get a transcript.',
  DROPPED_OUT: 'This student is marked as dropped out. Only active students get a transcript.',
  NAME_NOT_SPLIT:
    'The first or last name is missing. Use "Edit name" to set both, then export again.',
};

const WARNING_TEXT: Record<TranscriptWarningCode, string> = {
  TITLE_MISSING: 'Official title not set: the sheet title is used.',
  CREDITS_UNCONFIRMED: 'Credits not confirmed.',
  CATEGORY_MISSING: 'Category not set: the category cell stays blank.',
  BATCH_MISSING: 'Batch number not set on the generation: left blank.',
  END_DATE_MISSING: 'The generation has no end date: the academic period ends blank.',
  GENERATION_YEAR_MISSING: 'No single year in the generation code: Generation left blank.',
  GENERATION_YEAR_MISMATCH: "The generation code's year differs from the end date's year.",
  GRADE_SCALE_UNCONFIRMED: 'No confirmed grade scale: grades are left blank.',
  SIGNER_MISSING: 'Signer name or title not set in Transcript settings.',
  SIGNATURE_MISSING: 'No signature image in Transcript settings: printed without one.',
};

export function warningText(w: TranscriptWarning): string {
  return WARNING_TEXT[w.code] ?? w.code;
}

/** Warnings as a table, 5 per page when there are more. Text only, never HTML. */
export function TranscriptWarnings({ warnings }: { warnings: TranscriptWarning[] }) {
  if (warnings.length === 0) {
    return <p className="text-sm text-muted-foreground">No missing data.</p>;
  }
  return (
    <div className="space-y-2">
      <p className="flex items-center gap-1.5 text-sm font-medium">
        <TriangleAlert className="size-4 text-warning" aria-hidden />
        Missing data (the export still works)
      </p>
      <PagedTable
        label="Transcript warnings"
        rows={warnings}
        rowKey={(w, i) => `${w.code}:${w.offering?.id ?? ''}:${i}`}
        noun={['warning', 'warnings']}
        columns={[
          {
            header: 'Where',
            cell: (w) =>
              w.offering ? (
                <span className="break-words">
                  Term {w.offering.termNumber} · {w.offering.title}
                </span>
              ) : (
                'Whole transcript'
              ),
          },
          { header: 'Problem', cell: (w) => warningText(w) },
        ]}
      />
    </div>
  );
}

/** Word / PDF choice and the issue date, shared by both export dialogs. */
export function ExportOptions({
  format,
  onFormat,
  issueDate,
  onIssueDate,
  pdfAvailable,
  disabled,
}: {
  format: TranscriptFormat;
  onFormat(format: TranscriptFormat): void;
  issueDate: string;
  onIssueDate(date: string): void;
  pdfAvailable: boolean;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-4">
      <fieldset className="space-y-2" disabled={disabled}>
        <legend className="text-sm font-medium">Format</legend>
        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="transcript-format"
              value="DOCX"
              checked={format === 'DOCX'}
              onChange={() => onFormat('DOCX')}
              className="size-4 accent-primary"
            />
            Word (.docx)
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="transcript-format"
              value="PDF"
              checked={format === 'PDF'}
              disabled={!pdfAvailable}
              onChange={() => onFormat('PDF')}
              className="size-4 accent-primary"
              aria-describedby={pdfAvailable ? undefined : 'transcript-pdf-note'}
            />
            PDF
          </label>
        </div>
        {pdfAvailable ? null : (
          <p id="transcript-pdf-note" className="text-xs text-muted-foreground">
            PDF is not available on this server right now (the converter is not installed or did not
            start). Word works.
          </p>
        )}
      </fieldset>
      <Field
        label="Issue date"
        required
        hint="Printed after the place, for example “01 December 2026”."
        error={
          issueDate && !isIsoDate(issueDate)
            ? 'Enter a valid date.'
            : !issueDate
              ? 'Required.'
              : null
        }
      >
        {(p) => (
          <Input
            {...p}
            type="date"
            value={issueDate}
            disabled={disabled}
            onChange={(e) => onIssueDate(e.target.value)}
            className="w-48"
          />
        )}
      </Field>
    </div>
  );
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
