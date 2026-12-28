'use client';

import {
  FOLLOWUP_CARD_LABELS_MAX,
  FOLLOWUP_LABELS_MAX,
  FOLLOWUP_LABEL_COLORS,
  FOLLOWUP_LABEL_NAME_MAX,
  type FollowupCard,
  type FollowupLabelColor,
  type FollowupLabelItem,
} from '@ssrs/shared';
import { Check, Plus, Tag, X } from 'lucide-react';
import { useId, useRef, useState, type RefObject } from 'react';
import { toast } from 'sonner';
import { LABEL_COLORS, LabelChip } from '@/components/followup/label-chips';
import { charCount, followupError } from '@/components/followup/text';
import { useLabelChanges, useLabels, type LabelChange } from '@/components/followup/use-labels';
import { useCan } from '@/components/app/can';
import { Spinner } from '@/components/app/loading';
import { ErrorState, LoadingRows } from '@/components/app/states';
import { useVisitState } from '@/components/app/use-visit-state';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover';
import { plural } from '@/lib/format';
import { cn } from '@/lib/utils';

/** The labels of a card; whoever may change them takes one off or opens the list of all labels. */
export function CardLabels({ card }: { card: FollowupCard }) {
  const canChange = useCan('followup.labels') && !card.readOnly;
  const change = useLabelChanges(card.id);
  const [open, setOpen] = useVisitState(false);
  /** Where the focus goes when the button it was on is gone. */
  const addButton = useRef<HTMLButtonElement>(null);
  /** Kept beside the list, not in it: the list closes when this dialog opens. */
  const [deleting, setDeleting] = useVisitState<FollowupLabelItem | null>(null);

  return (
    <section aria-label="Labels" className="flex flex-wrap items-center gap-1.5">
      {card.labels.length > 0 ? (
        <ul className="contents" aria-label="Labels on this card">
          {card.labels.map((l) => (
            <li key={l.id} className="max-w-full">
              <LabelChip label={l} className={cn('min-h-7', canChange && 'py-0 pr-0.5')}>
                {canChange ? (
                  <button
                    type="button"
                    aria-label={`Remove label ${l.name}`}
                    title="Remove"
                    aria-disabled={change.isPending || undefined}
                    className="ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded outline-none hover:bg-black/20 focus-visible:ring-2 focus-visible:ring-current aria-disabled:opacity-50"
                    onClick={() => {
                      if (change.isPending) return;
                      change.mutate(
                        { action: 'remove', label: l },
                        {
                          onSuccess: () => addButton.current?.focus(),
                          onError: (e) => toast.error(followupError(e)),
                        },
                      );
                    }}
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                ) : null}
              </LabelChip>
            </li>
          ))}
        </ul>
      ) : canChange ? null : (
        <p className="text-sm text-muted-foreground">No labels</p>
      )}
      {canChange ? (
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (next) change.reset();
          }}
        >
          <PopoverTrigger ref={addButton} render={<Button variant="outline" size="sm" />}>
            <Plus aria-hidden />
            Add label
          </PopoverTrigger>
          <PopoverContent className="w-80 space-y-3">
            <PopoverTitle>Labels</PopoverTitle>
            <LabelPicker
              card={card}
              change={change}
              onDelete={(label) => {
                setOpen(false);
                setDeleting(label);
              }}
            />
          </PopoverContent>
        </Popover>
      ) : null}
      <DeleteLabelDialog
        label={deleting}
        change={change}
        finalFocus={addButton}
        onClose={() => setDeleting(null)}
      />
    </section>
  );
}

/** As the server compares names: without capitals and without outer or double spaces. */
const tidy = (name: string) => name.normalize('NFC').trim().replace(/\s+/g, ' ');
const same = (name: string) => tidy(name).toLowerCase();

