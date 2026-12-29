# Security Design

Last verified: 2026-11-01, commit 66888b7 plus uncommitted working tree.

## 1. Threat model (summary)

| Asset                   | Threat                            | Primary controls                                                                                                                     |
| ----------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Student results         | Another student reads them (IDOR) | Identity from session only; student routes take no student identifier; 404 on foreign resources; tests                               |
| Admin functions         | Student escalates                 | `PermissionsGuard` on every route (deny by default); tests enumerate all admin routes                                                |
| Accounts                | Brute force / credential stuffing | Throttling (IP + identifier), progressive lockout, Argon2id, generic errors                                                          |
| Sessions                | Token theft / replay              | HttpOnly cookies, short access TTL, refresh rotation with reuse detection, revocation denylist                                       |
| Browser                 | CSRF / XSS                        | SameSite + session-bound CSRF token + Origin check; Per-request nonce CSP (`proxy.ts`); React escaping; no `dangerouslySetInnerHTML` |
| Google credentials      | Leak                              | Server-only env/secret file, read-only scope, never logged or returned                                                               |
| Academic data integrity | Bad import                        | Validate-then-apply, unique constraints, revisions, tab confirmation, preview of replacement sheets, generation-code guard           |
| Logs                    | Secret leakage                    | pino redaction paths, Sentry `beforeSend` scrubbing, audit metadata allowlist                                                        |

## 2. Authentication

- **Hashing**: Argon2id (`argon2` package), parameters m=19 MiB, t=2, p=1 (OWASP minimum), stored
  as PHC strings (parameters upgradeable; rehash on login when parameters change).
- **Login**: `identifier` is trimmed and matched case-insensitively (`users.username` is citext;
  student usernames are the normalized student code). When the account doesn't exist, a full
  Argon2 verification against a dummy hash equalizes timing, and the response is identical to a
  wrong password (`INVALID_CREDENTIALS`). Status-specific errors (`ACCOUNT_DISABLED`,
  `ACCOUNT_PENDING`, `TEMPORARY_PASSWORD_EXPIRED`) are only returned after the password has been
  verified, so they reveal nothing to someone guessing passwords. A lockout looks the same for real
  and made-up identifiers.
- **Lockout**: failures count per identifier and client IP, in Redis (`LoginLockout`), whether or not
  the account exists. The 5th consecutive failure locks that pair for 1 min, and each further failure
  doubles the lock (2, 4, 8 min), capped at 15 min. It returns the same 429 `RATE_LIMITED` with
  `Retry-After` as every other sign-in limit. A correct password clears its own address. A password
  change or an admin reset clears all addresses. Someone guessing from one address therefore does not
  lock the student out on another; people sharing one address (school Wi-Fi) can still block each
  other. A locked address does not use up the 5-per-minute identifier limit. While Redis is down the
  account's `locked_until` in PostgreSQL is enforced instead, across all addresses.
- **Access token**: JWT HS256, `JWT_ACCESS_SECRET` (≥ 32 random bytes), 15 min, claims
  `sub, sid, mcp (mustChangePassword)`, never the role: rights are read on every request, `iss`/`aud` validated.
- **Refresh token**: 32 random bytes base64url, cookie only, SHA-256 hash stored. Rotation on every
  refresh; old token marked used. Presenting a used token revokes the whole session (reuse
  detection). Absolute session lifetime 7 days. No `JWT_REFRESH_SECRET` is needed because refresh
  tokens are opaque, not JWTs.
- **Revocation**: logout, sign-in elsewhere, inactivity, password change or reset, disable, reuse
  detection and sheet replacement set `auth_sessions.revoked_at` / `revoke_reason` and
  `refresh_tokens.revoked_at` of every token of the session, in one transaction. After the commit
  and before the response, `ssrs:v1:auth:revoked:{sid}` (value = reason, TTL = access TTL + 60 s) is
  written and `{ sessionId, reason }` is published on `ssrs:v1:auth:session-ended`. From the moment
  the revoking request returns, the old access and refresh tokens get 401 on every route, refresh,
  heartbeat and live connection. No grace period. A request that had already passed the guard
  when the revocation committed may still finish; every later request is refused.
