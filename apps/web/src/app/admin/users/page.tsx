'use client';

import { KeyRound, Power, Search, UsersRound } from 'lucide-react';
import { Suspense, useCallback } from 'react';
import { withPlainErrors } from '@/components/admin/account-errors';
import { CredentialDialog } from '@/components/admin/credential-dialog';
import { EditStaffDialog, NewStaffDialog } from '@/components/admin/staff-dialogs';
import { STAFF_ROLES } from '@/components/admin/staff-roles';
import { useSearchBox } from '@/components/admin/use-search-box';
import { useUrlState } from '@/components/admin/use-url-state';
import { Confirm } from '@/components/app/confirm';
import { NativeSelect } from '@/components/app/form';
import { PageSkeleton, TableSkeleton, useLoading } from '@/components/app/loading';
import { PageHeader } from '@/components/app/page-header';
import { Pagination } from '@/components/app/pagination';
import { EmptyState, ErrorState } from '@/components/app/states';
import { AccountStatusPill } from '@/components/app/status';
import { useVisitState } from '@/components/app/use-visit-state';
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
import { formatDateTime } from '@/lib/format';
import { json, qs, useApi, useApiMutation } from '@/lib/query';
import type { Paginated, StaffAccount, StaffCredential } from '@/lib/types';

const INVALIDATE = ['/admin/users', '/admin/audit-logs'];

function StaffActions({
  account,
  onCredential,
}: {
  account: StaffAccount;
  onCredential(credential: StaffCredential): void;
}) {
  const setStatus = useApiMutation(
    (status: 'ACTIVE' | 'DISABLED') =>
      withPlainErrors(() =>
        apiFetch<StaffAccount>(`/admin/users/${account.id}/status`, json({ status }, 'PATCH')),
      ),
    {
      success: (a) => (a.status === 'DISABLED' ? 'Account disabled.' : 'Account enabled.'),
      invalidate: INVALIDATE,
    },
  );
  const reset = useApiMutation(
    () =>
      withPlainErrors(() =>
        apiFetch<StaffCredential>(`/admin/users/${account.id}/reset-password`, { method: 'POST' }),
      ),
    {
      invalidate: INVALIDATE,
      onSuccess: (credential) => {
        onCredential(credential);
        reset.reset();
      },
    },
  );
  const disabled = account.status === 'DISABLED';
  const name = account.displayName ?? account.username;
  const who = <span className="sr-only"> {account.username}</span>;

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap justify-end gap-2">
        <EditStaffDialog account={account} />
        <Confirm
          trigger={
            <Button variant="outline" size="sm" disabled={account.isSelf || disabled}>
              <KeyRound aria-hidden />
              Reset password{who}
            </Button>
          }
          title={`Reset the password of ${name}?`}
          description="The current password stops working and they are signed out everywhere. You get a temporary password to hand over; they must choose a new one at next sign-in."
          confirmLabel="Reset password"
          onConfirm={() => reset.mutateAsync(undefined)}
        />
        {disabled ? (
          <Confirm
            trigger={
              <Button variant="outline" size="sm" disabled={account.isSelf}>
                <Power aria-hidden />
                Enable{who}
              </Button>
            }
            title={`Enable the account of ${name}?`}
            description={`They can sign in again with their password${account.role ? ` and work as ${account.role.name}` : ''}.`}
            confirmLabel="Enable account"
            onConfirm={() => setStatus.mutateAsync('ACTIVE')}
          />
        ) : (
          <Confirm
            trigger={
              <Button variant="outline" size="sm" disabled={account.isSelf}>
                <Power aria-hidden />
                Disable{who}
              </Button>
            }
            title={`Disable the account of ${name}?`}
            description="They are signed out everywhere at once and cannot sign in until the account is enabled again. Nothing they did is deleted."
            confirmLabel="Disable account"
            destructive
            onConfirm={() => setStatus.mutateAsync('DISABLED')}
          />
        )}
      </div>
      {account.isSelf ? (
        <p className="max-w-xs text-xs whitespace-normal text-muted-foreground">
          This is your own account: you can change its name. Another Admin must change the rest. To
          change your password, open Account.
        </p>
      ) : disabled ? (
        <p className="text-xs whitespace-normal text-muted-foreground">
          Enable the account to reset its password.
        </p>
      ) : null}
    </div>
  );
}

