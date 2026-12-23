# Deployment

Last updated: 2026-12-02. Describes the beta server as set up on 2026-11-19 (native, no Docker).

How the system runs on the **beta server**: one AWS EC2 instance running the apps directly with
systemd, Caddy, PostgreSQL and Redis from Ubuntu packages. Code reaches it by `git push` from a
developer laptop; there is **no CI/CD** yet (backlog: "CI/CD"). Beta holds real student data and is
treated as production for security.

- First installation, step by step: [beta-checklist.md](beta-checklist.md)
- Deploy, roll back, logs, secrets, low memory or disk: [runbook.md](runbook.md)
- Day-to-day checks and admin tasks: [operations.md](operations.md)

## 1. What runs where

```text
 laptop ──git push (SSH key)──▶ /srv/krosa.git (bare) ──git pull──▶ /opt/ssrs/app (working clone)
                                                                    pnpm install, build, migrate

 Users ──443/80──▶ Caddy ──/api/*, /health──▶ ssrs-api    127.0.0.1:4000 ──▶ PostgreSQL, Redis
                     └────────── other ────▶ ssrs-web    127.0.0.1:3000
                                             ssrs-worker ──▶ PostgreSQL, Redis, Google Sheets,
                                                              Telegram (optional), LibreOffice (optional)
```

| Part          | How it runs                                                                          |
| ------------- | ------------------------------------------------------------------------------------ |
| Caddy 2       | apt package; `/etc/caddy/Caddyfile` from [`deploy/Caddyfile`](../deploy/Caddyfile)   |
| `ssrs-api`    | systemd unit, user `ssrs`; NestJS API on 127.0.0.1:4000                              |
| `ssrs-web`    | systemd unit, user `ssrs`; `next start` on 127.0.0.1:3000                            |
| `ssrs-worker` | systemd unit, user `ssrs`; syncs, Telegram notices, transcript ZIPs, Follow-up posts |
| PostgreSQL    | apt package (18); database `krosa_beta`, local connections only                      |
| Redis         | apt package (8); settings in `/etc/redis/ssrs.conf`, password, local only            |

Only ports 22, 80 and 443 are open (security group and ufw). PostgreSQL and Redis listen on the
server only. `NODE_ENV=production`, so the demo seed refuses to run and the Sheets test mode cannot
start. Times are UTC on the server; the web app formats times in the browser (Phnom Penh time).

## 2. Server

EC2 in `ap-southeast-2` (Sydney), Ubuntu 26.04, 1.9 GB RAM plus a 1 GB swap file, a **6.7 GB
disk**. About 760 MB was free after the first build, so a rebuild may not fit: check `df -h /`
before every deploy, and grow the disk before installing LibreOffice ([runbook.md](runbook.md)
"Out of disk"). The public address and the SSH key are kept by the owner, not in the repository.

## 3. Server layout

| Path                       | Owner / mode  | What                                                                    |
| -------------------------- | ------------- | ----------------------------------------------------------------------- |
| `/srv/krosa.git`           | ubuntu        | Bare repository; the laptop's git remote `beta-server` pushes here      |
| `/opt/ssrs/app`            | ssrs          | Working clone the services run from (home `/opt/ssrs`, mode 700)        |
| `/etc/ssrs/app.env`        | root:ssrs 640 | Settings for api, worker and web (template: `deploy/.env.beta.example`) |
| `/etc/ssrs/owner.env`      | root 600      | Database **owner** URL and `APP_DB_PASSWORD`: migrations and role only  |
| `/etc/ssrs/google-sa.json` | root:ssrs 440 | Google service-account key (read-only)                                  |
| `/etc/caddy/Caddyfile`     | root          | `deploy/Caddyfile` with the host name and e-mail filled in              |
| `/etc/redis/ssrs.conf`     | root          | Included by the Redis config: password, memory limit                    |

The server has no GitHub access: code arrives only through the bare repository. Commands for the
app run as the `ssrs` user (`sudo -u ssrs -H …`, with `--dir` / `-C /opt/ssrs/app`).

## 4. Database roles

The database `krosa_beta` is owned by the role `krosa_beta` (it needs CREATEROLE for the migration
`20261118120000_app_role`). The api and worker connect as the restricted role `krosa_beta_app`
(data only, no DDL; [database-design.md "Roles"](database-design.md)). Migrations run as the owner,
through `scripts/db-guard.sh krosa_beta …`, which refuses any other database. Never write to
`krosa_beta` without the owner's approval.

## 5. Configuration

`/etc/ssrs/app.env` holds every setting, with the app's own variable names; the template with a
comment per variable is [`deploy/.env.beta.example`](../deploy/.env.beta.example). Fixed for the
beta: `NODE_ENV=production`, `WEB_ORIGIN=https://<public host>`, `TRUST_PROXY_HOPS=1` (Caddy),
`SWAGGER_ENABLED=false`; the API refuses to start in production without https and secure cookies.

