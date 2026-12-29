'use client';

import type { FollowupCard } from '@ssrs/shared';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import {
  AssignTutorButton,
  EditReasonButton,
  MoveCardButton,
} from '@/components/followup/card-actions';
import { CardFiles, UploadStatus } from '@/components/followup/card-files';
import { CardLabels } from '@/components/followup/card-labels';
import { CardPhoto } from '@/components/followup/card-photo';
import { CardHistory } from '@/components/followup/card-history';
import { Comments } from '@/components/followup/comments';
import { CardStatusPill, ReadOnlyNotice, TutorLabel } from '@/components/followup/labels';
import { ReasonText } from '@/components/followup/reason-text';
import { ReleasedResults } from '@/components/followup/released-results';
import { studentLine } from '@/components/followup/text';
import { useCardFiles, useFileUpload } from '@/components/followup/use-card-files';
import { Can, useCan } from '@/components/app/can';
import { PageSkeleton, useLoading } from '@/components/app/loading';
import { PageHeader, Section } from '@/components/app/page-header';
import { ErrorState } from '@/components/app/states';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { formatDateTime, humanize } from '@/lib/format';
import { useFreshApi } from '@/lib/query';
import { cn } from '@/lib/utils';

export default function FollowupCardPage() {
  const { cardId } = useParams<{ cardId: string }>();
  const canComment = useCan('followup.comment');
  // Each request for the card is one opening in the audit log: once per visit, never by itself.
  const {
    data: card,
    error,
    refetch,
  } = useFreshApi<FollowupCard>(`/admin/followup/cards/${cardId}`, { refetchOnReconnect: false });
  const files = useCardFiles(cardId);
  const photoUpload = useFileUpload(cardId, 'PHOTO');
  const loading = useLoading(!card);

  if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
  if (loading || !card) return <PageSkeleton columns={2} />;
  const { student, readOnly } = card;

  return (
    <div className="space-y-8">
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_25rem]">
        <div className="min-w-0">
          <PageHeader
            stacked
            back={{
              href: `/admin/followup/${student.generationId}`,
              label: `Follow-up ${student.generationCode}`,
            }}
            media={
              files.data?.enabled ? (
                <CardPhoto card={card} photo={files.data.photo} upload={photoUpload} />
              ) : null
            }
            title={student.fullName}
            description={
              <>
                <span className="font-mono">{student.studentCode}</span> · {studentLine(student)}
              </>
            }
            actions={
              <>
                <Link
                  href={`/admin/followup/students/${student.id}`}
                  className={cn(buttonVariants({ variant: 'outline' }))}
                >
                  Student page
                </Link>
                {readOnly ? null : (
                  <Can permission="followup.move">
                    <MoveCardButton card={card} />
                  </Can>
                )}
              </>
            }
          />
          <UploadStatus upload={photoUpload} className="mb-6" />
          {readOnly ? <ReadOnlyNotice /> : null}

          <div className="space-y-6">
            <CardLabels key={`labels-${card.id}`} card={card} />
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-1">
              <Card size="sm">
                <CardHeader>
                  <CardTitle>Reason</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <ReasonText doc={card.reasonDoc} text={card.reason} />
                  {readOnly ? null : (
                    <Can permission="followup.edit">
                      <EditReasonButton card={card} />
                    </Can>
                  )}
                </CardContent>
              </Card>
              <Card size="sm">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    Follow-up <CardStatusPill status={card.status} />
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <dl className="grid grid-cols-2 gap-3">
                    <div className="col-span-2">
                      <dt className="text-muted-foreground">Tutor</dt>
                      <dd>
                        <TutorLabel tutor={card.tutor} />
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Added by</dt>
                      <dd className="break-words">{card.createdBy.name}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Added</dt>
                      <dd>{formatDateTime(card.createdAt)}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Last changed</dt>
                      <dd>{formatDateTime(card.updatedAt)}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Study status</dt>
                      <dd>{humanize(student.studyStatus)}</dd>
                    </div>
                  </dl>
                  {readOnly ? null : (
                    <Can permission="followup.tutor.assign">
                      <AssignTutorButton card={card} />
                    </Can>
                  )}
                </CardContent>
              </Card>
            </div>

            <CardFiles key={`files-${card.id}`} card={card} files={files} />
          </div>
        </div>
        <div className="min-w-0 lg:sticky lg:top-8">
          <Comments key={card.id} cardId={card.id} canWrite={canComment && !readOnly} />
        </div>
      </div>
      <ReleasedResults key={student.id} studentId={student.id} />
      <Section title="History">
        <CardHistory key={card.id} cardId={card.id} />
      </Section>
    </div>
  );
}
