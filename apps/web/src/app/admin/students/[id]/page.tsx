'use client';

import { KeyRound, Power, ShieldAlert } from 'lucide-react';
import { useParams, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { CredentialDialog } from '@/components/admin/credential-dialog';
import { DeleteStudentZone } from '@/components/admin/delete-student';
import { EditStudentName } from '@/components/admin/edit-student-name';
import { ExportTranscriptButton, StudyStatusCard } from '@/components/admin/student-transcript';
import { StudentTerms } from '@/components/admin/student-terms';
import { Can, useCan } from '@/components/app/can';
import { Confirm } from '@/components/app/confirm';
import { PageHeader, Section } from '@/components/app/page-header';
import { AccountStatusPill } from '@/components/app/status';
import { CardGridSkeleton, PageSkeleton, useLoading } from '@/components/app/loading';
import { ErrorState } from '@/components/app/states';
import { useVisitState } from '@/components/app/use-visit-state';
import { ResultsTabs, defaultTerm } from '@/components/results/results-tabs';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { apiFetch } from '@/lib/api';
import { formatDateTime, humanize } from '@/lib/format';
import { json, useApi, useApiMutation } from '@/lib/query';
import type { IssuedCredential, Student, StudentResultsView } from '@/lib/types';

export default function StudentDetailPage() {
  const { id } = useParams<{ id: string }>();
  const canManage = useCan('students.manage');
  const canIssue = useCan('users.credentials.issue');
  const [credential, setCredential] = useVisitState<IssuedCredential | null>(null);
  const [term, setTerm] = useState<number | null>(null);
  /** `?term=2` (term number, e.g. from Subject monitoring) preselects that term's tab. */
  const linkedTerm = Number(useSearchParams().get('term'));
  const { data: s, error, isPending, refetch } = useApi<Student>(`/admin/students/${id}`);
  const results = useApi<StudentResultsView>(`/admin/students/${id}/results`);

  const reset = useApiMutation(
    () => apiFetch<IssuedCredential>(`/admin/students/${id}/reset-password`, { method: 'POST' }),
    { invalidate: ['/admin/students', '/admin/dashboard'], onSuccess: (c) => setCredential(c) },
  );
  const setStatus = useApiMutation(
    (status: 'ACTIVE' | 'DISABLED') =>
      apiFetch(`/admin/students/${id}/status`, json({ status }, 'PATCH')),
    { success: 'Account updated.', invalidate: ['/admin/students', '/admin/dashboard'] },
  );

  const loading = useLoading(isPending);
  const resultsLoading = useLoading(!results.data);

  if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
  if (loading || isPending) return <PageSkeleton summary columns={4} />;
  const { account } = s;

  return (
    <>
      <PageHeader
        back={{ href: '/admin/students', label: 'Students' }}
        title={s.fullName}
        description={
          <>
            <span className="font-mono">{s.studentCode}</span> · {s.generation.code} ·{' '}
            {s.className ? `${s.program?.code ?? ''} ${s.className}`.trim() : 'no class'}
          </>
        }
        actions={
          <>
            <Can permission="students.manage">
              <EditStudentName student={s} />
            </Can>
            <Can permission="transcripts.read">
              <ExportTranscriptButton student={s} />
            </Can>
            <Can permission="users.manage">
              {account.status === 'DISABLED' ? (
                <Button
                  variant="outline"
                  onClick={() => setStatus.mutate('ACTIVE')}
                  disabled={setStatus.isPending}
                >
                  <Power aria-hidden />
                  Enable account
                </Button>
              ) : (
                <Confirm
                  trigger={
                    <Button variant="outline">
                      <Power aria-hidden />
                      Disable account
                    </Button>
                  }
                  title={`Disable ${s.fullName}'s account?`}
                  description="The student is signed out everywhere and cannot sign in until the account is enabled again. Results are kept."
                  confirmLabel="Disable account"
                  destructive
                  onConfirm={() => setStatus.mutateAsync('DISABLED')}
                />
              )}
            </Can>
            <Can permission="users.credentials.issue">
              <Confirm
                trigger={
                  <Button disabled={account.status === 'DISABLED'}>
                    <KeyRound aria-hidden />
                    {account.status === 'PENDING' ? 'Issue password' : 'Reset password'}
                  </Button>
                }
                title={
                  account.status === 'PENDING'
                    ? 'Issue a temporary password?'
                    : 'Reset the password?'
                }
                description={
                  account.status === 'PENDING'
                    ? 'This activates the account. The student must choose a new password at first sign-in.'
                    : 'The current password stops working, the student is signed out everywhere, and must choose a new password at next sign-in.'
                }
                confirmLabel={account.status === 'PENDING' ? 'Issue password' : 'Reset password'}
                onConfirm={() => reset.mutateAsync(undefined)}
              />
            </Can>
          </>
        }
      />

      <div className="space-y-8">
        <div className="grid gap-4 md:grid-cols-2">
          <Card size="sm">
            <CardHeader>
              <CardTitle>Profile</CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="grid grid-cols-2 gap-3 text-sm">
                <div>
                  <dt className="text-muted-foreground">Gender</dt>
                  <dd>{humanize(s.gender)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Generation</dt>
                  <dd>{s.generation.name}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Program and class (latest term)</dt>
                  <dd>{s.className ? `${s.program?.code ?? ''} ${s.className}`.trim() : '—'}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Imported</dt>
                  <dd>{formatDateTime(s.createdAt)}</dd>
                </div>
              </dl>
            </CardContent>
          </Card>
          <Card size="sm">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                Account <AccountStatusPill status={account.status} />
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <dl className="grid grid-cols-2 gap-3 text-sm">
                <div>
                  <dt className="text-muted-foreground">Last sign-in</dt>
                  <dd>{account.lastLoginAt ? formatDateTime(account.lastLoginAt) : 'Never'}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Password</dt>
                  <dd>
                    {account.status === 'PENDING'
                      ? 'Not issued'
                      : account.mustChangePassword
                        ? `Temporary, expires ${formatDateTime(account.temporaryPasswordExpiresAt)}`
                        : 'Chosen by the student'}
                  </dd>
                </div>
              </dl>
              {canIssue ? null : (
                <p className="text-sm text-muted-foreground">
                  To issue or reset the password, or to disable the account, ask the Admin.
                </p>
              )}
              {account.locked ? (
                <Alert variant="destructive">
                  <ShieldAlert aria-hidden />
                  <AlertTitle>Repeated failed sign-ins</AlertTitle>
                  <AlertDescription>
                    Sign-in is paused for the address these attempts came from. The pause lifts
                    automatically, and resetting the password clears it.
                  </AlertDescription>
                </Alert>
              ) : null}
            </CardContent>
          </Card>
          <StudyStatusCard student={s} readOnly={!canManage} />
        </div>

        <Section
          title="Program and class by term"
          description="From each term's ALL tab. Earlier terms never change when a later term is synced."
        >
          <StudentTerms student={s} readOnly={!canManage} />
        </Section>

        <Section
          title="Results"
          description="Everything recorded for this student, including courses hidden from them and withdrawn enrollments."
        >
          {results.error ? (
            <ErrorState error={results.error} onRetry={() => results.refetch()} />
          ) : resultsLoading || !results.data ? (
            <CardGridSkeleton cards={4} label="Loading results" />
          ) : (
            <ResultsTabs
              terms={results.data.terms}
              value={
                term ??
                (results.data.terms.some((t) => t.number === linkedTerm)
                  ? linkedTerm
                  : defaultTerm(results.data.terms))
              }
              onValueChange={setTerm}
              showAdmin
            />
          )}
        </Section>

        <Can permission="students.delete">
          <DeleteStudentZone student={s} />
        </Can>
      </div>

      <CredentialDialog
        credential={credential ? { ...credential, identifier: credential.studentCode } : null}
        person="the student"
        identifierLabel="Student ID"
        onClose={() => {
          setCredential(null);
          reset.reset();
        }}
      />
    </>
  );
}
