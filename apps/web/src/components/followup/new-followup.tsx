'use client';

import type { CreateFollowupCardBody, FollowupCard, FollowupStudent } from '@ssrs/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { ReasonForm } from '@/components/followup/reason-form';
import { StudentSearch } from '@/components/followup/student-search';
import { existingCardId, followupError, studentLine } from '@/components/followup/text';
import { useVisitState } from '@/components/app/use-visit-state';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { apiFetch } from '@/lib/api';
import { apiKey, json } from '@/lib/query';
import { cn } from '@/lib/utils';

/**
 * Adds a student to follow-up, then opens the card. Without `student`, the dialog starts with a
 * search; a student who already has a card gets a link to it instead.
 */
export function NewFollowupButton({
  student,
  disabled,
}: {
  student?: FollowupStudent;
  disabled?: boolean;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [open, setOpen] = useVisitState(false);
  const [picked, setPicked] = useVisitState<FollowupStudent | null>(null);
  const chosen = student ?? picked;

  const add = useMutation<FollowupCard, Error, CreateFollowupCardBody>({
    mutationFn: (body) => apiFetch<FollowupCard>('/admin/followup/cards', json(body)),
    onSuccess: (card) => {
      toast.success('Added to follow-up.');
      setOpen(false);
      router.push(`/admin/followup/cards/${card.id}`);
      for (const path of ['/admin/followup/boards', '/admin/followup/students']) {
        void queryClient.invalidateQueries({ queryKey: apiKey(path) });
      }
    },
  });
  const cardId = existingCardId(add.error);

  const change = (next: boolean) => {
    if (add.isPending) return;
    setOpen(next);
    setPicked(null);
    add.reset();
  };

  return (
    <>
      <Button disabled={disabled} onClick={() => change(true)}>
        <Plus aria-hidden />
        {student ? 'Add to follow-up' : 'New follow-up'}
      </Button>
      <Dialog open={open} onOpenChange={change}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{student ? 'Add to follow-up' : 'New follow-up'}</DialogTitle>
            <DialogDescription>
              {chosen
                ? 'Say why this student needs follow-up. Staff see it; students never do.'
                : 'Find the student. The card goes on the board of their generation.'}
            </DialogDescription>
          </DialogHeader>
          {chosen ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/50 px-3 py-2">
                <div className="min-w-0">
                  <p className="font-medium break-words">{chosen.fullName}</p>
                  <p className="text-xs text-muted-foreground">
                    <span className="font-mono">{chosen.studentCode}</span> · {studentLine(chosen)}
                  </p>
                </div>
                {student ? null : (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={add.isPending}
                    onClick={() => {
                      setPicked(null);
                      add.reset();
                    }}
                  >
                    Change student
                  </Button>
                )}
              </div>
              <ReasonForm
                submitLabel="Add to follow-up"
                pending={add.isPending}
                error={
                  add.error ? (
                    <>
                      {followupError(add.error)}{' '}
                      {cardId ? (
                        <Link href={`/admin/followup/cards/${cardId}`} className="underline">
                          Open the card
                        </Link>
                      ) : null}
                    </>
                  ) : null
                }
                onSave={(reason) => add.mutate({ studentId: chosen.id, reason })}
                onCancel={() => change(false)}
              />
            </>
          ) : (
            <StudentSearch>
              {(s) =>
                s.cardId ? (
                  <Link
                    href={`/admin/followup/cards/${s.cardId}`}
                    className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
                  >
                    Open card<span className="sr-only"> of {s.fullName}</span>
                  </Link>
                ) : (
                  <Button size="sm" onClick={() => setPicked(s)}>
                    Choose<span className="sr-only"> {s.fullName}</span>
                  </Button>
                )
              }
            </StudentSearch>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
