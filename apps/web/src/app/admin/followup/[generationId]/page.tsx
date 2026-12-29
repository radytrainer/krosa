'use client';

import type { FollowupBoard, FollowupCardSummary } from '@ssrs/shared';
import { ClipboardList } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useUrlState } from '@/components/admin/use-url-state';
import { BoardCard } from '@/components/followup/board-card';
import { ReadOnlyNotice } from '@/components/followup/labels';
import { NewFollowupButton } from '@/components/followup/new-followup';
import { Can } from '@/components/app/can';
import { NativeSelect } from '@/components/app/form';
import { PageSkeleton, useLoading } from '@/components/app/loading';
import { PageHeader } from '@/components/app/page-header';
import { EmptyState, ErrorState } from '@/components/app/states';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/auth';
import { plural } from '@/lib/format';
import { useApi } from '@/lib/query';
import { cn } from '@/lib/utils';

interface Column {
  key: string;
  label: string;
}

const MOVED_OUT: Column = { key: 'moved-out', label: 'Moved out' };

/** The class of a card, as a filter value and as its column while the card is open. */
function classColumn(className: string | null): Column {
  return className === null
    ? { key: 'no-class', label: 'No class' }
    : { key: `class:${className}`, label: `Class ${className}` };
}

function columnKey(card: FollowupCardSummary): string {
  return card.status === 'MOVED_OUT' ? MOVED_OUT.key : classColumn(card.student.className).key;
}

/** Filter values that are not a tutor's id. */
const MINE = 'me';
const NEEDS_TUTOR = 'none';

function tutorMatches(card: FollowupCardSummary, filter: string, myId: string | undefined) {
  if (!filter) return true;
  if (filter === NEEDS_TUTOR) return !card.tutor?.active;
  return card.tutor?.id === (filter === MINE ? myId : filter);
}

