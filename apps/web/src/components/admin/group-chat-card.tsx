'use client';

import {
  CheckCircle2,
  Clock,
  Copy,
  Link2,
  Lock,
  Link2Off,
  Loader2,
  MessageSquare,
  Send,
  TriangleAlert,
  XCircle,
} from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { Confirm } from '@/components/app/confirm';
import { Section } from '@/components/app/page-header';
import { Pagination } from '@/components/app/pagination';
import { StatusPill } from '@/components/app/status';
import { EmptyState, ErrorState, LoadingRows } from '@/components/app/states';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { apiFetch } from '@/lib/api';
import { formatDateTime, humanize } from '@/lib/format';
import { json, useApi, useApiMutation } from '@/lib/query';
import type {
  ChatNotificationKind,
  ChatNotificationStatus,
  GroupChatView,
  LinkCodeView,
  NoticePage,
} from '@/lib/types';

/** Plain words for the reason and error codes the worker stores. */
const REASONS: Record<string, string> = {
  NOT_CONFIGURED: 'The Telegram bot is not configured on the server.',
  GROUP_NOT_LINKED: 'No group was linked when it was time to send.',
  GROUP_BROKEN: 'The group link was broken when it was time to send.',
  GROUP_NOT_VERIFIED: 'The group had not received a test message yet.',
  GROUP_DISABLED: 'Notices were turned off for the group.',
  TERM_NOT_RELEASED: 'The term was hidden or partly hidden before sending.',
  TERM_RELEASED_AGAIN: 'The term was released again before sending.',
  NOT_RELEASED_BEFORE: 'The term was not fully released before it was hidden.',
  HIDE_NOTICE_TOO_SOON: 'A hide notice for this term was sent less than 10 minutes ago.',
  TERM_MISSING: 'The term no longer exists.',
  BOT_REMOVED: 'The bot was removed from the group.',
  CHAT_NOT_FOUND: 'The group no longer exists.',
  UNAUTHORIZED: 'The bot token was refused.',
  FORBIDDEN: 'The bot is not allowed to post in the group.',
  RATE_LIMITED: 'Telegram asked to slow down.',
  BAD_REQUEST: 'Telegram refused the message.',
  MIGRATED: 'Telegram upgraded the group; its new address is used.',
  MIGRATE_CONFLICT: 'Telegram upgraded the group, and its new address is already linked elsewhere.',
  SERVER: 'Telegram had an error.',
  NETWORK: 'Telegram could not be reached.',
  CONFLICT: 'Another copy of the bot was reading Telegram at the same time.',
  INTERRUPTED: 'Sending was interrupted; the message was not sent again.',
  WORKER_ERROR: 'The server had an error while sending.',
  DELIVERY_UNKNOWN:
    'Telegram did not answer in time; the message may or may not have been posted. Check the group before sending again.',
};

export function reasonText(code: string | null | undefined): string | null {
  if (!code) return null;
  return REASONS[code] ?? `${humanize(code)}.`;
}

const KIND_LABELS: Record<ChatNotificationKind, string> = {
  TERM_RELEASED: 'Release notice',
  TERM_UPDATED: 'Update notice',
  TERM_HIDDEN: 'Hidden notice',
  TEST: 'Test message',
};

/** Notice status: icon and text, never color alone. */
export function NoticeStatusPill({ status }: { status: ChatNotificationStatus }) {
  switch (status) {
    case 'SENT':
      return (
        <StatusPill tone="success" icon={<CheckCircle2 aria-hidden />}>
          Sent
        </StatusPill>
      );
    case 'FAILED':
      return (
        <StatusPill tone="danger" icon={<XCircle aria-hidden />}>
          Failed
        </StatusPill>
      );
    case 'SKIPPED':
      return (
        <StatusPill tone="neutral" icon={<TriangleAlert aria-hidden />}>
          Not sent
        </StatusPill>
      );
    case 'SENDING':
      return (
        <StatusPill tone="info" icon={<Loader2 className="animate-spin" aria-hidden />}>
          Sending
        </StatusPill>
      );
    default:
      return (
        <StatusPill tone="info" icon={<Clock aria-hidden />}>
          Waiting to send
        </StatusPill>
      );
  }
}

