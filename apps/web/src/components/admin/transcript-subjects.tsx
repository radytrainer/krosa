'use client';

import { Copy, Save } from 'lucide-react';
import { useState } from 'react';
import { CATEGORY_LABEL } from '@/components/admin/transcripts';
import { useCan } from '@/components/app/can';
import { Confirm } from '@/components/app/confirm';
import { NativeSelect } from '@/components/app/form';
import { Section } from '@/components/app/page-header';
import { Spinner } from '@/components/app/loading';
import { EmptyState, ErrorState, LoadingRows } from '@/components/app/states';
import { StatusPill } from '@/components/app/status';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { apiFetch } from '@/lib/api';
import { plural, trimDecimal } from '@/lib/format';
import { json, useApi, useApiMutation } from '@/lib/query';
import type {
  OfferingTranscriptBody,
  TranscriptCategory,
  TranscriptSubjectView,
} from '@/lib/types';

const TITLE_MAX = 200;
/** Credits: up to 3 digits, up to 2 decimals (e.g. `3`, `1.5`). */
const CREDITS = /^\d{1,3}(\.\d{1,2})?$/;
const CATEGORIES: TranscriptCategory[] = ['IT_TRAINING', 'GENERAL_TRAINING', 'NONE'];

/** What "Copy from previous generation" would fill: blanks with a suggestion only. */
export function copyCounts(rows: TranscriptSubjectView[]) {
  let titles = 0;
  let credits = 0;
  let categories = 0;
  for (const r of rows) {
    if (!r.suggestion) continue;
    if (!r.transcriptTitle && r.suggestion.transcriptTitle) titles++;
    if (!r.creditsConfirmed && r.suggestion.credits !== null) credits++;
    if (r.category === null && r.suggestion.category !== null) categories++;
  }
  return { titles, credits, categories, total: titles + credits + categories };
}

