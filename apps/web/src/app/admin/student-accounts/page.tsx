'use client';

import { KeyRound, Power, Search, UsersRound } from 'lucide-react';
import { Suspense, useCallback, useState } from 'react';
import { withPlainErrors } from '@/components/admin/account-errors';
import { CredentialDialog } from '@/components/admin/credential-dialog';
import { IssueCredentialsDialog } from '@/components/admin/issue-credentials-dialog';
import { useSearchBox } from '@/components/admin/use-search-box';
import { useUrlState } from '@/components/admin/use-url-state';
import { Can } from '@/components/app/can';
import { Confirm } from '@/components/app/confirm';
import { NativeSelect } from '@/components/app/form';
import { PageSkeleton, TableSkeleton, useLoading } from '@/components/app/loading';
import { PageHeader } from '@/components/app/page-header';
import { Pagination } from '@/components/app/pagination';
import { EmptyState, ErrorState } from '@/components/app/states';
import { AccountStatusPill } from '@/components/app/status';
import { useVisitState } from '@/components/app/use-visit-state';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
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
import { json, qs, useApi, useApiMutation } from '@/lib/query';
import type { IssuedCredential, Paginated, StudentAccount, StudentAccountGroup } from '@/lib/types';

const INVALIDATE = ['/admin/student-accounts', '/admin/students', '/admin/audit-logs'];

function StudentAccountActions({
  account,
  onCredential,
}: {
  account: StudentAccount;
  onCredential(credential: IssuedCredential): void;
}) {
  const setStatus = useApiMutation(
    (status: 'ACTIVE' | 'DISABLED') =>
      withPlainErrors(() =>
        apiFetch(`/admin/students/${account.id}/status`, json({ status }, 'PATCH')),
      ),
    { success: 'Account updated.', invalidate: INVALIDATE },
  );
  const reset = useApiMutation(
    () =>
      withPlainErrors(() =>
        apiFetch<IssuedCredential>(`/admin/students/${account.id}/reset-password`, {
          method: 'POST',
        }),
      ),
    {
      invalidate: INVALIDATE,
      onSuccess: (credential) => {
        onCredential(credential);
        // The password is only in the dialog that shows it, never kept with the request.
        reset.reset();
      },
    },
  );
  const pending = account.status === 'PENDING';
  const disabled = account.status === 'DISABLED';
  const issueLabel = pending ? 'Issue password' : 'Reset password';
  const who = <span className="sr-only"> of {account.studentCode}</span>;

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap justify-end gap-2">
        <Confirm
          trigger={
            <Button variant="outline" size="sm" disabled={disabled}>
              <KeyRound aria-hidden />
              {issueLabel}
              {who}
            </Button>
          }
          title={
            pending
              ? `Issue a temporary password to ${account.studentCode}?`
              : `Reset the password of ${account.studentCode}?`
          }
          description={
            pending
              ? 'This activates the account. The student must choose a new password at first sign-in.'
              : 'The current password stops working, the student is signed out everywhere, and must choose a new password at next sign-in.'
          }
          confirmLabel={issueLabel}
          onConfirm={() => reset.mutateAsync(undefined)}
        />
        <Can permission="users.manage">
          {disabled ? (
            <Confirm
              trigger={
                <Button variant="outline" size="sm">
                  <Power aria-hidden />
                  Enable{who}
                </Button>
              }
              title={`Enable the account of ${account.studentCode}?`}
              description="The student can sign in again and see their released results."
              confirmLabel="Enable account"
              onConfirm={() => setStatus.mutateAsync('ACTIVE')}
            />
          ) : (
            <Confirm
              trigger={
                <Button variant="outline" size="sm">
                  <Power aria-hidden />
                  Disable{who}
                </Button>
              }
              title={`Disable the account of ${account.studentCode}?`}
              description="The student is signed out everywhere and cannot sign in until the account is enabled again. Results are kept."
              confirmLabel="Disable account"
              destructive
              onConfirm={() => setStatus.mutateAsync('DISABLED')}
            />
          )}
        </Can>
      </div>
      {disabled ? (
        <p className="text-xs whitespace-normal text-muted-foreground">
          Enable the account to reset its password.
        </p>
      ) : null}
    </div>
  );
}