const inFlight = (s: ChatNotificationStatus | undefined) => s === 'PENDING' || s === 'SENDING';

/** The current time, ticking every second while `active`. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** The one-time link command, with a copy button and a countdown. */
function LinkCodePanel({
  code,
  pendingUntil,
  botUsername,
}: {
  code: LinkCodeView | null;
  pendingUntil: string | null;
  botUsername: string | null;
}) {
  const expiresAt = code?.expiresAt ?? pendingUntil;
  const now = useNow(expiresAt !== null);
  const left = expiresAt ? new Date(expiresAt).getTime() - now : 0;
  const expired = expiresAt !== null && left <= 0;

  if (!expiresAt || expired) return null;

  if (!code) {
    // The page was reloaded: the code is shown only once, so it cannot be shown again.
    return (
      <Alert>
        <Clock aria-hidden />
        <AlertTitle>A link code is waiting</AlertTitle>
        <AlertDescription>
          It is valid until {formatDateTime(expiresAt)}. The code is shown only once; if you no
          longer have it, create a new one with Link a group.
        </AlertDescription>
      </Alert>
    );
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code.command);
      toast.success('Command copied.');
    } catch {
      toast.error('Could not copy. Select the command and copy it instead.');
    }
  };

  return (
    <div className="space-y-3 rounded-lg bg-muted/50 p-4" data-slot="link-code">
      <p className="text-sm font-medium">
        Type this in the Telegram group
        {botUsername ? ` (the bot @${botUsername} must be a member)` : ''}:
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <code
          className="rounded-md bg-background px-3 py-2 font-mono text-base break-all select-all ring-1 ring-foreground/10"
          aria-label="Link command"
        >
          {code.command}
        </code>
        <Button variant="outline" size="sm" onClick={copy}>
          <Copy aria-hidden />
          Copy
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        <span className="tabular-nums">Expires in {countdown(left)}</span>. It works once. This card
        updates when the group is linked.
      </p>
    </div>
  );
}

