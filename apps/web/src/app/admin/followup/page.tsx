'use client';

import type { FollowupBoardItem } from '@ssrs/shared';
import { ClipboardList } from 'lucide-react';
import Link from 'next/link';
import { NewFollowupButton } from '@/components/followup/new-followup';
import { Can } from '@/components/app/can';
import { CardGridSkeleton, useLoading } from '@/components/app/loading';
import { PageHeader } from '@/components/app/page-header';
import { EmptyState, ErrorState } from '@/components/app/states';
import { GenerationStatusPill } from '@/components/app/status';
import { useApi } from '@/lib/query';

export default function FollowupBoardsPage() {
  const { data, error, refetch } = useApi<FollowupBoardItem[]>('/admin/followup/boards');
  const loading = useLoading(!data);
  return (
    <>
      <PageHeader
        title="Follow-up"
        description="Students who need attention, one board per generation. Students never see this."
        actions={
          <Can permission={['followup.create', 'students.search']}>
            <NewFollowupButton />
          </Can>
        }
      />
      {error ? (
        <ErrorState error={error} onRetry={() => refetch()} />
      ) : loading || !data ? (
        <CardGridSkeleton cards={3} label="Loading boards" />
      ) : data.length === 0 ? (
        <EmptyState
          icon={<ClipboardList className="size-8" />}
          title="No boards yet"
          description="Each generation has a board. There is no generation yet."
        />
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-label="Boards">
          {data.map((b) => (
            <li key={b.generationId}>
              <Link
                href={`/admin/followup/${b.generationId}`}
                className="block h-full space-y-3 rounded-xl bg-card p-4 ring-1 ring-foreground/10 outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">{b.code}</span>
                  <GenerationStatusPill status={b.status} />
                </span>
                <span className="block text-sm break-words text-muted-foreground">
                  {b.name}
                  {b.readOnly ? ' · Read-only' : ''}
                </span>
                <span className="block text-sm tabular-nums">
                  <span className="font-medium">{b.open}</span> open ·{' '}
                  <span className="font-medium">{b.movedOut}</span> moved out
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
