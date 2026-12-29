'use client';

import type { FollowupCardSummary, FollowupDoc, FollowupTutor } from '@ssrs/shared';
import { MessageSquare, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { StatusPill } from '@/components/app/status';
import { BoardPhoto } from '@/components/followup/card-photo';
import { BoardLabels } from '@/components/followup/label-chips';
import { ReasonText } from '@/components/followup/reason-text';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover';
import { formatDateTime, plural } from '@/lib/format';

/**
 * A student on the board. Every card has the same size whatever it holds: each part below has a
 * fixed height, kept when it is empty, and what does not fit opens or slides.
 */
export function BoardCard({
  card,
  className,
}: {
  card: FollowupCardSummary;
  /** The student's class, where the column does not say it. */
  className: string | null;
}) {
  const { student } = card;
  return (
    <li className="space-y-2 rounded-lg bg-card p-3 text-sm ring-1 ring-foreground/10">
      <div className="flex h-20 items-start gap-3">
        <BoardPhoto photoId={card.photoId} name={student.fullName} />
        <div className="min-w-0">
          <Link
            href={`/admin/followup/cards/${card.id}`}
            title={student.fullName}
            className="line-clamp-2 leading-6 font-medium wrap-anywhere hover:underline"
          >
            {student.fullName}
          </Link>
          <p className="line-clamp-2 text-xs text-muted-foreground">
            <span className="font-mono">{student.studentCode}</span>
            {student.program ? ` · ${student.program}` : ''}
            {className ? ` · ${className}` : ''}
          </p>
        </div>
      </div>
      {card.labels.length > 0 ? <BoardLabels labels={card.labels} /> : <div className="h-6" />}
      <BoardReason reason={card.reason} doc={card.reasonDoc} studentName={student.fullName} />
      <BoardTutor tutor={card.tutor} />
      <div className="text-xs text-muted-foreground">
        <p className="flex items-center gap-1">
          <MessageSquare className="size-3.5" aria-hidden />
          {plural(card.comments, 'comment')}
        </p>
        <p className="truncate">Last activity {formatDateTime(card.lastActivityAt)}</p>
      </div>
    </li>
  );
}

/** Three lines of the reason as plain text; "See more" opens all of it, formatted, over the board, so the card never grows. */
function BoardReason({
  reason,
  doc,
  studentName,
}: {
  reason: string;
  doc: FollowupDoc | null;
  studentName: string;
}) {
  const text = useRef<HTMLParagraphElement>(null);
  const [cut, setCut] = useState(false);
  // An empty line would take one of the three.
  const preview = reason.replace(/\n\s*\n/g, '\n');
  useEffect(() => {
    const el = text.current;
    if (!el) return undefined;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    // The Khmer font may arrive later and is wider.
    document.fonts.addEventListener('loadingdone', measure);
    return () => {
      observer.disconnect();
      document.fonts.removeEventListener('loadingdone', measure);
    };
  }, [preview]);
  return (
    <div className="h-24">
      <p ref={text} className="line-clamp-3 leading-6 wrap-anywhere whitespace-pre-line">
        {preview}
      </p>
      {cut ? (
        <Popover>
          <PopoverTrigger
            aria-label={`See more of the reason for ${studentName}`}
            className="rounded-sm text-xs leading-6 font-medium text-primary outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            See more
          </PopoverTrigger>
          <PopoverContent className="w-96 space-y-1">
            <PopoverTitle>Reason</PopoverTitle>
            <ReasonText doc={doc} text={reason} />
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );
}

function BoardTutor({ tutor }: { tutor: FollowupTutor | null }) {
  return (
    <div className="flex h-6 items-center gap-1 text-xs">
      <span className="shrink-0 text-muted-foreground">Tutor:</span>
      {tutor ? (
        <span className="truncate" title={tutor.name}>
          {tutor.name}
        </span>
      ) : (
        <span className="text-muted-foreground">No tutor</span>
      )}
      {tutor && !tutor.active ? (
        <StatusPill tone="warning" icon={<TriangleAlert aria-hidden />}>
          <span className="whitespace-nowrap">Needs a new tutor</span>
        </StatusPill>
      ) : null}
    </div>
  );
}