- **Sheet replacement**: it locks the affected users' rows before their sessions (the same order as
  login), so a login cannot slip in. A session created by a login that completed just before the
  replacement's lock is deleted with its account (cascade): its tokens get 401 at once, and an
  open live connection ends within the 10 s re-check (the worker publishes only the sessions it
  revoked).
- **Session check (every request)**: PostgreSQL decides. Nothing caches a positive answer
  (decisions.md SR3): the guard reads the session by primary key each time and rejects a missing,
  revoked or expired row, an account that is not ACTIVE, and a session idle for the configured
  limit (revoked on the spot as `IDLE_TIMEOUT`). The Redis denylist is only a fast reject; with
  Redis down every check goes to PostgreSQL. 401 codes: `SESSION_REPLACED` (signed in elsewhere),
  `SESSION_IDLE` (inactivity), `SESSION_REVOKED` (anything else).
- **One session per user (Rule A, decisions.md SR1)**: a successful login (password, status and
  temporary-password checks passed) locks the user row, revokes every other active session of the
  user (`SIGNED_IN_ELSEWHERE`) and creates the new one, in one transaction; concurrent logins leave
  exactly one session. Audit: `auth.sessions.replaced` with `revokedCount` (no tokens). Failed
  logins change nothing. Applies to students and admins. Tabs of one browser share the session.
  Refresh locks the session row and re-checks everything inside its transaction, so a refresh
  racing a login elsewhere cannot keep the old session alive.
- **Inactivity logout (Rule B, decisions.md SR2)**: `SESSION_IDLE_TIMEOUT_SECONDS` (15 min). Only
  `POST /auth/heartbeat` counts as activity; the web app sends it from a visible tab every
  `SESSION_HEARTBEAT_INTERVAL_SECONDS` (5 min), at most one per browser. "Activity" means a tab of
  the app is visible, not that the user clicks or types: a visible tab with no input keeps the
  session alive. The session ends 15 minutes after the last moment any tab of the app was visible
  (hidden, minimised or closed tabs and a sleeping laptop send nothing); after a laptop sleep the
  first request or heartbeat gets `SESSION_IDLE`. A heartbeat never revives an idle session (one
  conditional update). Refresh is not activity.
- **Live connection (decisions.md SR4)**: `GET /auth/live` (server-sent events) needs the session's
  `X-CSRF-Token` header (like a state-changing request) and refuses `Sec-Fetch-Site: cross-site`
  (403 `CSRF_INVALID`, before any connection slot is taken). It tells the browser at
  once that its session ended (`ended` with `SIGNED_IN_ELSEWHERE` / `IDLE_TIMEOUT` / `REVOKED`, no
  ids). Each API process has one Redis subscriber and delivers a message only to streams of the
  session id in their own access token; a 10 s database re-check covers lost messages, Redis
  outages and the idle limit. Limits (SR5): `LIVE_MAX_PER_SESSION` (3) and `LIVE_MAX_PER_USER` (5)
  open streams, counted in Redis sorted sets with a 60 s expiry (per process if Redis is down);
  extra -> 429 `TOO_MANY_LIVE_CONNECTIONS`. The browser clearing its state is cosmetic; the server
  decides.
- **Forced password change**: `MustChangePasswordGuard` allows only routes marked
  `@AllowWhenPasswordChangeRequired` (`/auth/me`, `/auth/change-password`, `/auth/heartbeat`,
  `/auth/live`; login, refresh and logout are
  public) while `mcp` is true. A successful change re-issues the access cookie with `mcp=false` and
  revokes the user's other sessions.
  Temporary passwords past `password_expires_at` cannot log in (admin must re-issue).
- **Password policy**: min 10 chars, max 128, rejects username/student ID (when 3+ characters), one
  repeated character, and a bundled list of common passwords. No composition rules (NIST 800-63B).

## 3. Cookies, CSRF, CORS

- Same-origin deployment (`/api` behind the same host as the web app). Cookies `Secure` in
  production, `HttpOnly` for tokens, `SameSite=Lax` (access) / `Strict` (refresh).
