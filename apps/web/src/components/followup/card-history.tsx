'use client';

import type { FollowupCardEvent } from '@ssrs/shared';
import { useState } from 'react';
import { ReasonText } from '@/components/followup/reason-text';
import { Pagination } from '@/components/app/pagination';
import { EmptyState, ErrorState, LoadingRows } from '@/components/app/states';
import { formatDateTime } from '@/lib/format';
import { qs, useApi } from '@/lib/query';
import type { Paginated } from '@/lib/types';

function eventText(e: FollowupCardEvent): string {
  const file = e.file?.kind === 'PHOTO' ? 'Photo' : 'File';
  const fileName = e.file ? `: ${e.file.name}` : '';
  const labelName = e.label ? `: ${e.label.name}` : '';
  switch (e.type) {
    case 'ADDED':
      return 'Added to follow-up';
    case 'REASON_CHANGED':
      return 'Reason changed';
    case 'MOVED_OUT':
      return 'Moved out';
    case 'MOVED_BACK':
      return 'Moved back';
    case 'TUTOR_CHANGED':
      return `Tutor changed from ${e.oldTutor?.name ?? 'no tutor'} to ${e.newTutor?.name ?? 'no tutor'}`;
    case 'LABEL_ADDED':
      return `Label added${labelName}`;
    case 'LABEL_REMOVED':
      return `Label removed${labelName}`;
    case 'FILE_ADDED':
      return `${file} added${fileName}`;
    case 'FILE_DELETED':
      return `${file} deleted${fileName}`;
    case 'FILE_RESTORED':
      return `${file} restored${fileName}`;
  }
}

export function CardHistory({ cardId }: { cardId: string }) {
  const [page, setPage] = useState(1);
  const { data, error, refetch } = useApi<Paginated<FollowupCardEvent>>(
    `/admin/followup/cards/${cardId}/events${qs({ page, pageSize: 10 })}`,
    { keepPrevious: true, staleTime: 0, refetchOnReconnect: false },
  );
  if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
  if (!data) return <LoadingRows rows={3} label="Loading history" />;
  if (data.data.length === 0) return <EmptyState title="No history yet" />;
  return (
    <div>
      <ul className="divide-y rounded-xl ring-1 ring-foreground/10" aria-label="History">
        {data.data.map((e) => (
          <li key={e.id} className="space-y-1 px-3 py-2.5 text-sm">
            <p className="font-medium break-words">{eventText(e)}</p>
            <p className="text-xs break-words text-muted-foreground">
              {e.actor.name} · {formatDateTime(e.createdAt)}
            </p>
            {e.oldReason ? (
              <div className="text-muted-foreground">
                <p>Earlier reason:</p>
                <ReasonText doc={e.oldReasonDoc} text={e.oldReason} />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      <Pagination {...data.meta} onPage={setPage} />
    </div>
  );
}
