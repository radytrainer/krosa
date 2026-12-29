'use client';

import type { FollowupCard, FollowupTutor } from '@ssrs/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Archive, Pencil, Undo2, UserRoundCog } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { ReasonForm } from '@/components/followup/reason-form';
import { commentError, followupError } from '@/components/followup/text';
import { Confirm } from '@/components/app/confirm';
import { Field, NativeSelect, onSubmit } from '@/components/app/form';
import { Spinner } from '@/components/app/loading';
import { ErrorState, LoadingRows } from '@/components/app/states';
import { useVisitState } from '@/components/app/use-visit-state';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { apiFetch } from '@/lib/api';
import { apiKey, json, useApi } from '@/lib/query';

/**
 * One change of a card. The answer is the changed card and goes into the cache as it is: asking for
 * the card again would record another opening in the audit log.
 */
function useCardChange(cardId: string, success: string) {
  const queryClient = useQueryClient();
  const path = `/admin/followup/cards/${cardId}`;
  return useMutation<FollowupCard, Error, { route?: string; init: RequestInit }>({
    mutationFn: ({ route = '', init }) => apiFetch<FollowupCard>(`${path}${route}`, init),
    onSuccess: (card, { route }) => {
      queryClient.setQueryData(apiKey(path), card);
      // The comment thread shows the moves.
      if (route === '/move') {
        void queryClient.invalidateQueries({ queryKey: apiKey(`${path}/events`) });
      }
      void queryClient.invalidateQueries({ queryKey: apiKey('/admin/followup/boards') });
      toast.success(success);
    },
  });
}

export function MoveCardButton({ card }: { card: FollowupCard }) {
  const open = card.status === 'OPEN';
  // Kept from when the dialog opened: the card changes before the dialog has closed, and its words
  // and button must not turn into the opposite move meanwhile.
  const [out, setOut] = useState(open);
  const move = useCardChange(card.id, out ? 'Moved out.' : 'Moved back to the board.');
  return (
    <Confirm
      trigger={
        <Button variant="outline">
          {open ? <Archive aria-hidden /> : <Undo2 aria-hidden />}
          {open ? 'Move out' : 'Move back'}
        </Button>
      }
      onOpenChange={(shown) => {
        if (shown) setOut(open);
      }}
      title={
        out
          ? `Move ${card.student.fullName} out of follow-up?`
          : `Move ${card.student.fullName} back to follow-up?`
      }
      description={
        out
          ? 'The card goes to the “Moved out” column. Its reason, tutor, comments and files are kept, and it can be moved back.'
          : 'The card goes back to the column of the student’s class, with its reason, tutor, comments and files.'
      }
      confirmLabel={out ? 'Move out' : 'Move back'}
      onConfirm={() =>
        move
          .mutateAsync({ route: '/move', init: json({ to: out ? 'MOVED_OUT' : 'OPEN' }) })
          .catch((e: unknown) => toast.error(followupError(e)))
      }
    />
  );
}

export function EditReasonButton({ card }: { card: FollowupCard }) {
  const [open, setOpen] = useVisitState(false);
  const save = useCardChange(card.id, 'Reason changed.');
  const change = (next: boolean) => {
    if (save.isPending) return;
    setOpen(next);
    save.reset();
  };
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => change(true)}>
        <Pencil aria-hidden />
        Edit reason
      </Button>
      <Dialog open={open} onOpenChange={change}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Edit the reason</DialogTitle>
            <DialogDescription>The new reason replaces this one on the card.</DialogDescription>
          </DialogHeader>
          <ReasonForm
            initial={{ doc: card.reasonDoc, body: card.reason }}
            submitLabel="Save reason"
            pending={save.isPending}
            error={save.error ? commentError(save.error) : null}
            onSave={(doc) =>
              save.mutate({ init: json({ doc }, 'PATCH') }, { onSuccess: () => setOpen(false) })
            }
            onCancel={() => change(false)}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

export function AssignTutorButton({ card }: { card: FollowupCard }) {
  const [open, setOpen] = useVisitState(false);
  const save = useCardChange(card.id, 'Tutor changed.');
  const change = (next: boolean) => {
    if (save.isPending) return;
    setOpen(next);
    save.reset();
  };
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => change(true)}>
        <UserRoundCog aria-hidden />
        {card.tutor ? 'Change tutor' : 'Assign tutor'}
      </Button>
      <Dialog open={open} onOpenChange={change}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{card.tutor ? 'Change the tutor' : 'Assign a tutor'}</DialogTitle>
            <DialogDescription>
              One Trainer looks after this student. Every Trainer can still open the card.
            </DialogDescription>
          </DialogHeader>
          <TutorForm
            current={card.tutor}
            pending={save.isPending}
            error={save.error ? followupError(save.error) : null}
            onSave={(tutorId) =>
              save.mutate(
                { route: '/tutor', init: json({ tutorId }, 'PUT') },
                { onSuccess: () => setOpen(false) },
              )
            }
            onCancel={() => change(false)}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

function TutorForm({
  current,
  pending,
  error,
  onSave,
  onCancel,
}: {
  current: FollowupTutor | null;
  pending: boolean;
  error: string | null;
  onSave(tutorId: string | null): void;
  onCancel(): void;
}) {
  const tutors = useApi<FollowupTutor[]>('/admin/followup/tutors', { staleTime: 0 });
  const currentId = current?.id ?? '';
  const [tutorId, setTutorId] = useState(currentId);
  if (tutors.error) {
    return <ErrorState error={tutors.error} onRetry={() => tutors.refetch()} />;
  }
  if (!tutors.data) return <LoadingRows rows={1} label="Loading trainers" />;
  const listed = tutors.data.some((t) => t.id === currentId);
  return (
    <form className="space-y-4" onSubmit={onSubmit(() => onSave(tutorId || null))}>
      <Field
        label="Tutor"
        error={error}
        hint={tutors.data.length ? undefined : 'There is no active Trainer account yet.'}
      >
        {(f) => (
          <NativeSelect
            {...f}
            value={tutorId}
            disabled={pending}
            onChange={(e) => setTutorId(e.target.value)}
          >
            <option value="">No tutor</option>
            {current && !listed ? (
              <option value={current.id} disabled>
                {current.name} (inactive)
              </option>
            ) : null}
            {tutors.data.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={pending || tutorId === currentId}
          aria-busy={pending || undefined}
        >
          {pending ? <Spinner /> : null}
          Save tutor
        </Button>
      </DialogFooter>
    </form>
  );
}