function StudentAccountList() {
  const { values, page, set } = useUrlState(['generationId', 'className', 'status', 'q'] as const);
  const [q, setQ] = useSearchBox(
    values.q,
    useCallback((value: string) => set({ q: value }), [set]),
  );
  const [selected, setSelected] = useState<Map<string, StudentAccount>>(new Map());
  // Belongs to this visit: never shown again when the page is opened later.
  const [credential, setCredential] = useVisitState<IssuedCredential | null>(null);
  const groups = useApi<StudentAccountGroup[]>('/admin/student-accounts/groups');
  const list = useApi<Paginated<StudentAccount>>(
    `/admin/student-accounts${qs({ ...values, page, pageSize: 25 })}`,
    { keepPrevious: true },
  );
  const loading = useLoading(!list.data);
  const rows = list.data?.data ?? [];
  const classes = groups.data?.find((g) => g.generationId === values.generationId)?.classes ?? [];
  const allOnPage = rows.length > 0 && rows.every((s) => selected.has(s.id));

  /** Selects or clears rows; the selection is kept while paging and filtering. */
  const toggle = (accounts: StudentAccount[], on: boolean) =>
    setSelected((previous) => {
      const next = new Map(previous);
      for (const a of accounts) {
        if (on) next.set(a.id, a);
        else next.delete(a.id);
      }
      return next;
    });

  return (
    <>
      <PageHeader
        title="Student accounts"
        description="Issue and reset student passwords, and enable or disable accounts. Results are not shown here."
        actions={
          groups.data?.length ? (
            <IssueCredentialsDialog
              selected={[...selected.values()]}
              groups={groups.data}
              defaults={{ generationId: values.generationId, className: values.className }}
              onIssued={() => setSelected(new Map())}
            />
          ) : (
            <Button disabled>
              <KeyRound aria-hidden />
              Issue credentials
            </Button>
          )
        }
      />
      <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_10rem_10rem_10rem]">
        <div className="relative">
          <Search
            className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            aria-label="Search student accounts"
            placeholder="Search name or student ID"
            className="pl-8"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <NativeSelect
          aria-label="Generation"
          value={values.generationId}
          onChange={(e) => set({ generationId: e.target.value, className: '' })}
        >
          <option value="">All generations</option>
          {groups.data?.map((g) => (
            <option key={g.generationId} value={g.generationId}>
              {g.generationCode}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label="Class"
          value={values.className}
          disabled={!values.generationId}
          onChange={(e) => set({ className: e.target.value })}
        >
          <option value="">All classes</option>
          {/* A class from a link is shown even when it is not in the list. */}
          {values.className && !classes.includes(values.className) ? (
            <option value={values.className}>{values.className}</option>
          ) : null}
          {classes.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label="Account status"
          value={values.status}
          onChange={(e) => set({ status: e.target.value })}
        >
          <option value="">All accounts</option>
          <option value="PENDING">Pending</option>
          <option value="ACTIVE">Active</option>
          <option value="DISABLED">Disabled</option>
        </NativeSelect>
      </div>
      {groups.error ? (
        <div className="mb-4">
          <ErrorState error={groups.error} onRetry={() => groups.refetch()} />
        </div>
      ) : null}

      {list.error ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : loading || !list.data ? (
        <TableSkeleton rows={8} columns={5} label="Loading student accounts" />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={<UsersRound className="size-8" />}
          title="No student accounts found"
          description={
            Object.values(values).some(Boolean)
              ? 'Try other filters.'
              : 'Accounts appear here after a Manager or Coordinator syncs the first term’s workbook.'
          }
        />
      ) : (
        <>
          {selected.size ? (
            <p className="mb-2 text-sm text-muted-foreground" aria-live="polite">
              {selected.size} selected ·{' '}
              <button type="button" className="underline" onClick={() => setSelected(new Map())}>
                Clear selection
              </button>
            </p>
          ) : null}
          <div className="overflow-x-auto rounded-xl ring-1 ring-foreground/10">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <Checkbox
                      checked={allOnPage}
                      onCheckedChange={(on) => toggle(rows, on === true)}
                      aria-label="Select all students on this page"
                    />
                  </TableHead>
                  <TableHead>Student</TableHead>
                  <TableHead className="hidden md:table-cell">Generation · class</TableHead>
                  <TableHead className="hidden sm:table-cell">Account</TableHead>
                  <TableHead className="text-right">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((s) => (
                  <TableRow
                    key={s.id}
                    className="align-top"
                    data-state={selected.has(s.id) ? 'selected' : undefined}
                  >
                    <TableCell>
                      <Checkbox
                        checked={selected.has(s.id)}
                        onCheckedChange={(on) => toggle([s], on === true)}
                        aria-label={`Select ${s.studentCode}`}
                      />
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      <span className="font-medium">{s.fullName}</span>
                      <span className="block font-mono text-xs text-muted-foreground">
                        {s.studentCode}
                      </span>
                      <span className="block text-xs text-muted-foreground md:hidden">
                        {s.generationCode} · {s.className ?? 'no class'}
                      </span>
                      <span className="mt-1 block sm:hidden">
                        <AccountStatusPill status={s.status} />
                      </span>
                    </TableCell>
                    <TableCell className="hidden md:table-cell">
                      {s.generationCode}
                      <span className="text-muted-foreground"> · {s.className ?? 'no class'}</span>
                    </TableCell>
                    <TableCell className="hidden sm:table-cell">
                      <AccountStatusPill status={s.status} />
                    </TableCell>
                    <TableCell>
                      <StudentAccountActions account={s} onCredential={setCredential} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Pagination {...list.data.meta} onPage={(p) => set({ page: p })} />
        </>
      )}

      <CredentialDialog
        credential={credential ? { ...credential, identifier: credential.studentCode } : null}
        person="the student"
        identifierLabel="Student ID"
        onClose={() => setCredential(null)}
      />
    </>
  );
}

export default function StudentAccountsPage() {
  return (
    <Suspense fallback={<PageSkeleton columns={5} />}>
      <StudentAccountList />
    </Suspense>
  );
}
