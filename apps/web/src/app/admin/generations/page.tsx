'use client';

import { CalendarRange, Plus, Search } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { useUrlState } from '@/components/admin/use-url-state';
import { Field, NativeSelect, fieldErrors, onSubmit } from '@/components/app/form';
import { Can, useCan } from '@/components/app/can';
import { PageHeader } from '@/components/app/page-header';
import { Pagination } from '@/components/app/pagination';
import { GenerationStatusPill } from '@/components/app/status';
import { PageSkeleton, TableSkeleton, useLoading } from '@/components/app/loading';
import { EmptyState, ErrorState } from '@/components/app/states';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { apiFetch, errorCode } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { json, qs, useApi, useApiMutation } from '@/lib/query';
import type { Generation, GenerationDetail, Paginated } from '@/lib/types';

function CreateGenerationDialog() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const create = useApiMutation(
    (body: Record<string, string>) => apiFetch<GenerationDetail>('/admin/generations', json(body)),
    {
      success: (g) => `Generation ${g.code} created with five terms.`,
      invalidate: ['/admin/generations', '/admin/dashboard'],
      onSuccess: (g) => router.push(`/admin/generations/${g.id}`),
    },
  );
  const errors = fieldErrors(create.error);
  const code = errorCode(create.error);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button />}>
        <Plus aria-hidden />
        New generation
      </DialogTrigger>
      <DialogContent>
        <form
          className="space-y-4"
          onSubmit={onSubmit((d) => {
            const endDate = String(d.get('endDate') ?? '');
            create.mutate({
              code: String(d.get('code')).trim(),
              name: String(d.get('name')).trim(),
              startDate: String(d.get('startDate')),
              ...(endDate ? { endDate } : {}),
            });
          })}
        >
          <DialogHeader>
            <DialogTitle>New generation</DialogTitle>
            <DialogDescription>
              A cohort of students. Five terms are created automatically.
            </DialogDescription>
          </DialogHeader>
          <Field
            label="Code"
            required
            hint="Must match generation_code in the spreadsheet's _meta tab, e.g. GEN2026."
            error={
              errors.code ??
              (code === 'GENERATION_CODE_EXISTS' ? 'This code is already used.' : null)
            }
          >
            {(p) => (
              <Input {...p} name="code" pattern="[A-Za-z0-9_\-]{2,32}" maxLength={32} autoFocus />
            )}
          </Field>
          <Field label="Name" required error={errors.name}>
            {(p) => <Input {...p} name="name" maxLength={120} placeholder="Generation 2026" />}
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Start date" required error={errors.startDate}>
              {(p) => <Input {...p} name="startDate" type="date" />}
            </Field>
            <Field
              label="End date"
              error={
                errors.endDate ??
                (code === 'INVALID_DATE_RANGE' ? 'Must be on or after the start date.' : null)
              }
            >
              {(p) => <Input {...p} name="endDate" type="date" />}
            </Field>
          </div>
          <DialogFooter>
            <Button type="submit" disabled={create.isPending}>
              Create generation
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function GenerationsList() {
  const canManage = useCan('generations.manage');
  // Filters live in the URL (links and the back button keep them); the search box is debounced.
  const { values, page, set } = useUrlState(['q', 'status'] as const);
  const status = values.status;
  const [q, setQ] = useState(values.q);
  // Back/forward (or a link) changed the URL's search: show it in the box. Adjusted during
  // render, so the debounce below never writes the old text back over the new URL.
  const [seenQ, setSeenQ] = useState(values.q);
  if (values.q !== seenQ) {
    setSeenQ(values.q);
    if (values.q !== q.trim()) setQ(values.q);
  }
  useEffect(() => {
    const t = setTimeout(() => {
      if (q.trim() !== values.q) set({ q: q.trim() });
    }, 300);
    return () => clearTimeout(t);
  }, [q, values.q, set]);
  const { data, error, isPending, refetch } = useApi<Paginated<Generation>>(
    `/admin/generations${qs({ page, pageSize: 25, q: values.q, status })}`,
    { keepPrevious: true },
  );
  const loading = useLoading(isPending);

  return (
    <>
      <PageHeader
        title="Generations"
        description="Each generation is a cohort with five terms, its own students, courses and sheet sources."
        actions={
          <Can permission="generations.manage">
            <CreateGenerationDialog />
          </Can>
        }
      />
      <div className="mb-4 flex flex-col gap-2 sm:flex-row">
        <div className="relative sm:max-w-xs sm:flex-1">
          <Search
            className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            aria-label="Search generations"
            placeholder="Search code or name"
            className="pl-8"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <NativeSelect
          aria-label="Status"
          className="sm:w-40"
          value={status}
          onChange={(e) => set({ status: e.target.value })}
        >
          <option value="">All statuses</option>
          <option value="ACTIVE">Active</option>
          <option value="GRADUATED">Graduated</option>
          <option value="ARCHIVED">Archived</option>
        </NativeSelect>
      </div>

      {error ? (
        <ErrorState error={error} onRetry={() => refetch()} />
      ) : loading || isPending ? (
        <TableSkeleton rows={5} columns={4} label="Loading generations" />
      ) : data.data.length === 0 ? (
        <EmptyState
          icon={<CalendarRange className="size-8" />}
          title={values.q || status ? 'No generations match' : 'No generations yet'}
          description={
            values.q || status
              ? 'Try a different search or status.'
              : canManage
                ? 'Create the first generation, then connect its Google Sheet.'
                : 'A generation appears here once it is created.'
          }
        />
      ) : (
        <>
          <div className="overflow-x-auto rounded-xl ring-1 ring-foreground/10">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Code</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead className="hidden sm:table-cell">Period</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.data.map((g) => (
                  <TableRow key={g.id} className="relative">
                    <TableCell className="font-mono font-medium">
                      <Link
                        href={`/admin/generations/${g.id}`}
                        className="after:absolute after:inset-0 hover:underline"
                      >
                        {g.code}
                      </Link>
                    </TableCell>
                    <TableCell>{g.name}</TableCell>
                    <TableCell className="hidden text-muted-foreground sm:table-cell">
                      {formatDate(g.startDate)} – {g.endDate ? formatDate(g.endDate) : 'ongoing'}
                    </TableCell>
                    <TableCell>
                      <GenerationStatusPill status={g.status} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Pagination {...data.meta} onPage={(n) => set({ page: n })} />
        </>
      )}
    </>
  );
}

export default function GenerationsPage() {
  return (
    <Suspense fallback={<PageSkeleton columns={4} />}>
      <GenerationsList />
    </Suspense>
  );
}