- CSRF has two layers, applied to every unsafe method by the global `CsrfGuard`:
  1. `Origin` (or `Referer`) must equal `WEB_ORIGIN`. A missing Origin is rejected. This also stops
     login CSRF.
  2. Authenticated requests must send `X-CSRF-Token` equal to `HMAC-SHA256(k_csrf, sessionId)`, where
     `k_csrf` is derived from `JWT_ACCESS_SECRET` with a domain label. The token is delivered in the
     JS-readable `ssrs_csrf` cookie and compared in constant time. Binding it to the session (rather
     than comparing a random cookie with a header) defeats cookie-tossing from a sibling subdomain.
     `/auth/refresh` and `/auth/logout` verify the token against the session that owns the refresh
     cookie, because the access token may already have expired.
- A refresh that fails CSRF does **not** clear cookies, so a forged request can't log the victim out.
- CORS: disabled by default (same origin). If `CORS_ORIGINS` is set, only those exact origins with
  `credentials: true`; never `*` (rejected at startup). The CSRF Origin check accepts the same list.
  Verified by `apps/api/test/security.integration-spec.ts`.

## 4. Authorization

- Global guards order: IpThrottle → Auth (skipped for `@Public()`) → UserThrottle → Csrf →
  MustChangePassword → Permissions.
- Every route names the permission it needs with `@RequirePermission` (decisions.md RO1–RO12). A
  non-public route that names none is refused, and `apps/api/test/roles.integration-spec.ts` compares
  every live route with every role.
- The role and its permissions are read from `user_roles`, `roles` and `permission_set_items` together
  with the session check, on every request. The access token carries no role. `users.role` alone gives a
  staff account nothing.
- The application's database role cannot change what a role may do, and a trigger refuses a staff role
  for a student account.
- Student services accept the `AuthUser` principal, never a raw ID from the request.

## 5. Google credentials

Preferred: the service-account JSON as a file readable only by the app user (beta:
`/etc/ssrs/google-sa.json`, root:ssrs 440) and `GOOGLE_APPLICATION_CREDENTIALS` pointing at it. Alternative for platforms without
file secrets: `GOOGLE_SERVICE_ACCOUNT_EMAIL` + `GOOGLE_PRIVATE_KEY` (with `\n` escapes). Exactly one
mechanism must be configured. Startup validation enforces this. Scope:
`https://www.googleapis.com/auth/spreadsheets.readonly`. The worker needs the credentials; the API
needs them for checks, tab detection and previews.

## 6. Transport & headers

- HTTPS terminated by Caddy (automatic Let's Encrypt), HSTS 1 year.
- API: Helmet defaults, `Cache-Control: no-store` on all authenticated responses.
- Web: CSP set per request in `apps/web/src/proxy.ts`: `script-src 'self' 'nonce-…' 'strict-dynamic'`
  (fresh nonce per request; Next.js stamps it on its own scripts), `style-src 'self' 'unsafe-inline'`
  (toast and chart libraries inject `<style>` at runtime), `object-src 'none'`, `base-uri 'self'`,
  `form-action 'self'`, `frame-ancestors 'none'`, `connect-src 'self'`, `worker-src 'self'` and
  `manifest-src 'self'` (the installable app: `'strict-dynamic'` makes browsers ignore `'self'` in
  `script-src`, so the service worker needs its own directive). The service worker caches only
  static build files, the icons and the offline page, never pages or API responses, and its caches
  are cleared on every sign-out (runbook.md "Service worker"). Accepted risk: `worker-src 'self'`
  lets script that already runs on the origin register any same-origin JavaScript as a worker that
  outlives a reload; it needs an XSS first (still blocked by the nonce), and the origin serves no
  user-supplied scripts. Because a nonce only exists at
  request time, pages are rendered per request (root layout: `connection()` + `instant = false`); a
  prerendered shell would carry no nonce. Subresource Integrity alone was tried and rejected: it
  covers script files but not the inline scripts Next.js uses to stream page data. Plus
  `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`
  minimal, `X-Content-Type-Options: nosniff`.

## 7. Rate limiting

Redis fixed-window counters (`RateLimiter`), keyed by a hash of the subject so raw usernames and IPs
never sit in Redis. If Redis is unavailable every limiter fails **open**; the database-backed account
lockout (§2) still protects accounts. Responses: 429 `RATE_LIMITED` with `Retry-After`.

| Scope                                                      | Limit                               | Where                                                       |
| ---------------------------------------------------------- | ----------------------------------- | ----------------------------------------------------------- |
| Every request, per client IP                               | 300/min (`RATE_LIMIT_PER_MINUTE`)   | `IpThrottleGuard`, before authentication; `/health*` exempt |
| `/auth/login`                                              | 10/min per IP, 5/min per identifier | `AuthService`                                               |
| `/auth/refresh`                                            | 30/min per IP                       | `@Throttle` (IP guard)                                      |
| `/auth/change-password`                                    | 5/min per user                      | `AuthService`                                               |
| Follow-up comments: add + edit (shared)                    | 30/min per user                     | `@Throttle` (user guard)                                    |
| Credential issuance + resets (shared budget)               | 20/min per admin                    | `@Throttle` (user guard, after authentication)              |
| `POST /admin/sync` + `POST /admin/sync/:id/retry` (shared) | 10/min per admin                    | `SyncService`                                               |

The plan named `@nestjs/throttler`; the project's own limiter was extended instead (one mechanism,
same fail-open behaviour, no extra storage adapter). Route limits are declared with
`@Throttle({ bucket, perIp?, perUser? })`. Client IPs honour `TRUST_PROXY_HOPS`.

