'use client';

import { Search, Users } from 'lucide-react';
import Link from 'next/link';
import { Suspense, useEffect, useState } from 'react';
import { useUrlState } from '@/components/admin/use-url-state';
import { Can } from '@/components/app/can';
import { TableSkeleton, useLoading } from '@/components/app/loading';
import { NativeSelect } from '@/components/app/form';
import { PageHeader } from '@/components/app/page-header';
import { Pagination } from '@/components/app/pagination';
import { AccountStatusPill, generationStatusLabel } from '@/components/app/status';
import { EmptyState, ErrorState, PageLoading } from '@/components/app/states';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatDateTime } from '@/lib/format';
import { qs, useApi } from '@/lib/query';
import type { Generation, Paginated, Program, Student, Term } from '@/lib/types';

function StudentsList() {
  const { values, page, set } = useUrlState([
    'generationId',
    'termId',
    'program',
    'className',
    'status',
    'q',
  ] as const);
  const [q, setQ] = useState(values.q);
  const [className, setClassName] = useState(values.className);
  const generations = useApi<Paginated<Generation>>('/admin/generations?pageSize=100');
  const terms = useApi<Term[]>(
    values.generationId ? `/admin/generations/${values.generationId}/terms` : null,
  );
  const programs = useApi<Program[]>('/admin/programs');
  /** With a term chosen, each row shows that term's program and class. */
  const shown = (s: Student) => {
    const t = values.termId ? s.terms.find((x) => x.termId === values.termId) : undefined;
    if (values.termId) return t ? `${t.program.code} ${t.className}` : 'not enrolled';
    return s.className ? `${s.program?.code ?? ''} ${s.className}`.trim() : 'no class';
  };
  const list = useApi<Paginated<Student>>(
    `/admin/students${qs({ ...values, page, pageSize: 25 })}`,
    {
      keepPrevious: true,
    },
  );

  useEffect(() => {
    const t = setTimeout(() => {
      if (q !== values.q || className !== values.className) set({ q, className });
    }, 300);
    return () => clearTimeout(t);
  }, [q, className, values.q, values.className, set]);

  const rows = list.data?.data ?? [];
  const listLoading = useLoading(!list.data);
  return (
    <>
      <PageHeader
        title="Students"
        description={
          <Can
            permission="users.credentials.issue"
            fallback="Students are created by sync. To activate an account or reset a password, ask the Admin."
          >
            Students are created by sync. Activate accounts on{' '}
            <Link href="/admin/student-accounts" className="underline">
              Student accounts
            </Link>
            .
          </Can>
        }
      />
      <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-[minmax(0,16rem)_10rem_8rem_8rem_8rem_10rem]">
        <div className="relative">
          <Search
            className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            aria-label="Search students"
            placeholder="Search name or student ID"
            className="pl-8"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <NativeSelect
          aria-label="Generation"
          value={values.generationId}
          onChange={(e) => set({ generationId: e.target.value, termId: '' })}
        >
          <option value="">All generations</option>
          {generations.data?.data.map((g) => (
            <option key={g.id} value={g.id}>
              {g.code}
              {g.status === 'ACTIVE' ? '' : ` (${generationStatusLabel(g.status)})`}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label="Term"
          value={values.termId}
          disabled={!values.generationId}
          onChange={(e) => set({ termId: e.target.value })}
        >
          <option value="">Latest term</option>
          {terms.data?.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label="Program"
          value={values.program}
          onChange={(e) => set({ program: e.target.value })}
        >
          <option value="">All programs</option>
          {programs.data?.map((p) => (
            <option key={p.id} value={p.code}>
              {p.code}
            </option>
          ))}
        </NativeSelect>
        <Input
          aria-label="Class"
          placeholder="Class"
          value={className}
          onChange={(e) => setClassName(e.target.value)}
        />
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
      ) : listLoading || !list.data ? (
        <TableSkeleton rows={8} columns={4} label="Loading students" />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={<Users className="size-8" />}
          title="No students found"
          description={
            Object.values(values).some(Boolean)
              ? 'Try other filters.'
              : 'Students are imported from the ALL tab of each term’s workbook.'
          }
        />
      ) : (
        <>
          <div className="overflow-x-auto rounded-xl ring-1 ring-foreground/10">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Student</TableHead>
                  <TableHead className="hidden sm:table-cell">Generation · program class</TableHead>
                  <TableHead>Account</TableHead>
                  <TableHead className="hidden lg:table-cell">Last sign-in</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="whitespace-normal">
                      <Link
                        href={`/admin/students/${s.id}`}
                        className="font-medium hover:underline"
                      >
                        {s.fullName}
                      </Link>
                      <span className="block font-mono text-xs text-muted-foreground">
                        {s.studentCode}
                      </span>
                    </TableCell>
                    <TableCell className="hidden sm:table-cell">
                      {s.generation.code}
                      <span className="text-muted-foreground"> · {shown(s)}</span>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        <AccountStatusPill status={s.account.status} />
                        {s.account.locked ? (
                          <span className="text-xs text-destructive">Failed sign-ins</span>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="hidden text-muted-foreground lg:table-cell">
                      {s.account.lastLoginAt ? formatDateTime(s.account.lastLoginAt) : 'Never'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Pagination {...list.data.meta} onPage={(p) => set({ page: p })} />
        </>
      )}
    </>
  );
}

export default function StudentsPage() {
  return (
    <Suspense fallback={<PageLoading />}>
      <StudentsList />
    </Suspense>
  );
}
