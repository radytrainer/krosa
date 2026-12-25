'use client';

import { useState } from 'react';
import { CardGridSkeleton } from '@/components/app/loading';
import { Section } from '@/components/app/page-header';
import { ErrorState } from '@/components/app/states';
import { ResultsTabs, defaultTerm } from '@/components/results/results-tabs';
import { useFreshApi } from '@/lib/query';
import type { StudentResultsView } from '@/lib/types';

/** What the student sees of their own results: released subjects only, for every role. */
export function ReleasedResults({ studentId }: { studentId: string }) {
  const [term, setTerm] = useState<number | null>(null);
  const { data, error, refetch } = useFreshApi<StudentResultsView>(
    `/admin/followup/students/${studentId}/results`,
  );
  return (
    <Section title="Released results" description="Only results already released to the student.">
      {error ? (
        <ErrorState error={error} onRetry={() => refetch()} />
      ) : !data ? (
        <CardGridSkeleton cards={3} label="Loading results" />
      ) : (
        <ResultsTabs
          terms={data.terms}
          value={term ?? defaultTerm(data.terms)}
          onValueChange={setTerm}
        />
      )}
    </Section>
  );
}