function SubjectRow({ row, invalidate }: { row: TranscriptSubjectView; invalidate: string[] }) {
  const canEdit = useCan('transcripts.manage');
  const [title, setTitle] = useState(row.transcriptTitle ?? '');
  const [credits, setCredits] = useState(trimDecimal(row.credits));
  const [category, setCategory] = useState<TranscriptCategory | ''>(row.category ?? '');
  const save = useApiMutation(
    (body: OfferingTranscriptBody) =>
      apiFetch(`/admin/offerings/${row.offeringId}/transcript`, json(body, 'PATCH')),
    { success: 'Transcript details saved.', invalidate },
  );

  const t = title.trim();
  const titleError = t.length > TITLE_MAX ? `At most ${TITLE_MAX} characters.` : null;
  const creditsError = CREDITS.test(credits.trim()) ? null : 'A number, e.g. 3 or 1.5.';
  const body: OfferingTranscriptBody = {};
  if (t !== (row.transcriptTitle ?? '')) body.transcriptTitle = t || null;
  // Saving credits confirms them, so unconfirmed credits are sent even when unchanged.
  if (credits.trim() !== trimDecimal(row.credits) || !row.creditsConfirmed)
    body.credits = credits.trim();
  if (category && category !== row.category) body.category = category;
  const changed = Object.keys(body).length > 0;
  const invalid = Boolean(titleError || creditsError);
  const s = row.suggestion;
  const id = `tr-${row.offeringId}`;

  const missing = [
    !row.transcriptTitle ? 'Title missing' : null,
    !row.creditsConfirmed ? 'Credits not confirmed' : null,
    row.category === null ? 'Category not set' : null,
  ].filter((m): m is string => m !== null);

  return (
    <TableRow className="align-top">
      <TableCell className="min-w-40 whitespace-normal">
        <span className="font-mono text-xs">{row.courseCode}</span>
        <span className="block break-words">{row.sheetTitle}</span>
        <span className="mt-1 flex flex-wrap gap-1">
          {missing.length === 0 ? (
            <StatusPill tone="success">Complete</StatusPill>
          ) : (
            missing.map((m) => (
              <StatusPill key={m} tone="warning">
                {m}
              </StatusPill>
            ))
          )}
        </span>
      </TableCell>
      <TableCell className="min-w-56 whitespace-normal">
        <label htmlFor={`${id}-title`} className="sr-only">
          Official title of {row.courseCode}
        </label>
        <Input
          id={`${id}-title`}
          value={title}
          placeholder={row.sheetTitle}
          maxLength={TITLE_MAX + 50}
          aria-invalid={titleError ? true : undefined}
          aria-describedby={titleError || s?.transcriptTitle ? `${id}-title-note` : undefined}
          onChange={(e) => setTitle(e.target.value)}
        />
        {titleError ? (
          <p id={`${id}-title-note`} className="mt-1 text-xs text-destructive">
            {titleError}
          </p>
        ) : s?.transcriptTitle && !row.transcriptTitle ? (
          <p id={`${id}-title-note`} className="mt-1 text-xs break-words text-muted-foreground">
            Previous generation: {s.transcriptTitle}
          </p>
        ) : null}
      </TableCell>
      <TableCell className="w-28 whitespace-normal">
        <label htmlFor={`${id}-credits`} className="sr-only">
          Credits of {row.courseCode}
        </label>
        <Input
          id={`${id}-credits`}
          value={credits}
          inputMode="decimal"
          className="w-20"
          aria-invalid={creditsError ? true : undefined}
          aria-describedby={`${id}-credits-note`}
          onChange={(e) => setCredits(e.target.value)}
        />
        <p
          id={`${id}-credits-note`}
          className={`mt-1 text-xs ${creditsError ? 'text-destructive' : 'text-muted-foreground'}`}
        >
          {creditsError ??
            (row.creditsConfirmed
              ? 'Confirmed'
              : s?.credits
                ? `Previous: ${trimDecimal(s.credits)}`
                : 'Save to confirm')}
        </p>
      </TableCell>
      <TableCell className="w-44 whitespace-normal">
        <NativeSelect
          aria-label={`Category of ${row.courseCode}`}
          value={category}
          aria-describedby={s?.category && row.category === null ? `${id}-cat-note` : undefined}
          onChange={(e) => setCategory(e.target.value as TranscriptCategory | '')}
        >
          <option value="" disabled>
            Not set
          </option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {CATEGORY_LABEL[c]}
            </option>
          ))}
        </NativeSelect>
        {s?.category && row.category === null ? (
          <p id={`${id}-cat-note`} className="mt-1 text-xs text-muted-foreground">
            Previous: {CATEGORY_LABEL[s.category]}
          </p>
        ) : null}
      </TableCell>
      <TableCell className="text-right">
        {canEdit ? (
          <Button
            size="sm"
            variant={changed ? 'default' : 'outline'}
            disabled={!changed || invalid || save.isPending}
            aria-busy={save.isPending || undefined}
            aria-label={`Save transcript details of ${row.courseCode}`}
            onClick={() => save.mutate(body)}
          >
            {save.isPending ? <Spinner /> : <Save aria-hidden />}
            Save
          </Button>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

/** Term page section: official title, credits and category of each subject for transcripts. */
export function TranscriptSubjects({ termId }: { termId: string }) {
  const canEdit = useCan('transcripts.manage');
  const path = `/admin/terms/${termId}/transcript-subjects`;
  const subjects = useApi<TranscriptSubjectView[]>(path);
  const invalidate = [path];
  const copy = useApiMutation(() => apiFetch(`${path}/copy-previous`, { method: 'POST' }), {
    success: 'Copied from the previous generation.',
    invalidate,
  });
  const rows = subjects.data ?? [];
  const counts = copyCounts(rows);
  const missing = rows.filter(
    (r) => !r.transcriptTitle || !r.creditsConfirmed || r.category === null,
  ).length;

  return (
    <Section
      title="Transcript details"
      description="How each subject is printed on transcripts. Blank official title: the sheet title is used. Credits count once saved here."
      actions={
        canEdit ? (
          <Confirm
            trigger={
              <Button variant="outline" disabled={!subjects.data || counts.total === 0}>
                <Copy aria-hidden />
                Copy from previous generation
              </Button>
            }
            title="Fill blanks from the previous generation?"
            description="Only empty fields are filled, from the same subject in the same term of the previous generation. Nothing already set is changed."
            confirmLabel={`Fill ${plural(counts.total, 'field')}`}
            confirmDisabled={counts.total === 0}
            onConfirm={() => copy.mutateAsync(undefined)}
          >
            <ul className="list-inside list-disc text-sm">
              <li>Official titles: {counts.titles}</li>
              <li>Credits (confirmed): {counts.credits}</li>
              <li>Categories: {counts.categories}</li>
            </ul>
          </Confirm>
        ) : null
      }
    >
      {subjects.error ? (
        <ErrorState error={subjects.error} onRetry={() => subjects.refetch()} />
      ) : !subjects.data ? (
        <LoadingRows rows={4} label="Loading transcript details" />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No subjects in this term"
          description="Subjects appear here after the term's workbook is synced."
        />
      ) : (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {missing === 0
              ? 'Every subject is complete.'
              : `${plural(missing, 'subject')} with missing details.`}
          </p>
          <div className="overflow-x-auto rounded-xl ring-1 ring-foreground/10">
            <Table aria-label="Transcript details">
              <TableHeader>
                <TableRow>
                  <TableHead>Subject</TableHead>
                  <TableHead>Official title</TableHead>
                  <TableHead>Credits</TableHead>
                  <TableHead>Category</TableHead>
                  <TableHead className="text-right">
                    <span className="sr-only">Save</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <SubjectRow key={JSON.stringify(r)} row={r} invalidate={invalidate} />
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
    </Section>
  );
}