## 8. Logging, audit, monitoring

- `nestjs-pino` JSON logs, `req.id` on every line, taken from `X-Request-Id` when it matches the
  expected pattern, else generated. Caddy overwrites the header in production. Worker logs carry
  `syncJobId`. API redaction: `req.headers.cookie`, `req.headers.authorization`,
  `req.headers.x-csrf-token`, `res.headers.set-cookie`, `*.password`, `*.newPassword`,
  `*.currentPassword`, `*.temporaryPassword`, `*.token`, `*.refreshToken`, `*.privateKey`. The worker
  redacts a shorter list of 4 paths (`apps/worker/src/worker.module.ts`).
- Sentry (`@ssrs/shared/node`, API 5xx that are not deliberate HTTP errors, worker final failures):
  off unless `SENTRY_DSN` is set. Sentry 11 collects request data and **stack-frame local
  variables** by default; every `dataCollection` option is turned off (a frame of the password
  service would otherwise carry the plain password). `beforeSend` keeps only the request method and
  path; HTTP breadcrumbs are dropped; no tracing.
- Audit logs: append-only for the application, metadata via allowlisted fields. Kept 1 month in
  the database (the audit page). The nightly purge job (`packages/database/src/audit-retention.ts`,
  run as the owner; decisions.md AR1–AR9) moves older entries into age-encrypted archives, kept
  1 year. Its timer is not yet enabled on the beta ([deployment.md](deployment.md) §6). Only admins
  can read them.

## 8b. Follow-up integration (decisions.md FU1–FU14)

- **API key.** One shared key, `ssrsk_` + 32 random bytes (base64url), generated by
  `integration:new-key`, which prints the key and its SHA-256 and writes nothing. The server keeps
  only hashes, in `INTEGRATION_API_KEY_HASHES` (at most 2, so a key can be rotated without
  downtime). The presented key is hashed and compared with each configured hash in constant time.
  Blank configuration: every integration route answers 404. The key never appears in logs or
  audit entries; only a key id (the first 8 hex characters of its hash) does.
- **Route separation.** Routes marked `@Integration()` authenticate only from
  `Authorization: Bearer`; cookies are not read there and a website session is refused. Every
  other route reads only the session cookie, and the roles guard refuses an integration principal
  outside `@Integration()`. All integration routes are GET: no route is exempt from the Origin
  check. The route-policy unit test keeps it that way.
- **Limits.** 120 calls a minute per key and 10 a minute per address with a missing or wrong key
  (a 32-byte key cannot be guessed; the limit keeps refusals and their audit entries small). Both
  fail open when Redis cannot answer; refusal audit entries are also capped at 30 a minute per API
  process, so they stay bounded then (beyond the cap they are only logged).
- **Data.** No teacher comments on any integration route; marks only on the get-one route, the
  student's own released view, ACTIVE students only. Sync cursors are only a position (the last
  student ID) and are validated; they grant nothing.