export default function FollowupBoardPage() {
  const { generationId } = useParams<{ generationId: string }>();
  const { me } = useAuth();
  const { values, set } = useUrlState(['class', 'tutor', 'label', 'state', 'column'] as const);
  const {
    data: board,
    error,
    refetch,
  } = useApi<FollowupBoard>(`/admin/followup/boards/${generationId}`);
  const loading = useLoading(!board);

  if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
  if (loading || !board) return <PageSkeleton columns={4} />;

  // A class only a card still has (null: no class) gets a column too.
  const classNames = new Set([...board.classes, ...board.cards.map((c) => c.student.className)]);
  const classes = [...classNames].map(classColumn);
  const tutors = new Map(board.cards.flatMap((c) => (c.tutor ? [[c.tutor.id, c.tutor]] : [])));

  // One choice per name: a label deleted and created again has another id on older cards.
  const byName = Map.groupBy(
    board.cards.flatMap((c) => c.labels),
    (l) => l.name.toLowerCase(),
  );
  const labels = [...byName.values()]
    .map((same) => ({ name: same[0]!.name, ids: new Set(same.map((l) => l.id)) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const chosenLabel = labels.find((l) => l.ids.has(values.label));

  const cards = board.cards.filter(
    (c) =>
      (!values.class || classColumn(c.student.className).key === values.class) &&
      (!values.state || c.status === values.state) &&
      (!values.label || c.labels.some((l) => chosenLabel?.ids.has(l.id))) &&
      tutorMatches(c, values.tutor, me?.id),
  );
  const columns = [
    ...(values.state === 'MOVED_OUT'
      ? []
      : classes.filter((c) => !values.class || c.key === values.class)),
    ...(values.state === 'OPEN' ? [] : [MOVED_OUT]),
  ].map((column) => ({ ...column, cards: cards.filter((c) => columnKey(c) === column.key) }));
  /** The one column a phone shows: the chosen one, else the first with a student. */
  const phoneColumn = (
    columns.find((c) => c.key === values.column) ??
    columns.find((c) => c.cards.length > 0) ??
    columns[0]
  )?.key;
  const filtered = !!(values.class || values.tutor || values.label || values.state);

  return (
    <>
      <PageHeader
        back={{ href: '/admin/followup', label: 'Follow-up' }}
        title={`Follow-up ${board.code}`}
        description={`${board.name} · ${board.open} open · ${board.movedOut} moved out`}
        actions={
          board.readOnly ? null : (
            <Can permission={['followup.create', 'students.search']}>
              <NewFollowupButton />
            </Can>
          )
        }
      />
      {board.readOnly ? <ReadOnlyNotice /> : null}

      {board.cards.length === 0 ? (
        <EmptyState
          icon={<ClipboardList className="size-8" />}
          title="No students in follow-up"
          description={
            board.readOnly ? undefined : 'Add a student with “New follow-up”, with the reason.'
          }
        />
      ) : (
        <>
          <div className="mb-4 grid gap-2 sm:flex sm:flex-wrap">
            <NativeSelect
              aria-label="Class"
              className="sm:w-40"
              value={values.class}
              onChange={(e) => set({ class: e.target.value })}
            >
              <option value="">All classes</option>
              {classes.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="Tutor"
              className="sm:w-64"
              value={values.tutor}
              onChange={(e) => set({ tutor: e.target.value })}
            >
              <option value="">All tutors</option>
              {me?.role?.code === 'TRAINER' ? <option value={MINE}>My students</option> : null}
              <option value={NEEDS_TUTOR}>No tutor or needs a new tutor</option>
              {[...tutors.values()].map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                  {t.active ? '' : ' (inactive)'}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="Label"
              className="sm:w-48"
              value={values.label}
              disabled={labels.length === 0 && !values.label}
              onChange={(e) => set({ label: e.target.value })}
            >
              <option value="">All labels</option>
              {/* Taken off its last card since: still what the address asks for. */}
              {values.label && !chosenLabel ? (
                <option value={values.label}>A label on no card here</option>
              ) : null}
              {labels.map((l) => (
                <option
                  key={l.name.toLowerCase()}
                  value={l === chosenLabel ? values.label : [...l.ids][0]}
                >
                  {l.name}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="Open or moved out"
              className="sm:w-48"
              value={values.state}
              onChange={(e) => set({ state: e.target.value })}
            >
              <option value="">Open and moved out</option>
              <option value="OPEN">Open</option>
              <option value="MOVED_OUT">Moved out</option>
            </NativeSelect>
            {filtered ? (
              <Button
                variant="ghost"
                onClick={() =>
                  set({ class: null, tutor: null, label: null, state: null, column: null })
                }
              >
                Clear filters
              </Button>
            ) : null}
          </div>
          <p className="mb-3 text-sm text-muted-foreground" role="status">
            {plural(cards.length, 'student')}
            {filtered ? ' with these filters' : ''}
          </p>

          <NativeSelect
            aria-label="Column shown"
            className="mb-3 md:hidden"
            value={phoneColumn}
            onChange={(e) => set({ column: e.target.value })}
          >
            {columns.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label} ({c.cards.length})
              </option>
            ))}
          </NativeSelect>
          <div className="md:flex md:items-start md:gap-4 md:overflow-x-auto md:p-1 md:pb-3">
            {columns.map((c) => (
              <section
                key={c.key}
                aria-label={c.label}
                className={cn(
                  'space-y-3 rounded-xl bg-muted/50 p-3 md:block md:w-72 md:shrink-0',
                  c.key !== phoneColumn && 'hidden',
                )}
              >
                <h2 className="flex items-center justify-between gap-2 text-sm font-semibold">
                  {c.label}
                  <span className="text-muted-foreground tabular-nums">{c.cards.length}</span>
                </h2>
                {c.cards.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No students here.</p>
                ) : (
                  <ul className="space-y-2">
                    {c.cards.map((card) => (
                      <BoardCard
                        key={card.id}
                        card={card}
                        className={
                          c.key === MOVED_OUT.key ? classColumn(card.student.className).label : null
                        }
                      />
                    ))}
                  </ul>
                )}
              </section>
            ))}
          </div>
        </>
      )}
    </>
  );
}
