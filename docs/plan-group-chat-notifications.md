# Plan: Telegram group notices

Status: **approved 2026-11-24, being built.** Not deployed. Beta stays untouched until the owner
says so; during beta it is linked to a small test group only, never a real generation group.

Goal: an admin can post a short, generic notice to a generation's Telegram group when that
generation's term results are released, or later updated. Nothing is sent automatically.

## 1. Decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N1  | Telegram Bot API, behind a small adapter. The bot is a personal test bot for now and will move to a PNC-owned bot: the bot username and token are configuration only. `docs/runbook.md` has a "Replace the bot" section (new token, re-link groups)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| N2  | No automatic sends. (a) The release dialog has a **Notify the Telegram group** tick box, ticked by default, shown only when the generation has an active group and only when the release makes the **whole** term released (every active subject offering visible). Partial releases never send and do not show the box. (b) An already fully released term has a **Send update notice** button. Guard: at most one notice per term per hour. (c) Before sending, the worker re-checks that the term is still fully released                                                                                                                                                                                                                                                                                                                                          |
| N3  | Hiding is silent by default. When a hide makes a fully released term no longer fully released, and the generation has an active group, the hide dialog shows **Notify the Telegram group**, unticked by default; partial hides of a term that was not fully released show no tick box. The notice is queued like a release notice (pending row, notify queue, one idempotency key per hide action, audit entry). Before sending, the worker re-checks the term is still not fully released, and skips it (`TERM_RELEASED_AGAIN`) if it was released again. Hide notices have their own limit, at most one per term every 10 minutes (a refused one is `HIDE_NOTICE_TOO_SOON`; the hide still happens), and are not limited by, and do not count for, the one-per-hour guard. A release or update notice still waiting when the term is hidden is skipped (2026-11-30) |
| N4  | English only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| N5  | A newly linked group stays off until a test message succeeds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| N6  | The link points to `WEB_ORIGIN/student/results` (no term or student id in the URL)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| N7  | Admins manage groups. One group per generation, both programs together                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| N8  | Send immediately; no quiet hours                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| N9  | (lead) A term fully released by "release after sync" gets no tick box (that option lives in the sync dialog, and the sync engine is not touched). Its first notice comes from the term button, which then reads **Send release notice** ("results are now available"); once a release notice was sent it reads **Send update notice** ("results were updated"). Same one-per-hour guard                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## 2. Configuration

| Setting                 | Where              | Notes                                                                                                                                |
| ----------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `TELEGRAM_BOT_TOKEN`    | worker env only    | Secret. Unset = feature off. Never in the database, the UI, logs or tests                                                            |
| `TELEGRAM_BOT_USERNAME` | worker and API env | Not secret. The API shows `/link@<username> CODE`; the worker ignores commands for other bots and checks it against `getMe` at start |
| `TELEGRAM_API_BASE`     | worker env         | Default `https://api.telegram.org`. Tests point it at a fake server; any other value is refused when `NODE_ENV=production`           |
| `WEB_ORIGIN`            | worker env         | For the results link in notices                                                                                                      |

The API never holds the token. Everything that talks to Telegram runs in the worker. The token is
part of every Bot API URL, so the client never logs URLs or raw errors: errors become
`{ code, description }` with the token removed, and a test checks the token never appears in output.

## 3. Linking a group

1. On the generation's **Group chat** card the admin clicks **Link a group** (a confirmation dialog
   first if the generation already has a group). The API creates a one-time code: random, 10
   characters from an unambiguous alphabet, valid 10 minutes, single use, tied to that generation,
   stored as a SHA-256 hash. A new code revokes the generation's earlier unused codes. The card shows
   "Type `/link@<bot> CODE` in the group" and a countdown. The code is returned once and never
   logged or audited.
2. The worker long-polls `getUpdates` (no webhook, no public endpoint). Only one poller runs at a
   time: a Redis lock with a short expiry, renewed while polling. The update offset is kept in Redis.
   `allowed_updates` = `message`, `my_chat_member`.
3. When the bot sees `/link CODE` or `/link@<bot> CODE` in a group or supergroup, it consumes the
   code atomically (unused, unexpired), stores the chat id for that generation (status LINKED,
   off, not verified), replies once "Linked to <generation name>.", and audits it. The card picks it
   up on its next refresh.
