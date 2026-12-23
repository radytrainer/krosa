'use client';

import { useQuery } from '@tanstack/react-query';
import { ImageOff, Trash2, Upload } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { Confirm } from '@/components/app/confirm';
import { Field, fieldErrors } from '@/components/app/form';
import { useCan } from '@/components/app/can';
import { PageHeader, Section } from '@/components/app/page-header';
import { PageSkeleton, Spinner, useLoading } from '@/components/app/loading';
import { ErrorState } from '@/components/app/states';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError, apiDownload, apiFetch } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { json, useApi, useApiMutation } from '@/lib/query';
import type { TranscriptSettingsView } from '@/lib/types';

const PATH = '/admin/transcript-settings';
const TEXT_MAX = 200;
const MAX_BYTES = 1024 * 1024;
const TYPES = ['image/png', 'image/jpeg'];

function textProblem(value: string, required: boolean): string | null {
  const v = value.trim();
  if (!v) return required ? 'Required.' : null;
  if (v.length > TEXT_MAX) return `At most ${TEXT_MAX} characters.`;
  return null;
}

/** Signer name, title and place. */
function SignerForm({ settings }: { settings: TranscriptSettingsView }) {
  const canEdit = useCan('transcripts.manage');
  const [name, setName] = useState(settings.signerName ?? '');
  const [title, setTitle] = useState(settings.signerTitle ?? '');
  const [place, setPlace] = useState(settings.place);
  const save = useApiMutation(
    () =>
      apiFetch<TranscriptSettingsView>(
        PATH,
        json(
          {
            signerName: name.trim() || null,
            signerTitle: title.trim() || null,
            place: place.trim(),
          },
          'PUT',
        ),
      ),
    { success: 'Transcript settings saved.', invalidate: [PATH] },
  );
  const server = fieldErrors(save.error);
  const errors = {
    signerName: textProblem(name, false) ?? server['signerName'],
    signerTitle: textProblem(title, false) ?? server['signerTitle'],
    place: textProblem(place, true) ?? server['place'],
  };
  const invalid = Boolean(
    textProblem(name, false) || textProblem(title, false) || textProblem(place, true),
  );
  const changed =
    name.trim() !== (settings.signerName ?? '') ||
    title.trim() !== (settings.signerTitle ?? '') ||
    place.trim() !== settings.place;

  return (
    <form
      className="max-w-lg space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!invalid && changed) save.mutate(undefined);
      }}
    >
      <Field label="Signer name" hint="Printed in bold above the title." error={errors.signerName}>
        {(p) => (
          <Input
            {...p}
            value={name}
            readOnly={!canEdit}
            maxLength={TEXT_MAX + 50}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <Field label="Signer title" hint="For example: Education Manager." error={errors.signerTitle}>
        {(p) => (
          <Input
            {...p}
            value={title}
            readOnly={!canEdit}
            maxLength={TEXT_MAX + 50}
            onChange={(e) => setTitle(e.target.value)}
          />
        )}
      </Field>
      <Field label="Place" required hint="Printed as “In {place}, {date}”." error={errors.place}>
        {(p) => (
          <Input
            {...p}
            value={place}
            readOnly={!canEdit}
            maxLength={TEXT_MAX + 50}
            onChange={(e) => setPlace(e.target.value)}
          />
        )}
      </Field>
      <div className="flex flex-wrap items-center gap-3">
        {canEdit ? (
          <Button
            type="submit"
            disabled={!changed || invalid || save.isPending}
            aria-busy={save.isPending || undefined}
          >
            {save.isPending ? <Spinner /> : null}
            {changed ? 'Save' : 'No changes'}
          </Button>
        ) : null}
        {settings.updatedAt ? (
          <span className="text-xs text-muted-foreground">
            Last changed {formatDateTime(settings.updatedAt)}
          </span>
        ) : null}
      </div>
    </form>
  );
}

/**
 * The stored signature, fetched with the session (never a public URL). The Blob URL is made when
 * the image element attaches and revoked by the ref cleanup: when a new signature replaces it
 * (new blob, new ref callback), when it is removed (this component unmounts) and when the page
 * closes. Strict Mode's detach/attach makes a fresh URL, so a revoked one is never shown.
 */
function SignaturePreview({ version }: { version: string }) {
  const image = useQuery({
    queryKey: ['transcript-signature-preview', version],
    queryFn: async () =>
      (await apiDownload(`${PATH}/signature`, { headers: { Accept: 'image/png' } })).blob,
    gcTime: 0,
    staleTime: 0,
  });
  const blob = image.data ?? null;
  const attach = useCallback(
    (img: HTMLImageElement | null) => {
      if (!img || !blob) return undefined;
      const url = URL.createObjectURL(blob);
      img.src = url;
      return () => {
        img.removeAttribute('src');
        URL.revokeObjectURL(url);
      };
    },
    [blob],
  );

  if (image.error) return <ErrorState error={image.error} onRetry={() => image.refetch()} />;
  if (!blob) return <Skeleton className="h-24 w-32" aria-label="Loading the signature" />;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- a local Blob URL, not an optimizable asset
    <img
      ref={attach}
      alt="Current signature"
      className="h-24 max-w-full rounded-md bg-white object-contain p-1 ring-1 ring-foreground/10"
    />
  );
}