function LabelPicker({
  card,
  change,
  onDelete,
}: {
  card: FollowupCard;
  change: LabelChange;
  /** Asks before a label is deleted that is on a card. */
  onDelete(label: FollowupLabelItem): void;
}) {
  const labels = useLabels(true);
  const field = useRef<HTMLInputElement>(null);
  const hint = useId();
  const [search, setSearch] = useState('');
  const [color, setColor] = useState<FollowupLabelColor>('blue');

  if (labels.error && !labels.data) {
    return <ErrorState error={labels.error} onRetry={() => labels.refetch()} />;
  }
  if (!labels.data) return <LoadingRows rows={3} label="Loading labels" />;

  const name = tidy(search);
  const found = labels.data.filter((l) => same(l.name).includes(same(search)));
  const on = new Set(card.labels.map((l) => l.id));
  const full = on.size >= FOLLOWUP_CARD_LABELS_MAX;
  const isNew = name !== '' && !labels.data.some((l) => same(l.name) === same(search));
  const tooLong = charCount(name) > FOLLOWUP_LABEL_NAME_MAX;
  const tooMany = labels.data.length >= FOLLOWUP_LABELS_MAX;
  const busy = change.isPending;

  return (
    <>
      <div className="space-y-1.5">
        <Input
          ref={field}
          aria-label="Search or type a new label"
          aria-describedby={hint}
          placeholder="Search or type a new label"
          autoComplete="off"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            if (change.error) change.reset();
          }}
        />
        <p id={hint} className="text-xs text-muted-foreground">
          Do not use student names in labels.
        </p>
      </div>
      {change.error ? (
        <p role="alert" className="text-xs text-destructive">
          {followupError(change.error)}
        </p>
      ) : null}
      {full ? (
        <p className="text-xs text-muted-foreground">
          This card has {FOLLOWUP_CARD_LABELS_MAX} labels, the most a card can have. Take one off
          before adding another.
        </p>
      ) : null}
      {found.length > 0 ? (
        <ul className="relative max-h-56 space-y-0.5 overflow-y-auto p-0.5" aria-label="All labels">
          {found.map((l) => {
            const checked = on.has(l.id);
            return (
              <li key={l.id} className="flex items-center gap-1">
                <button
                  type="button"
                  aria-pressed={checked}
                  aria-disabled={busy || undefined}
                  disabled={full && !checked}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 aria-disabled:opacity-50"
                  onClick={() => {
                    if (!busy) change.mutate({ action: checked ? 'remove' : 'add', label: l });
                  }}
                >
                  <Check className={cn('size-4 shrink-0', !checked && 'invisible')} aria-hidden />
                  <LabelChip label={l} />
                </button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Delete label ${l.name} everywhere`}
                  title="Delete everywhere"
                  disabled={busy || labels.isFetching}
                  focusableWhenDisabled
                  className="aria-disabled:opacity-50"
                  onClick={() => {
                    if (l.cards > 0) onDelete(l);
                    else {
                      change.mutate(
                        { action: 'delete', label: l },
                        { onSuccess: () => field.current?.focus() },
                      );
                    }
                  }}
                >
                  <X aria-hidden />
                </Button>
              </li>
            );
          })}
        </ul>
      ) : isNew ? null : (
        <p className="flex items-center gap-2 text-muted-foreground">
          <Tag className="size-4 shrink-0" aria-hidden />
          No labels yet. Type a name to create the first one.
        </p>
      )}
      {isNew ? (
        <div className="space-y-2 border-t pt-3">
          <ColorChoice value={color} onChange={setColor} />
          <Button
            className="h-auto min-h-8 w-full py-1 whitespace-normal aria-disabled:opacity-50"
            focusableWhenDisabled={busy}
            disabled={busy || tooLong || tooMany || full}
            aria-busy={busy || undefined}
            onClick={() =>
              change.mutate(
                { action: 'create', body: { name, color } },
                {
                  onSuccess: () => {
                    setSearch('');
                    field.current?.focus();
                  },
                },
              )
            }
          >
            {busy ? <Spinner /> : <Plus aria-hidden />}
            <span className="min-w-0 wrap-anywhere">Create “{name}”</span>
          </Button>
          {tooLong || tooMany ? (
            <p role="alert" className="text-xs text-destructive">
              {tooLong
                ? `A label has at most ${FOLLOWUP_LABEL_NAME_MAX} characters.`
                : `There are already ${FOLLOWUP_LABELS_MAX} labels. Delete one that is no longer needed first.`}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function ColorChoice({
  value,
  onChange,
}: {
  value: FollowupLabelColor;
  onChange(color: FollowupLabelColor): void;
}) {
  const name = useId();
  return (
    <fieldset>
      <legend className="mb-1.5 text-xs text-muted-foreground">Colour</legend>
      <div className="grid grid-cols-5 gap-1.5">
        {FOLLOWUP_LABEL_COLORS.map((color) => (
          <label
            key={color}
            className={cn(
              'relative flex h-7 cursor-pointer items-center justify-center rounded-md text-xs font-medium has-checked:ring-2 has-checked:ring-foreground has-checked:ring-offset-2 has-focus-visible:ring-3 has-focus-visible:ring-ring',
              LABEL_COLORS[color].className,
            )}
          >
            <input
              type="radio"
              name={name}
              value={color}
              checked={value === color}
              className="absolute inset-0 cursor-pointer opacity-0"
              onChange={() => onChange(color)}
            />
            {LABEL_COLORS[color].label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function DeleteLabelDialog({
  label,
  change,
  finalFocus,
  onClose,
}: {
  label: FollowupLabelItem | null;
  change: LabelChange;
  finalFocus: RefObject<HTMLButtonElement | null>;
  onClose(): void;
}) {
  // Kept while the dialog fades out, so its words do not disappear first.
  const [shown, setShown] = useState(label);
  if (label && label !== shown) setShown(label);
  const busy = change.isPending;
  return (
    <AlertDialog open={label !== null} onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this label everywhere?</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">
            “{shown?.name}” is taken off {plural(shown?.cards ?? 0, 'card')} and can no longer be
            chosen. This cannot be undone. The history of each card keeps it, and boards that are
            read-only still show it.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button
            variant="destructive"
            disabled={busy}
            focusableWhenDisabled
            className="aria-disabled:opacity-50"
            aria-busy={busy || undefined}
            onClick={() => {
              if (!label) return;
              change.mutate(
                { action: 'delete', label },
                {
                  onSuccess: () => toast.success('Label deleted.'),
                  onError: (e) => toast.error(followupError(e)),
                  onSettled: onClose,
                },
              );
            }}
          >
            {busy ? <Spinner /> : null}
            Delete label
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
