'use client';

import type { FollowupSearchResult } from '@ssrs/shared';
import { Search } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { studentLine } from '@/components/followup/text';
import { EmptyState, ErrorState, LoadingRows } from '@/components/app/states';
import { Input } from '@/components/ui/input';
import { plural } from '@/lib/format';
import { qs, useApi } from '@/lib/query';
import { cn } from '@/lib/utils';

const MIN_CHARS = 2;
const MAX_RESULTS = 20;

/**
 * Searches active students of every generation by ID or name while typing. The text stays out of
 * the URL, which holds no student ID or name. `children` draws what each result offers.
 */
export function StudentSearch({
  children,
}: {
  children: (student: FollowupSearchResult) => ReactNode;
}) {
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), 300);
    return () => clearTimeout(timer);
  }, [text]);

  const ready = q.length >= MIN_CHARS;
  const { data, error, refetch, isPlaceholderData } = useApi<FollowupSearchResult[]>(
    ready ? `/admin/followup/students${qs({ q })}` : null,
    { keepPrevious: true },
  );
  /** The list shown belongs to an earlier text: it stays visible, but cannot be used. */
  const searching = isPlaceholderData || text.trim() !== q;

  return (
    <div className="space-y-3">
      <div className="relative">
        <Search
          className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground"
          aria-hidden
        />
        <Input
          type="search"
          aria-label="Search students"
          placeholder="Search name or student ID"
          autoComplete="off"
          className="pl-8"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </div>
      {!ready ? (
        <p className="text-sm text-muted-foreground">
          Type at least {MIN_CHARS} characters of a name or student ID.
        </p>
      ) : error ? (
        <ErrorState error={error} onRetry={() => refetch()} />
      ) : !data ? (
        <LoadingRows rows={3} label="Searching students" />
      ) : data.length === 0 && !searching ? (
        <EmptyState
          title="No students found"
          description="Check the spelling. Students who left are not listed."
        />
      ) : (
        <>
          <p className="text-sm text-muted-foreground" role="status">
            {searching
              ? 'Searching…'
              : data.length >= MAX_RESULTS
                ? `The first ${MAX_RESULTS} students. Type more to narrow the list.`
                : plural(data.length, 'student')}
          </p>
          <ul
            className={cn(
              'divide-y rounded-xl ring-1 ring-foreground/10',
              searching && 'opacity-50',
            )}
            aria-label="Students found"
            inert={searching}
          >
            {data.map((s) => (
              <li
                key={s.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
              >
                <div className="min-w-0 text-sm">
                  <p className="font-medium break-words">{s.fullName}</p>
                  <p className="text-xs text-muted-foreground">
                    <span className="font-mono">{s.studentCode}</span> · {studentLine(s)}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">{children(s)}</div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