function SignatureCard({ settings }: { settings: TranscriptSettingsView }) {
  const canEdit = useCan('transcripts.manage');
  const input = useRef<HTMLInputElement>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const upload = useApiMutation(
    (file: File) => {
      const body = new FormData();
      body.append('file', file);
      return apiFetch<TranscriptSettingsView>(`${PATH}/signature`, { method: 'PUT', body });
    },
    { success: 'Signature saved.', invalidate: [PATH] },
  );
  const remove = useApiMutation(() => apiFetch(`${PATH}/signature`, { method: 'DELETE' }), {
    success: 'Signature removed.',
    invalidate: [PATH],
  });

  const pick = (file: File | undefined) => {
    if (input.current) input.current.value = '';
    if (!file) return;
    if (!TYPES.includes(file.type)) {
      setFileError('Choose a PNG or JPEG image.');
      return;
    }
    if (file.size > MAX_BYTES) {
      setFileError('The image is larger than 1 MB. Use a smaller one.');
      return;
    }
    setFileError(null);
    upload.mutate(file);
  };

  const uploadError =
    upload.error instanceof ApiError && upload.error.code === 'SIGNATURE_INVALID'
      ? 'This file is not a usable PNG or JPEG (or is larger than 3000 × 3000 pixels).'
      : upload.error instanceof ApiError && upload.error.status === 413
        ? 'The image is larger than 1 MB. Use a smaller one.'
        : null;
  const busy = upload.isPending || remove.isPending;

  return (
    <Card size="sm" className="max-w-lg">
      <CardHeader>
        <CardTitle>Signature</CardTitle>
        <CardDescription>
          PNG or JPEG, at most 1 MB. A transparent PNG looks best. It is printed under the
          signer&apos;s title on every transcript.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {settings.hasSignature ? (
          <div className="space-y-1">
            <SignaturePreview version={settings.updatedAt ?? 'none'} />
            {settings.signatureWidth && settings.signatureHeight ? (
              <p className="text-xs text-muted-foreground">
                {settings.signatureWidth} × {settings.signatureHeight} pixels
              </p>
            ) : null}
          </div>
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <ImageOff className="size-4" aria-hidden />
            No signature. Transcripts are printed without one.
          </p>
        )}
        <input
          ref={input}
          id="signature-file"
          type="file"
          accept="image/png,image/jpeg"
          className="sr-only"
          tabIndex={-1}
          aria-hidden
          onChange={(e) => pick(e.target.files?.[0])}
        />
        <div className={canEdit ? 'flex flex-wrap gap-2' : 'hidden'}>
          <Button
            variant={settings.hasSignature ? 'outline' : 'default'}
            disabled={busy}
            aria-busy={upload.isPending || undefined}
            onClick={() => input.current?.click()}
          >
            {upload.isPending ? <Spinner /> : <Upload aria-hidden />}
            {settings.hasSignature ? 'Replace signature' : 'Upload signature'}
          </Button>
          {settings.hasSignature ? (
            <Confirm
              trigger={
                <Button variant="outline" disabled={busy}>
                  <Trash2 aria-hidden />
                  Remove
                </Button>
              }
              title="Remove the signature?"
              description="It is deleted from the server. Transcripts exported from now on have no signature until you upload one again. Files already exported do not change."
              confirmLabel="Remove signature"
              destructive
              onConfirm={() => remove.mutateAsync(undefined)}
            />
          ) : null}
        </div>
        {fileError || uploadError ? (
          <Alert variant="destructive" role="alert">
            <AlertTitle>Signature not saved</AlertTitle>
            <AlertDescription>{fileError ?? uploadError}</AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}

export default function TranscriptSettingsPage() {
  const settings = useApi<TranscriptSettingsView>(PATH);
  const loading = useLoading(!settings.data);
  const header = (
    <PageHeader
      title="Transcript settings"
      description="Who signs the transcripts, where they are issued, and the signature image. Used by every transcript export."
    />
  );
  if (settings.error) {
    return (
      <>
        {header}
        <ErrorState error={settings.error} onRetry={() => settings.refetch()} />
      </>
    );
  }
  if (loading || !settings.data) return <PageSkeleton />;
  const s = settings.data;
  return (
    <>
      {header}
      <div className="space-y-8">
        <Section title="Signer and place">
          <SignerForm key={s.updatedAt ?? 'new'} settings={s} />
        </Section>
        <Section title="Signature image">
          <SignatureCard settings={s} />
        </Section>
      </div>
    </>
  );
}
