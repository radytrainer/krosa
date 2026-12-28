'use client';

import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CalendarRange,
  KeyRound,
  RefreshCw,
  Users,
} from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { SyncJobsTable } from '@/components/admin/sync-jobs-table';
import { Can, useCan } from '@/components/app/can';
import { PageHeader, Section } from '@/components/app/page-header';
import { GenerationStatusPill } from '@/components/app/status';
import { SummarySkeleton, TableSkeleton, useLoading } from '@/components/app/loading';
import { EmptyState, ErrorState } from '@/components/app/states';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useApi } from '@/lib/query';
import type { Dashboard } from '@/lib/types';
import { cn } from '@/lib/utils';

function Stat({
  label,
  value,
  detail,
  href,
  icon,
  attention,
}: {
  label: string;
  value: number;
  detail: ReactNode;
  /** Left out when the viewer may not open the page behind the number. */
  href?: string;
  icon: ReactNode;
  attention?: boolean;
}) {
  const card = (
    <Card
      className={cn(
        'h-full',
        href && 'transition-colors group-hover:bg-muted/40',
        attention && 'ring-warning/40',
      )}
    >
      <CardHeader>
        <CardDescription className="flex items-center gap-2">
          <span aria-hidden>{icon}</span>
          {label}
        </CardDescription>
        <CardTitle className="text-3xl font-semibold tabular-nums">{value}</CardTitle>
      </CardHeader>
      <CardContent className="text-xs text-muted-foreground">{detail}</CardContent>
    </Card>
  );
  if (!href) return card;
  return (
    <Link
      href={href}
      className="group rounded-xl focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
    >
      {card}
    </Link>
  );
}

export default function AdminDashboardPage() {
  const canReadSync = useCan('sync.read');
  const canManageSheets = useCan('sheets.manage');
  const { data, error, isPending, refetch } = useApi<Dashboard>('/admin/dashboard', {
    refetchInterval: (q) => (q.state.data?.jobs.active ? 5000 : false),
  });
  const loading = useLoading(isPending);

  return (
    <>
      <PageHeader
        title="Dashboard"
        description="Overview of students, courses and synchronization."
        actions={
          <>
            <Can permission="users.credentials.issue">
              <Link
                href="/admin/student-accounts?status=PENDING"
                className={buttonVariants({ variant: 'outline' })}
              >
                <KeyRound aria-hidden />
                Issue credentials
              </Link>
            </Can>
            <Can permission="sync.read">
              <Link href="/admin/sync" className={buttonVariants()}>
                <RefreshCw aria-hidden />
                Sync center
              </Link>
            </Can>
          </>
        }
      />
      {error ? (
        <ErrorState error={error} onRetry={() => refetch()} />
      ) : loading || isPending ? (
        <div className="space-y-8">
          <SummarySkeleton label="Loading dashboard" />
          <TableSkeleton rows={5} columns={4} label="Loading recent synchronizations" />
        </div>
      ) : (
        <div className="space-y-8">
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Stat
              label="Students"
              value={data.students.total}
              href="/admin/students"
              icon={<Users className="size-4" />}
              attention={data.students.pending > 0}
              detail={
                <>
                  {data.students.active} active ·{' '}
                  <span className={data.students.pending ? 'font-medium text-warning' : undefined}>
                    {data.students.pending} awaiting credentials
                  </span>{' '}
                  · {data.students.disabled} disabled
                </>
              }
            />
            <Stat
              label="Generations"
              value={data.generations.active}
              href="/admin/generations"
              icon={<CalendarRange className="size-4" />}
              detail={
                <span className="flex flex-col gap-1.5">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <GenerationStatusPill status="ACTIVE" />
                    <span className="tabular-nums">{data.generations.active}</span>
                    <GenerationStatusPill status="GRADUATED" />
                    <span className="tabular-nums">{data.generations.graduated ?? 0}</span>
                    <GenerationStatusPill status="ARCHIVED" />
                    <span className="tabular-nums">{data.generations.archived}</span>
                  </span>
                  <Can permission="sheets.read">
                    <span>{data.sources.active} active sheet sources</span>
                  </Can>
                </span>
              }
            />
            <Stat
              label="Subjects"
              value={data.offerings.total}
              href="/admin/generations"
              icon={<BookOpen className="size-4" />}
              detail={`${data.offerings.visible} released to students`}
            />
            <Stat
              label="Failed syncs"
              value={data.jobs.failedRecently}
              href={canReadSync ? '/admin/sync?status=FAILED' : undefined}
              icon={<AlertTriangle className="size-4" />}
              attention={data.jobs.failedRecently > 0}
              detail={`Last ${data.jobs.failedWindowDays} days · ${data.jobs.active} running now`}
            />
          </div>

          <Section
            title="Recent synchronizations"
            actions={
              canReadSync ? (
                <Link
                  href="/admin/sync"
                  className={buttonVariants({ variant: 'ghost', size: 'sm' })}
                >
                  All jobs
                  <ArrowRight aria-hidden />
                </Link>
              ) : null
            }
          >
            {data.recentJobs.length ? (
              <SyncJobsTable jobs={data.recentJobs} />
            ) : (
              <EmptyState
                title="No synchronizations yet"
                description={
                  canManageSheets
                    ? 'Connect a Google Sheet to a generation, then run a sync to import students and marks.'
                    : 'Students and marks appear after the first sync.'
                }
                action={
                  canManageSheets ? (
                    <Link
                      href="/admin/generations"
                      className={buttonVariants({ variant: 'outline' })}
                    >
                      Go to generations
                    </Link>
                  ) : null
                }
              />
            )}
          </Section>
        </div>
      )}
    </>
  );
}