function StaffList() {
  const { values, page, set } = useUrlState(['q', 'role', 'status'] as const);
  const [q, setQ] = useSearchBox(
    values.q,
    useCallback((value: string) => set({ q: value }), [set]),
  );
  // Belongs to this visit: never shown again when the page is opened later.
  const [credential, setCredential] = useVisitState<StaffCredential | null>(null);
  const list = useApi<Paginated<StaffAccount>>(
    `/admin/users${qs({ ...values, page, pageSize: 25 })}`,
    { keepPrevious: true },
  );
  const loading = useLoading(!list.data);
  const filtered = Object.values(values).some(Boolean);

  return (
    <>
      <PageHeader
        title="Staff accounts"
        description="Who can work in this system, and with which role. Accounts are disabled, never deleted."
        actions={<NewStaffDialog onCreated={setCredential} />}
      />
      <div className="mb-4 grid gap-2 sm:grid-cols-[minmax(0,1fr)_10rem_10rem] lg:max-w-3xl">
        <div className="relative">
          <Search
            className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            aria-label="Search staff accounts"
            placeholder="Search name or username"
            className="pl-8"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <NativeSelect
          aria-label="Role"
          value={values.role}
          onChange={(e) => set({ role: e.target.value })}
        >
          <option value="">All roles</option>
          {STAFF_ROLES.map((r) => (
            <option key={r.code} value={r.code}>
              {r.name}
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

      {list.error ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : loading || !list.data ? (
        <TableSkeleton rows={6} columns={5} label="Loading staff accounts" />
      ) : list.data.data.length === 0 ? (
        <EmptyState
          icon={<UsersRound className="size-8" />}
          title="No staff accounts found"
          description={filtered ? 'Try other filters.' : 'Create the first one with New account.'}
        />
      ) : (
        <>
          <div className="overflow-x-auto rounded-xl ring-1 ring-foreground/10">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead className="hidden md:table-cell">Username</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead className="hidden sm:table-cell">Status</TableHead>
                  <TableHead className="hidden lg:table-cell">Last sign-in</TableHead>
                  <TableHead className="text-right">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.data.data.map((a) => (
                  <TableRow key={a.id} className="align-top">
                    <TableCell className="font-medium whitespace-normal">
                      {a.displayName ?? '—'}
                      {a.isSelf ? <span className="text-muted-foreground"> (you)</span> : null}
                      <span className="block font-mono text-xs font-normal break-all text-muted-foreground md:hidden">
                        {a.username}
                      </span>
                      <span className="mt-1 block sm:hidden">
                        <AccountStatusPill status={a.status} />
                      </span>
                    </TableCell>
                    <TableCell className="hidden font-mono md:table-cell">{a.username}</TableCell>
                    <TableCell>
                      {a.role?.name ?? <span className="text-muted-foreground">No role yet</span>}
                    </TableCell>
                    <TableCell className="hidden sm:table-cell">
                      <AccountStatusPill status={a.status} />
                      {a.mustChangePassword ? (
                        <span className="mt-1 block text-xs text-muted-foreground">
                          Temporary password
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell className="hidden text-muted-foreground lg:table-cell">
                      {a.lastLoginAt ? formatDateTime(a.lastLoginAt) : 'Never'}
                    </TableCell>
                    <TableCell>
                      <StaffActions account={a} onCredential={setCredential} />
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
        credential={credential ? { ...credential, identifier: credential.username } : null}
        person="this staff member"
        identifierLabel="Username"
        onClose={() => setCredential(null)}
      />
    </>
  );
}

export default function StaffAccountsPage() {
  return (
    <Suspense fallback={<PageSkeleton columns={5} />}>
      <StaffList />
    </Suspense>
  );
}