- **Logs and audit.** The API logs `/api/v1/integration/*` URLs without their query string (search
  text can be part of a name); matching ignores case. On every other route the value of `q` is logged
  as `[REDACTED]`. Caddy's access log drops the `q` query
  parameter and the `Authorization` and `Cookie` request headers. Successful calls are logged
  (route, status, result count, key id). Refusals are audited (`integration.auth.failed`,
  `integration.rate_limited`; status and ids only).
- **Off by default (FU15).** The get-one route, the only one with marks, answers 404 unless
  `INTEGRATION_STUDENT_RESULTS_ENABLED=true`. Release posts (Part B) leave SSRS only when
  `FOLLOWUP_POSTS_ENABLED=true` and their three settings are valid.
- **Part B.** The worker signs in to the Follow-up system with `FOLLOWUP_USERNAME` /
  `FOLLOWUP_PASSWORD` (environment only, https only outside development and test) and keeps their
  token in Redis until shortly before it expires. Queue jobs carry student IDs and scores, never
  names; names are read at send time and sent only to Follow-up. The password, their token and
  names are never logged. Finished jobs leave Redis after a day, failed ones after a week.

## 8c. Follow-up cards (decisions.md FC1–FC10)

Notes about behaviour and personal problems: the most sensitive text in the system.

- Only roles with `followup.read` (Manager, Coordinator, Trainer) read cards; all of them may read
  every card. The Admin, students and the integration get no card data, count or hint.
- Trainers also view the academic pages, unreleased marks included, without any right to change them
  (RO12). Follow-up pages show released results only, for every role.
- Reads and changes are audited with IDs only (FC7). Opening a board is not recorded.
- Reasons and comments never reach logs, audit rows, URLs or the browser cache. Search text is in the
  API request (`?q=`), redacted in the API log and dropped by Caddy; page addresses never hold it.
- Adding and editing comments share 30 a minute per person, and so do adding a card and changing a
  reason (their own 30); label changes share 60. Only the two
  comment routes accept a JSON body of up to about 150 kB; the others keep 100 kB.
- A comment is a small document checked against an allowlist on the server (never HTML) and built from
  known parts in the browser; links are checked on both sides. Older Markdown comments are sanitized.
- Labels (LB1–LB7) are treated like reasons: no names in logs, audit rows or other responses.
- The application role cannot delete cards or comments, or rewrite their history.

**Files (FL1–FL9).** The type comes from the content; images are written again without hidden data;
macros, links to outside content and unusual archives are refused; the size of what is unpacked is
bounded. At most 4 uploads run at once (2 per person) and one file is checked at a time, for the
server's memory. Only a clean, not deleted file opens, on every route. Files are stored under a random
ID in a private bucket; the server uses its instance role. File names never reach logs or audit rows.
Known and accepted: a download link works for anyone who has it during its 60 seconds; the virus scan
does not prove a file is harmless.

## 9. Data protection & retention

- Academic records retained indefinitely by default (institutional policy may override); archived,
  never auto-deleted.
- Sync error rows retained 1 year, application logs 30 days, backups 30 daily + 12 monthly.
- Test fixtures use synthetic data only.
- The api and worker connect as a restricted database role (data access only, no DDL;
  `audit_logs` INSERT/SELECT only;
  [database-design.md "Roles"](database-design.md)); migrations
  and backups use the owner.
- Transcripts: the signer's signature image is stored in the database (`transcript_settings`,
  re-encoded PNG), so every `pg_dump` backup includes it; backups stay private. It is served
  only to admins (`no-store`). Generation ZIPs (student names in the file names) are kept in the
  database for one hour, admin download only. Logs, audit and README.txt hold IDs and counts,
  never names, marks, the study-status reason or signature bytes.
- PostgreSQL and Redis reachable only on the server itself (127.0.0.1); Redis requires a password
  (`requirepass`) and has dangerous commands renamed/disabled.

## 10. Administrator bootstrap

There are no default credentials. The first Admin (role Admin: accounts only) is created with
`pnpm admin:create --username <name> [--display-name "…"]`. The password is prompted without echo
(or read from piped stdin for automation), must pass the password policy, is never logged, and
creation is audited as `admin.created` (actor SYSTEM). `--role` creates another staff role; after that,
the Admin creates staff accounts in the web app. The Admin can create a Manager or reset a Manager's
password and so could reach student data: this is not prevented, but it is visible in the audit log.