4. Wrong, expired or reused code: one short generic reply ("This link code is not valid. Create a
   new one in Krosa."), at most once per chat per minute, and at most 5 attempts per chat per 10
   minutes (after that, silence). A chat already linked to another generation: a generic reply
   ("This group is already linked in Krosa."). In a private chat: "Use this command in the group
   you want to link." Nothing ever names a generation except after a successful link.
5. Privacy mode stays ON (the bot only gets commands and service messages). Every other message is
   ignored and never stored. Logs never contain message text, user names or chat titles; chat ids
   appear only in the link's audit entry.
6. Bot removed from the group (`my_chat_member` → left/kicked, or a 403 on send): the link becomes
   BROKEN and the card says so. Re-linking (a new code typed in the group) repairs it. Any
   re-link, even of the same group, starts off and unverified: send a test, then turn it on.
   Forwarded messages are never treated as a link command; an archived generation cannot be linked.
7. Group upgraded to a supergroup (`migrate_to_chat_id` in a service message, or in a 400 on send):
   the stored chat id is updated and audited; a pending send retries with the new id.
8. The admin can unlink at any time. Relinking to another group needs a confirmation dialog.
   Telegram lets any member post, so the bot needs no admin rights.

A group is **active** when it is LINKED, verified (a test message succeeded), enabled, and the bot
is configured. Only active groups get release or update notices.

## 4. Sending

- Release (term button and Sync Center per-source Release): `notifyGroup` on the request. In the
  release transaction, when `notifyGroup` is true, the term goes to RELEASED (from any other state)
  and the group is active, a `TERM_RELEASED` notice row is inserted. Otherwise nothing; the
  response says whether a notice was queued. After commit the API enqueues it.
- Send notice button: `POST /admin/terms/:id/notice`. Requires a fully released term and an active
  group, and no notice (release or update, pending or sent) for the term in the last hour
  (`NOTICE_TOO_SOON` with the time it is allowed again). Checked under a per-term transaction lock
  so two clicks cannot both pass.
- Test message: from the card; needs a LINKED group (enabled not required). Success sets
  `verified_at`.
- Worker `notify` queue (separate from `sync`): claims the row (PENDING → SENDING), re-checks
  (bot configured, group active, term fully released for TERM_*), renders the text, sends, marks
  SENT with the Telegram message id. Retries: 5 attempts, exponential from 30 s; 429 waits
  `retry_after` without using an attempt; 403 / chat not found → FAILED and link BROKEN; supergroup
  upgrade → update id and retry. Limiter: 20 sends per minute. A row stuck in SENDING (crash) is
  marked FAILED (`INTERRUPTED`) by the sweep, not resent, so a crash never doubles a message. A
  PENDING row with no queue job is re-enqueued by the sweep. A network timeout on send (Telegram
  may already have posted) is not retried: FAILED `DELIVERY_UNKNOWN`; the admin checks the group
  and may send again (failed notices do not count toward the hourly guard).
- A notice never blocks or rolls back a release; only the row insert is part of the release
  transaction.
- Audit (`audit_logs`): admin actions as USER (`group_chat.code_created`, `group_chat.unlinked`,
  `group_chat.enabled`, `group_chat.disabled`, `group_chat.test_requested`, `term.notice_requested`);
  worker events as SYSTEM (`group_chat.linked`, `group_chat.broken`, `group_chat.migrated`,
  `notification.sent`, `notification.failed`, `notification.skipped`). Metadata: ids, kind, reason.
  No message text, no code.

## 5. Message

Telegram HTML (`parse_mode: HTML`, link preview off), using only the tags `b`, `i` and `a`. Every
dynamic value (generation, program and class names, the link) is escaped for Telegram HTML. No
student names, IDs, marks or counts, and no "Krosa" prefix: the first line is the generation name
exactly as stored. One message, at most 4096 characters; very long lists are shortened with
"…and N more".

Release (the update notice says "Term 2 results have been updated."):

```
<b>Generation 2026</b>
<b>Term 2 results are now available.</b>
<i>Term 2 · Classes A, B · General</i>
<i>Term 2 · Class D · SNAC</i>
<i>Term 2 · Classes A, B, C · WEP</i>
<a href="https://<WEB_ORIGIN>/student/results">View your results</a>
```

Hide (no link):

```
<b>Generation 2026</b>
<b>Term 2 results are temporarily unavailable.</b>
<i>We are reviewing them and will let you know when they are back.</i>
```

Test: the generation name in bold, then "Test message. Results notices for this generation will be
posted here." One line per program of the term (`term_programs`, `term_classes`); "Class" or
"Classes" by count; a program without classes shows "Term 2 · SNAC". The program label is its name
when that is the code in normal case ("General"), otherwise the code ("WEP", "SNAC"). The link is
`WEB_ORIGIN`, which must be https outside development and test: otherwise the worker logs an error
and the Telegram feature stays off.

## 6. Database

One additive migration: `generation_chats`, `chat_link_codes`, `chat_notifications` and their enums.
No existing table changes. The app role gets the tables through the default privileges set by
`20261118120000_app_role`. Tested on `ssrs_test` only. `krosa_beta` and `ssrs` are migrated only
with the owner's explicit approval, through `scripts/db-guard.sh`.

## 7. Relation to PWA phase 2 (web push)

Both carry the same event, "results a student can see were released or updated", on different
channels: the group notice goes to everyone in a generation's group, outside Krosa; web push
goes to one signed-in user per device and is opt-in. The notice row, the release hook
(`notifyGroup`), the one-per-hour guard and the `notify` queue are kept channel-neutral, so
phase 2 adds a push adapter and a subscription table and reuses the trigger.

## 8. Build

Mode: Team, with `security-reviewer` (release path, admin routes, a new inbound channel). Brief in
`.claude/scratch/brief.md`. Tests use a fake Telegram server and fake tokens only.
