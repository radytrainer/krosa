'use client';

import { renderNotice, type ChatNotificationKind } from '@ssrs/shared';
import { Send } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Confirm } from '@/components/app/confirm';
import { ErrorState, LoadingRows } from '@/components/app/states';
import { Button } from '@/components/ui/button';
import { apiFetch, errorCode } from '@/lib/api';
import { apiKey, useApi, useApiMutation } from '@/lib/query';
import type { GroupChatView, TermClasses, TermDetail } from '@/lib/types';

const timeOnly = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });

/** True until `at` passes; re-renders when it does. */
function useBefore(at: string | null | undefined): boolean {
  const time = at ? new Date(at).getTime() : 0;
  // A time already past on the first render counts as passed at once: no flash of "disabled".
  // (Date.now() cannot run in the render body itself: react-hooks/purity.)
  const [passed, setPassed] = useState<number | null>(() => (time <= Date.now() ? time : null));
  useEffect(() => {
    const left = time - Date.now();
    if (left <= 0 && passed === time) return;
    // Capped so a far-off time never overflows setTimeout.
    const t = setTimeout(() => setPassed(time), Math.max(0, Math.min(left + 500, 2 ** 31 - 1)));
    return () => clearTimeout(t);
  }, [time, passed]);
  // No time (null from the API) means a notice is allowed now.
  return time > 0 && passed !== time;
}

/**
 * The notice is Telegram HTML (only b, i and a tags, every value escaped). The preview shows it
 * as plain text: tags dropped, a link shown as "text (url)", entities decoded. Never rendered as
 * HTML.
 */
function noticeAsText(html: string): string {
  return html
    .replace(/<a href="([^"]*)">([^<]*)<\/a>/g, '$2 ($1)')
    .replace(/<\/?(?:b|i|a)(?:\s[^>]*)?>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

/** The exact lines the group will get, rendered by the same function as the worker's. */
function NoticePreview({
  term,
  kind,
  generationName,
  classes,
  resultsUrl,
}: {
  term: TermDetail;
  kind: ChatNotificationKind;
  generationName: string;
  classes: ReturnType<typeof useApi<TermClasses>>;
  /** From the API (WEB_ORIGIN); this page's origin only if the API does not send it. */
  resultsUrl: string | undefined;
}) {
  if (classes.error) return <ErrorState error={classes.error} onRetry={() => classes.refetch()} />;
  if (!classes.data) return <LoadingRows rows={3} label="Loading the message" />;
  const text = noticeAsText(
    renderNotice({
      kind,
      generationName,
      term: {
        number: term.number,
        name: term.name,
        programs: classes.data.programs.map((p) => ({
          code: p.code,
          name: p.name,
          classes: p.classes.map((c) => c.name),
        })),
      },
      resultsUrl: resultsUrl ?? `${window.location.origin}/student/results`,
    }),
  );
  return (
    <figure className="space-y-1">
      <figcaption className="text-xs text-muted-foreground">Message</figcaption>
      {/* Plain text in a <pre>: React escapes it, and line breaks stay. */}
      <pre
        className="rounded-lg bg-muted/50 p-3 font-sans text-sm break-words whitespace-pre-wrap"
        data-slot="notice-text"
      >
        {text}
      </pre>
    </figure>
  );
}

/**
 * "Send release notice" / "Send update notice" for a fully released term whose generation has an
 * active Telegram group (plan N2, N9). At most one per term per hour: disabled until then.
 */
export function TermNoticeButton({
  term,
  generationId,
  generationName,
  disabled,
}: {
  term: TermDetail;
  generationId: string;
  generationName: string;
  disabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const tooSoon = useBefore(term.notice?.nextAllowedAt);
  const update = term.notice?.releaseNoticeSent === true;
  const kind: ChatNotificationKind = update ? 'TERM_UPDATED' : 'TERM_RELEASED';
  const label = update ? 'Send update notice' : 'Send release notice';
  const send = useApiMutation(
    () =>
      apiFetch<{ notificationId: string; kind: ChatNotificationKind }>(
        `/admin/terms/${term.id}/notice`,
        { method: 'POST' },
      ),
    {
      success: 'Notice queued for the Telegram group.',
      invalidate: [`/admin/generations/${generationId}`],
    },
  );
  // The term's programs and classes, for the message lines; asked for when the dialog opens.
  const classes = useApi<TermClasses>(open ? `/admin/terms/${term.id}/classes` : null);
  // Same cache entry as the Telegram group card on this page.
  const chat = useApi<GroupChatView>(open ? `/admin/generations/${generationId}/chat` : null);

  return (
    <span className="inline-flex flex-col items-end gap-0.5">
      <Confirm
        trigger={
          <Button variant="outline" size="sm" disabled={disabled || tooSoon || send.isPending}>
            <Send aria-hidden />
            {label}
            <span className="sr-only"> for {term.name}</span>
          </Button>
        }
        title={`${label} for ${term.name}?`}
        description={`This message goes to the Telegram group of ${generationName}. It has no names, IDs or marks.`}
        confirmLabel="Send notice"
        confirmDisabled={!classes.data || (!chat.data && !chat.error)}
        onOpenChange={setOpen}
        onConfirm={async () => {
          try {
            await send.mutateAsync();
          } catch (error) {
            // The term or group changed, or a notice went out meanwhile: show the current state.
            const code = errorCode(error);
            if (
              code === 'NOTICE_TOO_SOON' ||
              code === 'GROUP_NOT_ACTIVE' ||
              code === 'TERM_NOT_FULLY_RELEASED'
            ) {
              await queryClient.invalidateQueries({
                queryKey: apiKey(`/admin/generations/${generationId}`),
              });
            }
          }
        }}
      >
        {open ? (
          <NoticePreview
            term={term}
            kind={kind}
            generationName={generationName}
            classes={classes}
            resultsUrl={chat.data?.resultsUrl}
          />
        ) : null}
      </Confirm>
      {tooSoon && term.notice?.nextAllowedAt ? (
        <span className="text-xs text-muted-foreground" data-slot="notice-next">
          Available again at {timeOnly.format(new Date(term.notice.nextAllowedAt))}
        </span>
      ) : null}
    </span>
  );
}