## 11. Student provisioning and credential delivery (PROV-01…04)

- **Provisioning (sync).** A new student gets a STUDENT user in status PENDING with
  `must_change_password = true` and the password hash `!locked:<random>`, the Unix convention for a
  locked password. It is not a PHC string, so verification always fails. PENDING accounts are refused at
  login anyway. Generating the marker costs nothing, while Argon2-hashing a throwaway password for
  2,000 students would take minutes. Each provisioning is audited (`student.provisioned`, actor
  SYSTEM). Existing accounts are never modified by sync: password, status and sessions stay untouched.
- **Issuing credentials (Admin role only).** `POST /admin/students/:id/reset-password` (one student) or
  `POST /admin/students/issue-credentials` (≤ 500 per request, CSV download) generates temporary
  passwords of 16 random characters, grouped with hyphens (~79 bits, no look-alike characters). They are hashed with Argon2id,
  expire after `TEMP_PASSWORD_TTL_DAYS`, force a password change at first login, and revoke existing
  sessions. Plain passwords exist only in that single response (`Cache-Control: no-store`). They are
  never stored, logged or audited. The audit records who issued credentials to whom.
- **Default is non-destructive.** Bulk issuance only targets PENDING accounts unless
  `onlyPending: false` is sent explicitly, so repeating it never resets passwords that students
  already use.
- **CSV safety.** Cells starting with `= + - @`, tab or CR are prefixed with `'` so spreadsheet
  programs never evaluate them as formulas (OWASP CSV injection).
- **Operational requirement.** The downloaded file contains live credentials. Hand it to the class
  teacher through an approved channel (in person or via the institution's secure file share), delete it
  after distribution, and never email it as a plain attachment. Lost or expired temporary passwords are
  re-issued per student with reset-password.

## 12. Secrets

All secrets via environment (beta: `/etc/ssrs/app.env`, root:ssrs 640) or a key file, validated at startup (Zod). `.env` is git-ignored;
`.env.example` contains placeholders only. Rotation: changing `JWT_ACCESS_SECRET` invalidates
access tokens (users silently refresh); revoking all sessions is available via an admin CLI script.
See §13.

## 13. Known deviations

The rules above stay as written. The code does not meet them yet. Review:
[doc-review.md](doc-review.md).

| Rule                                                             | What the code does                                                                                                                   | Evidence                                                                            | Status             |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- | ------------------ |
| Replacement deletions only by an explicit, confirmed replacement | The application role can set the scoped replacement flags itself, so a compromised api or worker could delete a term's score history | `packages/sync/src/replacement.ts` (`set_config`)                                   | Open (backlog)     |
| §9 backups 30 daily + 12 monthly                                 | No automatic backups on the native beta server; manual dumps only                                                                    | docs/runbook.md "Backups"                                                           | Fix before go-live |
| §12 admin CLI revokes all sessions                               | Does not exist                                                                                                                       | `apps/api/src/cli/`                                                                 | Fix before go-live |
| §1, §8 audit metadata allowlist                                  | Key denylist. Unlisted keys pass, including raw `changes: dto`                                                                       | `apps/api/src/audit/audit.service.ts:17,33`                                         | Open               |
| §4 student services accept `AuthUser`                            | They take `userId: string`, always from the session. No IDOR path was found                                                          | `apps/api/src/results/results.service.ts:103,134,138,147,163`                       | Open               |
| §5 exactly one Google mechanism                                  | None is also accepted. The app then reports `GOOGLE_NOT_CONFIGURED`                                                                  | `apps/api/src/config/env.ts:59-60`; `apps/worker/src/config/env.ts:27-29`           | Open               |
| §9 sync errors kept 1 year                                       | No purge                                                                                                                             | `packages/sync/src/engine.ts:221`                                                   | Open               |
| §9 Redis dangerous commands disabled                             | `requirepass` only                                                                                                                   | `/etc/redis/ssrs.conf` on the server                                                | Open               |
| §12 rotation: users silently refresh                             | The CSRF key derives from the same secret, so `/auth/refresh` fails with 403 `CSRF_INVALID` and users sign in again                  | `apps/api/src/auth/token.service.ts:31`; `apps/api/src/auth/session.service.ts:111` | Open               |