function RecentNotices({ generationId }: { generationId: string }) {
  const [page, setPage] = useState(1);
  const list = useApi<NoticePage>(
    `/admin/generations/${generationId}/chat/notifications?page=${page}`,
    {
      keepPrevious: true,
      refetchInterval: (q) => (q.state.data?.items.some((n) => inFlight(n.status)) ? 5000 : false),
    },
  );

  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">Recent notices</h3>
      {list.error ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : !list.data ? (
        <LoadingRows rows={3} label="Loading notices" />
      ) : list.data.total === 0 ? (
        <EmptyState
          icon={<MessageSquare className="size-8" />}
          title="No notices yet"
          description="Test messages and release or update notices appear here."
        />
      ) : (
        <>
          <div className="overflow-x-auto rounded-xl ring-1 ring-foreground/10">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Notice</TableHead>
                  <TableHead>Term</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="whitespace-nowrap">Requested</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.data.items.map((n) => (
                  <TableRow key={n.id}>
                    <TableCell>{KIND_LABELS[n.kind] ?? humanize(n.kind)}</TableCell>
                    <TableCell className="tabular-nums">
                      {n.termNumber === null ? '—' : `Term ${n.termNumber}`}
                    </TableCell>
                    <TableCell>
                      <span className="flex flex-col items-start gap-1">
                        <NoticeStatusPill status={n.status} />
                        {n.reason ? (
                          <span className="text-xs text-muted-foreground">
                            {reasonText(n.reason)}
                          </span>
                        ) : null}
                      </span>
                    </TableCell>
                    <TableCell className="text-xs whitespace-nowrap text-muted-foreground">
                      {formatDateTime(n.createdAt)}
                      {n.sentAt ? (
                        <span className="block">Sent {formatDateTime(n.sentAt)}</span>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Pagination
            page={list.data.page}
            pageSize={list.data.pageSize}
            total={list.data.total}
            onPage={setPage}
          />
        </>
      )}
    </div>
  );
}

/**
 * The generation's Telegram group: link it with a one-time code, check it with a test message,
 * turn notices on or off, unlink it, and see recent notices (docs/plan-group-chat-notifications.md).
 * Nothing here sends a notice by itself: every send is a button.
 */
export function GroupChatCard({
  generationId,
  generationName,
  readOnly = false,
}: {
  generationId: string;
  generationName: string;
  /**
   * Graduated or Archived: no link code, no turning notices on, no test message. Unlinking and
   * turning notices off stay available.
   */
  readOnly?: boolean;
}) {
  const path = `/admin/generations/${generationId}/chat`;
  // The code is returned once; it lives only in this component's memory.
  const [code, setCode] = useState<(LinkCodeView & { linkedBefore: string | null }) | null>(null);
  // What the live region announces: only "expired" or "linked", never the countdown.
  const [outcome, setOutcome] = useState<'expired' | 'linked' | null>(null);
  const chat = useApi<GroupChatView>(path, {
    // Poll only while this visit's code waits to be typed in the group (it is cleared once
    // linked or expired), and for at most two minutes while a test message is on its way.
    refetchInterval: (q) => {
      if (code && new Date(code.expiresAt).getTime() > Date.now()) return 3000;
      const t = q.state.data?.lastTest;
      return t && inFlight(t.status) && Date.now() - new Date(t.createdAt).getTime() < 2 * 60_000
        ? 3000
        : false;
    },
  });
  const switchId = useId();
  const switchHint = useId();
  const readOnlyId = useId();
  const invalidate = [`/admin/generations/${generationId}`, '/admin/sources'];

  const createCode = useApiMutation(
    () => apiFetch<LinkCodeView>(`${path}/link-code`, { method: 'POST' }),
    {
      invalidate: [path],
      onSuccess: (c) => {
        setOutcome(null);
        setCode({ ...c, linkedBefore: chat.data?.link?.linkedAt ?? null });
      },
    },
  );
  const unlink = useApiMutation(() => apiFetch<GroupChatView>(path, { method: 'DELETE' }), {
    success: 'Group unlinked. No more notices go to it.',
    invalidate,
  });
  const setEnabled = useApiMutation(
    (enabled: boolean) => apiFetch<GroupChatView>(path, json({ enabled }, 'PUT')),
    {
      success: (v) => (v?.link?.enabled ? 'Group notices turned on.' : 'Group notices turned off.'),
      invalidate,
    },
  );
  const test = useApiMutation(
    () => apiFetch<{ notificationId: string }>(`${path}/test`, { method: 'POST' }),
    { success: 'Test message queued.', invalidate: [path] },
  );

  const data = chat.data;
  const link = data?.link ?? null;
  // The code was used: the group is linked (or re-linked) since it was created.
  const linkedAt = link?.linkedAt ?? null;
  const justLinked = Boolean(
    code && linkedAt && linkedAt !== code.linkedBefore && !data?.pendingCode,
  );
  useEffect(() => {
    if (!justLinked) return;
    toast.success('Group linked. Send a test message, then turn notices on.');
    const t = setTimeout(() => {
      setCode(null);
      setOutcome('linked');
    });
    return () => clearTimeout(t);
  }, [justLinked]);
  // The code expires: forget it (polling stops) and say so once.
  const expiresAt = code?.expiresAt ?? null;
  useEffect(() => {
    if (!expiresAt) return;
    const left = new Date(expiresAt).getTime() - Date.now();
    const t = setTimeout(
      () => {
        setCode(null);
        setOutcome('expired');
      },
      Math.max(0, Math.min(left, 2 ** 31 - 1)),
    );
    return () => clearTimeout(t);
  }, [expiresAt]);

  const busy = createCode.isPending || unlink.isPending || setEnabled.isPending || test.isPending;
  const broken = link?.status === 'BROKEN';
  const verified = Boolean(link?.verifiedAt);

  const linkButton = (
    <Button
      variant={link ? 'outline' : 'default'}
      size="sm"
      disabled={busy || !data?.botConfigured || readOnly}
      aria-describedby={readOnly ? readOnlyId : undefined}
      onClick={link ? undefined : () => createCode.mutate()}
    >
      <Link2 aria-hidden />
      {link ? (broken ? 'Link again' : 'Link another group') : 'Link a group'}
    </Button>
  );

  return (
    <Section
      title="Telegram group"
      description="Post a short notice to this generation's Telegram group when a term's results are released or updated. Notices never include names, IDs or marks, and nothing is sent automatically."
    >
      <div className="space-y-4 rounded-xl p-4 ring-1 ring-foreground/10" data-slot="group-chat">
        {chat.error ? (
          <ErrorState error={chat.error} onRetry={() => chat.refetch()} />
        ) : !data ? (
          <LoadingRows rows={2} label="Loading the Telegram group" />
        ) : (
          <>
            {!data.botConfigured ? (
              <Alert>
                <TriangleAlert aria-hidden />
                <AlertTitle>Telegram is not configured on the server</AlertTitle>
                <AlertDescription>
                  No bot is set up, so groups cannot be linked and no notices are sent.
                </AlertDescription>
              </Alert>
            ) : null}

            {readOnly ? (
              <p
                id={readOnlyId}
                className="flex items-start gap-2 text-sm text-muted-foreground"
                data-slot="group-read-only"
              >
                <Lock className="mt-0.5 size-4 shrink-0" aria-hidden />
                This generation is read-only (graduated or archived): no new link code, no test
                message and notices cannot be turned on. You can still turn notices off or unlink
                the group.
              </p>
            ) : null}

            {!link ? (
              <EmptyState
                icon={<MessageSquare className="size-8" />}
                title="No group linked"
                description="Add the bot to the generation's group, then create a link code and type it in the group."
                action={linkButton}
              />
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  {broken ? (
                    <StatusPill tone="danger" icon={<Link2Off aria-hidden />}>
                      Link broken
                    </StatusPill>
                  ) : (
                    <StatusPill tone="success" icon={<Link2 aria-hidden />}>
                      Linked
                    </StatusPill>
                  )}
                  {verified ? (
                    <StatusPill tone="success" icon={<CheckCircle2 aria-hidden />}>
                      Test message received
                    </StatusPill>
                  ) : (
                    <StatusPill tone="warning" icon={<TriangleAlert aria-hidden />}>
                      Not checked yet
                    </StatusPill>
                  )}
                  {data.active ? (
                    <StatusPill tone="success" icon={<Send aria-hidden />}>
                      Notices on
                    </StatusPill>
                  ) : (
                    <StatusPill tone="neutral" icon={<XCircle aria-hidden />}>
                      Notices off
                    </StatusPill>
                  )}
                </div>
                {broken ? (
                  <Alert variant="destructive">
                    <Link2Off aria-hidden />
                    <AlertTitle>The group cannot receive notices</AlertTitle>
                    <AlertDescription>
                      {reasonText(link.brokenReason) ?? 'The bot can no longer post there.'} Add the
                      bot to the group again and link it with a new code.
                    </AlertDescription>
                  </Alert>
                ) : null}
                <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
                  <dt className="text-muted-foreground">Linked</dt>
                  <dd>{formatDateTime(link.linkedAt)}</dd>
                  <dt className="text-muted-foreground">Last message sent</dt>
                  <dd>{formatDateTime(link.lastSentAt)}</dd>
                  {link.lastErrorCode ? (
                    <>
                      <dt className="text-muted-foreground">Last error</dt>
                      <dd>
                        {reasonText(link.lastErrorCode)} ({formatDateTime(link.lastErrorAt)})
                      </dd>
                    </>
                  ) : null}
                  <dt className="text-muted-foreground">Last test</dt>
                  <dd data-slot="last-test">
                    {data.lastTest ? (
                      <span className="inline-flex flex-wrap items-center gap-2">
                        <NoticeStatusPill status={data.lastTest.status} />
                        <span className="text-muted-foreground">
                          {formatDateTime(data.lastTest.createdAt)}
                          {data.lastTest.reason ? ` · ${reasonText(data.lastTest.reason)}` : ''}
                        </span>
                      </span>
                    ) : (
                      'None yet'
                    )}
                  </dd>
                </dl>

                <div className="flex items-start gap-3">
                  <Switch
                    id={switchId}
                    checked={link.enabled}
                    // Read-only: turning notices off stays allowed, turning them on does not.
                    disabled={
                      busy ||
                      broken ||
                      !verified ||
                      !data.botConfigured ||
                      (readOnly && !link.enabled)
                    }
                    aria-describedby={switchHint}
                    onCheckedChange={(on) => setEnabled.mutate(on)}
                  />
                  <div className="grid gap-1">
                    <Label htmlFor={switchId} className="font-normal">
                      Send notices to this group
                    </Label>
                    <p id={switchHint} className="text-xs text-muted-foreground">
                      {!data.botConfigured
                        ? 'Unavailable: the bot is not configured on the server.'
                        : readOnly
                          ? link.enabled
                            ? 'The generation is read-only: notices can be turned off, not back on.'
                            : 'Unavailable: the generation is read-only (graduated or archived).'
                          : broken
                            ? 'Unavailable: link the group again first.'
                            : !verified
                              ? 'Send a test message, then turn notices on.'
                              : 'When on, release dialogs offer to notify the group.'}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={
                      busy ||
                      broken ||
                      !data.botConfigured ||
                      readOnly ||
                      inFlight(data.lastTest?.status)
                    }
                    aria-describedby={readOnly ? readOnlyId : undefined}
                    onClick={() => test.mutate()}
                  >
                    <Send aria-hidden />
                    Send test message
                  </Button>
                  <Confirm
                    trigger={linkButton}
                    title={broken ? 'Link the group again?' : 'Link another group?'}
                    description={`Messages for ${generationName} will go to the group where the new code is typed. Until then the current link stays. Any new link, even to the same group, starts off and unchecked: send a test message, then turn notices on.`}
                    confirmLabel="Create a link code"
                    onConfirm={() => createCode.mutateAsync()}
                  />
                  <Confirm
                    trigger={
                      <Button variant="ghost" size="sm" disabled={busy}>
                        <Link2Off aria-hidden />
                        Unlink
                      </Button>
                    }
                    title="Unlink the Telegram group?"
                    description={`No more notices for ${generationName} go to this group. Past notices stay in the list. You can link a group again later.`}
                    confirmLabel="Unlink"
                    destructive
                    onConfirm={() => unlink.mutateAsync()}
                  />
                </div>
              </div>
            )}

            <LinkCodePanel
              code={justLinked ? null : code}
              pendingUntil={data.pendingCode?.expiresAt ?? null}
              botUsername={data.botUsername}
            />
            <p role="status" aria-live="polite" className="text-sm" data-slot="link-outcome">
              {outcome === 'expired'
                ? 'The link code expired. Create a new one with Link a group.'
                : outcome === 'linked'
                  ? 'Group linked. Send a test message, then turn notices on.'
                  : null}
            </p>

            <RecentNotices generationId={generationId} />
          </>
        )}
      </div>
    </Section>
  );
}
