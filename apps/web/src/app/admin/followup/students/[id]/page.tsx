'use client';

import type { FollowupStudentDetail } from '@ssrs/shared';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { StudentSyncButton } from '@/components/admin/student-sync';
import { NewFollowupButton } from '@/components/followup/new-followup';
import { ReleasedResults } from '@/components/followup/released-results';
import { studentLine } from '@/components/followup/text';
import { Can, useCan } from '@/components/app/can';
import { PageSkeleton, useLoading } from '@/components/app/loading';
import { PageHeader, Section } from '@/components/app/page-header';
import { EmptyState, ErrorState } from '@/components/app/states';
import { buttonVariants } from '@/components/ui/button';
import { humanize } from '@/lib/format';
import { useApi } from '@/lib/query';

/** Why this student cannot be added to follow-up, or null when they can. */
function addRefusal(s: FollowupStudentDetail): string | null {
  if (s.readOnly) return 'The generation has graduated or is archived, so nothing can be added.';
  if (s.studyStatus !== 'ACTIVE') return 'Only an active student can be added to follow-up.';
  return null;
}

export default function FollowupStudentPage() {
  const { id } = useParams<{ id: string }>();
  const canAdd = useCan('followup.create');
  const {
    data: s,
    error,
    refetch,
  } = useApi<FollowupStudentDetail>(`/admin/followup/students/${id}`);
  const loading = useLoading(!s);

  if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
  if (loading || !s) return <PageSkeleton columns={2} />;
  const refusal = addRefusal(s);

  return (
    <>
      <PageHeader
        back={{ href: '/admin/followup/students', label: 'Find a student' }}
        title={s.fullName}
        description={
          <>
            <span className="font-mono">{s.studentCode}</span> · {studentLine(s)} · Study status:{' '}
            {humanize(s.studyStatus)}
          </>
        }
        actions={
          s.cardId ? (
            <Link href={`/admin/followup/cards/${s.cardId}`} className={buttonVariants()}>
              Open follow-up card
            </Link>
          ) : canAdd ? (
            <NewFollowupButton student={s} disabled={!!refusal} />
          ) : null
        }
      />
      {!s.cardId && canAdd && refusal ? (
        <p className="mb-6 text-sm text-muted-foreground">{refusal}</p>
      ) : null}

      <div className="space-y-8">
        <Can permission="students.sync_one">
          <Section
            title="Sync this student"
            description="Reads one term’s sheet again for this student only. You see the changes before anything is written."
          >
            {s.terms.length === 0 ? (
              <EmptyState
                title="Not enrolled in a term"
                description="A term appears here once its sheet lists this student."
              />
            ) : (
              <ul className="max-w-xl divide-y rounded-xl ring-1 ring-foreground/10">
                {s.terms.map((term) => (
                  <li key={term.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
                    <span className="text-sm font-medium">{term.name}</span>
                    <StudentSyncButton
                      student={s}
                      term={term}
                      disabledReason={
                        s.readOnly ? 'The generation has graduated or is archived.' : null
                      }
                    />
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </Can>
        <ReleasedResults key={s.id} studentId={s.id} />
      </div>
    </>
  );
}
