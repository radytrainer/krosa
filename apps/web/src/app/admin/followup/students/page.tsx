'use client';

import Link from 'next/link';
import { StudentSearch } from '@/components/followup/student-search';
import { PageHeader } from '@/components/app/page-header';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export default function FindStudentPage() {
  return (
    <>
      <PageHeader
        title="Find a student"
        description="Active students of every generation: released results, sync and follow-up."
      />
      <div className="max-w-3xl">
        <StudentSearch>
          {(s) => (
            <>
              {s.cardId ? (
                <Link
                  href={`/admin/followup/cards/${s.cardId}`}
                  className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
                >
                  Open card<span className="sr-only"> of {s.fullName}</span>
                </Link>
              ) : null}
              <Link
                href={`/admin/followup/students/${s.id}`}
                className={buttonVariants({ size: 'sm' })}
              >
                Open student<span className="sr-only"> {s.fullName}</span>
              </Link>
            </>
          )}
        </StudentSearch>
      </div>
    </>
  );
}
