'use client';

import { useQueryClient } from '@tanstack/react-query';
import { KeyRound } from 'lucide-react';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { Field, NativeSelect, onSubmit } from '@/components/app/form';
import { Spinner, TaskStatus } from '@/components/app/loading';
import { errorMessage } from '@/components/app/states';
import { useVisitState } from '@/components/app/use-visit-state';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { apiDownload, errorCode, saveBlob } from '@/lib/api';
import { json } from '@/lib/query';
import type { StudentAccount, StudentAccountGroup } from '@/lib/types';

const ISSUE_ERRORS: Record<string, string> = {
  TOO_MANY_STUDENTS: 'At most 500 students per file. Narrow the selection (for example by class).',
  SELECTION_REQUIRED: 'Choose students, or a generation.',
};

/**
 * Issues temporary passwords in bulk: the selected students, or a generation (and class). The
 * downloaded CSV is the only copy of the passwords.
 */
export function IssueCredentialsDialog({
  selected,
  groups,
  defaults,
  onIssued,
}: {
  selected: StudentAccount[];
  groups: StudentAccountGroup[];
  defaults: { generationId: string; className: string };
  onIssued(): void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useVisitState(false);
  const [generationId, setGenerationId] = useState('');
  const [mode, setMode] = useState<'selected' | 'filter'>('filter');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** False when sending the same request again cannot help (nothing matched). */
  const [retryable, setRetryable] = useState(true);
  const [onlyPending, setOnlyPending] = useState(true);
  const form = useRef<HTMLFormElement>(null);

  const classes = groups.find((g) => g.generationId === generationId)?.classes ?? [];

  const submit = onSubmit(async (d) => {
    setBusy(true);
    setError(null);
    const body =
      mode === 'selected'
        ? { studentIds: selected.map((s) => s.id), onlyPending }
        : {
            generationId,
            ...(d.get('className') ? { className: String(d.get('className')) } : {}),
            onlyPending,
          };
    try {
      const { blob, filename, headers } = await apiDownload(
        '/admin/students/issue-credentials',
        json(body),
      );
      const count = Number(headers.get('X-Issued-Count') ?? 0);
      if (count === 0) {
        setRetryable(false);
        setError('No matching students needed credentials. Nothing was issued.');
        return;
      }
      saveBlob(blob, filename);
      toast.success(
        `Issued ${count} temporary passwords. Distribute the file securely, then delete it.`,
      );
      await queryClient.invalidateQueries({ queryKey: ['/admin'] });
      onIssued();
      setOpen(false);
    } catch (err) {
      const code = errorCode(err);
      setRetryable(true);
      setError((code && ISSUE_ERRORS[code]) ?? errorMessage(err));
    } finally {
      setBusy(false);
    }
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) {
          setMode(selected.length ? 'selected' : 'filter');
          setOnlyPending(true);
          setGenerationId(defaults.generationId || (groups[0]?.generationId ?? ''));
          setRetryable(true);
          setError(null);
        }
      }}
    >
      <DialogTrigger render={<Button />}>
        <KeyRound aria-hidden />
        Issue credentials
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <form ref={form} onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Issue temporary passwords</DialogTitle>
            <DialogDescription>
              Downloads a CSV with one temporary password per student. Passwords are shown only in
              this file, expire in 14 days, and must be changed at first sign-in.
            </DialogDescription>
          </DialogHeader>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Students</legend>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="mode"
                checked={mode === 'selected'}
                disabled={!selected.length}
                onChange={() => setMode('selected')}
              />
              Selected ({selected.length})
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="mode"
                checked={mode === 'filter'}
                onChange={() => setMode('filter')}
              />
              By generation and class
            </label>
          </fieldset>
          {mode === 'filter' ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Generation" required>
                {(p) => (
                  <NativeSelect
                    {...p}
                    name="generationId"
                    value={generationId}
                    onChange={(e) => setGenerationId(e.target.value)}
                  >
                    {groups.map((g) => (
                      <option key={g.generationId} value={g.generationId}>
                        {g.generationCode}
                      </option>
                    ))}
                  </NativeSelect>
                )}
              </Field>
              <Field label="Class">
                {(p) => (
                  <NativeSelect
                    {...p}
                    key={generationId}
                    name="className"
                    defaultValue={
                      generationId === defaults.generationId && classes.includes(defaults.className)
                        ? defaults.className
                        : ''
                    }
                  >
                    <option value="">All classes</option>
                    {classes.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            </div>
          ) : null}
          <label className="flex items-start gap-2 text-sm">
            <Checkbox
              checked={onlyPending}
              onCheckedChange={(v) => setOnlyPending(v === true)}
              className="mt-0.5"
            />
            <span>
              Only accounts still awaiting credentials
              <span className="block text-xs text-muted-foreground">
                Unticked, active students also get a new password and are signed out everywhere.
              </span>
            </span>
          </label>
          {/* No client time limit: giving up after the server issued the passwords would lose
              the only copy of the file. */}
          <TaskStatus
            running={busy}
            label="Generating passwords…"
            error={error}
            errorTitle="No file was issued"
            onRetry={retryable ? () => form.current?.requestSubmit() : undefined}
          />
          <DialogFooter>
            <Button
              type="submit"
              disabled={busy || (mode === 'filter' && !generationId)}
              aria-busy={busy || undefined}
            >
              {busy ? <Spinner /> : null}
              {busy ? 'Generating passwords…' : 'Issue and download CSV'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
