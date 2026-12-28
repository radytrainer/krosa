import type {
  CreateFollowupLabelBody,
  FollowupCard,
  FollowupLabel,
  FollowupLabelItem,
} from '@ssrs/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, apiFetch } from '@/lib/api';
import { apiKey, json, qs, useApi } from '@/lib/query';

const LABELS = '/admin/followup/labels';

/** Every label with the number of cards it is on, asked for each time the list opens. */
export function useLabels(open: boolean) {
  return useApi<FollowupLabelItem[]>(open ? LABELS : null, { staleTime: 0 });
}

const byName = (a: FollowupLabel, b: FollowupLabel) => a.name.localeCompare(b.name);

/** Creating, deleting, putting on and taking off, one at a time. */
export function useLabelChanges(cardId: string) {
  const queryClient = useQueryClient();
  const cardPath = `/admin/followup/cards/${cardId}`;

  /** The card is changed in the cache: asking for it again would record another opening. */
  const setOnCard = (change: (labels: FollowupLabel[]) => FollowupLabel[]) =>
    queryClient.setQueryData<FollowupCard>(
      apiKey(cardPath),
      (card) => card && { ...card, labels: change(card.labels) },
    );
  const without = (id: string) => (labels: FollowupLabel[]) => labels.filter((l) => l.id !== id);
  const putOn = async (label: FollowupLabel) => {
    await apiFetch(`${cardPath}/labels/${label.id}`, { method: 'PUT' });
    const { id, name, color } = label;
    setOnCard((labels) => [...without(id)(labels), { id, name, color }].sort(byName));
  };

  type Change =
    | { action: 'create'; body: CreateFollowupLabelBody }
    | { action: 'add' | 'remove'; label: FollowupLabel }
    /** `cards` as the user saw it: the server refuses when it is another number now. */
    | { action: 'delete'; label: FollowupLabelItem };
  return useMutation<void, Error, Change>({
    mutationFn: async (change) => {
      if (change.action === 'create') {
        await putOn(await apiFetch<FollowupLabel>(LABELS, json(change.body)));
      } else if (change.action === 'add') {
        await putOn(change.label);
      } else {
        const { id } = change.label;
        if (change.action === 'delete') {
          await apiFetch(`${LABELS}/${id}${qs({ cards: change.label.cards })}`, {
            method: 'DELETE',
          }).catch((e: unknown) => {
            // Someone else deleted it already: done.
            if (!(e instanceof ApiError && e.status === 404)) throw e;
          });
        } else {
          await apiFetch(`${cardPath}/labels/${id}`, { method: 'DELETE' });
        }
        setOnCard(without(id));
      }
    },
    // After a refusal too: someone else may have created or deleted the label.
    onSettled: () => {
      for (const path of [LABELS, `${cardPath}/events`, '/admin/followup/boards']) {
        void queryClient.invalidateQueries({ queryKey: apiKey(path) });
      }
    },
  });
}
export type LabelChange = ReturnType<typeof useLabelChanges>;