Secrets (`JWT_ACCESS_SECRET`, the database and Redis passwords, `TELEGRAM_BOT_TOKEN`, `SENTRY_DSN`,
`FOLLOWUP_PASSWORD`, the Google key) exist only on the server and in the school's password manager.

Caddy does not compress `/api/v1/auth/live` and proxies the API with `flush_interval -1`, so live
session events reach the browser at once. A proxy added in front later must not buffer
`text/event-stream` and must allow 25 s idle between pings. `/health` answers `OK` or 503 from the
API's readiness check (PostgreSQL and Redis), with no other detail, for an external uptime monitor.

### Follow-up integration

The Student Follow-up system reads students through the integration API (Part A) and receives a
post for each failing ACTIVE student when a term is released (Part B)
([follow-up-api.md](integration/follow-up-api.md), decisions.md FU1–FU15). It adds nothing to the
database. Six variables in `/etc/ssrs/app.env`; the two
switches are off unless `true` (FU15):

| Variable                              | What                                                                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `INTEGRATION_API_KEY_HASHES`          | Part A: SHA-256 of the API key Follow-up uses, up to 2 comma-separated (runbook). Blank: the integration routes answer 404 |
| `INTEGRATION_STUDENT_RESULTS_ENABLED` | Part A: `true` turns on the get-one route with marks. Default off: it answers 404                                          |
| `FOLLOWUP_POSTS_ENABLED`              | Part B: `true` turns on the release posts. Default off                                                                     |
| `FOLLOWUP_BASE_URL`                   | Part B: their base URL, https (http is refused outside development and test)                                               |
| `FOLLOWUP_USERNAME`                   | Part B: the account the Follow-up team created for SSRS                                                                    |
| `FOLLOWUP_PASSWORD`                   | Part B: its password. Secret: only the worker uses it; never logged                                                        |

Part B not switched on, any of its variables empty, or an http URL in production: Part B is off, nothing is queued, and the
api and worker each log one line at start saying why (names only, never values). The server needs
**outbound HTTPS (443) to the Follow-up host**; the security group allows all outbound traffic by
default, so check it only if it was narrowed. Posts are Redis jobs (queue `followup`): retried 8
times over about 4 hours while their system is down, then dropped with an audit entry; finished
jobs leave Redis after a day, failed ones after a week. Their token is kept in Redis
(`ssrs:v1:followup:token`) until 60 s before it expires. A release never fails because of them.

### Transcript PDFs (LibreOffice)

PDF transcripts are converted by LibreOffice headless on the server (decisions.md TR9); Word
exports never need it. Install it **after growing the disk by 2–4 GB** (it adds about 391 MB):

```bash
sudo apt-get install -y --no-install-recommends libreoffice-writer-nogui fonts-crosextra-carlito
```

Carlito stands in for Calibri (`fc-match Calibri` → Carlito). `SOFFICE_BIN` (api and worker,
default `soffice`) names the binary. Without it, PDF export answers 503 `PDF_UNAVAILABLE` and a
PDF generation export fails with that code. One conversion runs at a time per process (about
212 MB while it runs), each with its own profile directory in the OS temp dir, killed after 60 s.

## 6. Not set up yet

These are in [backlog.md](backlog.md); until then the runbook gives the manual steps.

- **Automatic backups.** There are none: take a manual dump before every deploy with a migration
  ([runbook.md](runbook.md) "Backups").
- **CI/CD.** Tests run on developer machines (`pnpm lint && pnpm typecheck && pnpm test`, then the
  integration and e2e suites). Deploys are the manual steps in the runbook.
- **Monitoring.** No uptime, disk or error alerts beyond Sentry (if `SENTRY_DSN` is set).
- **Audit log retention** (decisions.md AR1–AR9). Units in
  [`deploy/systemd/`](../deploy/systemd/): `ssrs-audit-retention.service` (oneshot, root,
  `UMask=0077`, `EnvironmentFile=/etc/ssrs/owner.env`, runs the CLI as the owner through
  `scripts/db-guard.sh krosa_beta` with `SSRS_AUDIT_RETENTION_DB=krosa_beta`, `TimeoutStartSec=1h`, hardened) and `ssrs-audit-retention.timer` (00:00 Asia/Phnom_Penh,
  `Persistent=true`). Archives go to `/var/backups/krosa/audit` (700, files 600), encrypted to
  the age recipients in `/etc/ssrs/age-recipients.txt` (root 600; public keys only, the private
  key is never on the server), the same recipients file the future nightly backup will use. Needs
  the `age` package. **Not installed or enabled yet**: it waits for nightly backups that include
  the archive directory and a tested restore ([runbook.md](runbook.md) "Audit log retention").

The earlier Docker, GitHub Actions and AWS Systems Manager design (images in GHCR, digest deploys,
age-encrypted S3 backups) was never used on the server and was removed on 2026-12-02. It is in the
git history (commit `0989a15` and later) if CI/CD is written later.
