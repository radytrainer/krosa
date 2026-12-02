# Runbook (beta server)

What to do on the beta server, by task. Setup: [deployment.md](deployment.md). First install:
[beta-checklist.md](beta-checklist.md). Admin-portal tasks: [operations.md](operations.md).

**Getting a shell.** AWS console → Systems Manager → Session Manager → Start session → the instance
→ `sudo -i`. There is no SSH. `ssrs` is `docker compose` for the live release (`ssrs ps`,
`ssrs logs …`, `ssrs run …`). Never paste a secret as a command argument: read it with
`read -rsp` or edit the file with `nano`.

## Deploy

1. Merge into `development`, then open a pull request `development` → `beta` (CI and e2e run) and
   merge it.
2. GitHub → Actions → **Deploy beta** → the run → **Review deployments** → `beta` → Approve.
3. The job summary shows the result and the live tag. On the server: `cat /opt/ssrs/state/deployed-tag`,
   `ssrs ps`.

Deploy outside class hours. Before a release with a migration, read its notes: a migration that
the old code cannot run against needs a restore to undo ("Roll back" below).

**The first deploy of the beta signs every user out once**: the beta has its own new
`JWT_ACCESS_SECRET`, and the session-rules migration starts every session's inactivity clock
afresh, so every existing session ends at its next request and open pages go to the login page.
Tell users beforehand. Later deploys do not sign anyone out (unless the JWT secret is rotated).

## Roll back to a tag

- **Automatic:** if the new release fails its health checks, `deploy.sh` starts the previous
  release again and the job fails with `ROLLED_BACK`.
- **By hand:** GitHub → Actions → Deploy beta → **Run workflow** → branch `beta` → `image_tag` = the
  sha to go back to (from `/opt/ssrs/state/history` or an earlier job summary) → approve. It runs
  the normal deploy for that tag, including a fresh backup first. Without GitHub: on the server,
  `ssrs-deploy <sha> stored`.
- Only releases the server still has can be rolled back to (the last three, listed in
  `/opt/ssrs/releases/`): a rollback uses the image digests the server recorded when it first
  deployed them, never a tag looked up again in the registry. For an older commit, push it to
  `beta` again (a revert pull request), which builds and deploys it normally.
- A failed deploy keeps the containers' logs on the server only: `/opt/ssrs/state/last-failure.log`.

What a rollback **can** undo: images, compose file, Caddyfile, scripts and timers (all come from
the release). What it **cannot** undo: database migrations (forward only) and data written since.
If the new release's migration damaged data, or the old code cannot run on the new schema, restore
the backup taken just before the deploy (`ssrs-…-predeploy-<sha>.dump.age`, below).

Rolling back to a release from before the restricted application role (before commit "feat(db):
restricted application role") runs the api and worker as the database owner again, because that
release's compose file does; prefer rolling forward with a fix.

A deploy restarts api, worker and web on the one server: expect up to about a minute of errors
while the new containers start (longer if a rollback follows). Deploy outside class hours.

## A migration failed

The job ends with `FAILED_MIGRATION`; the old release is still running. Prisma has recorded the
failed migration and refuses every later deploy (`P3009`) until it is resolved.

1. Read the error in the job log. Prisma does not wrap a migration in one transaction: part of it
   may have been applied. Check the schema (`ssrs exec postgres psql -U ssrs -d ssrs -c '\d <table>'`).
2. If part of it was applied and cannot be cleanly reversed by hand, restore the pre-deploy backup
   ("Restore a backup", `--replace-live`) instead of the steps below.
3. Otherwise mark it rolled back, with the failed release's own image (`<sha>` from the job):

   ```bash
   s=<sha>; (set -a; . /opt/ssrs/releases/$s/digests.env; set +a
     IMAGE_TAG=$s docker compose -p ssrs --env-file /opt/ssrs/.env -f /opt/ssrs/releases/$s/compose.yml \
       run --rm --no-deps migrate node node_modules/prisma/build/index.js migrate resolve --rolled-back <migration name>)
   ```

4. Fix the migration in a new commit and deploy again.

## Backups

Daily at 19:30 UTC (02:30 Phnom Penh) by `ssrs-backup.timer`, and before every deploy. Encrypted
with age to the public key in `/opt/ssrs/backup/age-recipients.txt`; the private key is only in the
password manager. In S3: `beta/daily/` (14 days), `beta/weekly/` (Sundays, 8 weeks).

| Task                  | How                                                                            |
| --------------------- | ------------------------------------------------------------------------------ |
| Take one now          | `systemctl start ssrs-backup.service`                                          |
| Did the last run work | `journalctl -u ssrs-backup -n 20 --no-pager`; `systemctl list-timers 'ssrs-*'` |
| List backups          | `aws s3 ls s3://<BUCKET>/beta/daily/` (also `weekly/`)                         |
| Failures              | `journalctl -t ssrs-alert`; healthchecks.io emails you                         |

The instance cannot delete backups (its role has no delete permission). Old versions of overwritten
objects stay 30 days (bucket versioning).

## Restore a backup

Always first into a **new** database; the live one is not touched.

```bash
aws s3 ls s3://<BUCKET>/beta/daily/                                   # choose the file
install -m 600 /dev/null /dev/shm/age.key && nano /dev/shm/age.key    # paste the age private key
/opt/ssrs/current/bin/restore.sh --identity /dev/shm/age.key --s3-key beta/daily/<file>.dump.age
```

It prints row counts of the restored copy next to the live ones and shreds `/dev/shm/age.key`
(memory only, never on disk). Inspect the copy if needed
(`ssrs exec postgres psql -U ssrs -d ssrs_restore_…`), then drop it with the command it prints.

A backup taken before the application role existed (before migration
`20261118120000_app_role`) cannot serve the current release: `--replace-live` refuses it and
keeps the restored copy. After a replace, the kept old database is closed to the application role.

**Restore drill:** the same, monthly, and after any change to backups; record it in
[operations.md §2](operations.md).

**Replace the live database** (data loss or corruption only): add `--replace-live`. It asks you to
type the live database name, stops api, worker and web, renames the live database to
`ssrs_before_restore_<time>` (kept, not deleted), puts the restored copy in its place and starts the
app. Afterwards re-run each term's sync to bring marks up to date. When the old copy is no longer
needed: `ssrs exec postgres dropdb -U ssrs ssrs_before_restore_<time>`.

## Rotate a secret

Edit `/opt/ssrs/.env` with `nano`, or generate in place without printing:
`sed -i "s|^NAME=.*|NAME=$(openssl rand -hex 32)|" /opt/ssrs/.env`. Update the password manager.

| Secret                          | Steps                                                                                                                                                                                                                          | Effect                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| `JWT_ACCESS_SECRET`             | generate; `ssrs up -d --force-recreate api`                                                                                                                                                                                    | Everyone is signed out                |
| `REDIS_PASSWORD`                | generate; `ssrs up -d --force-recreate redis api worker`                                                                                                                                                                       | ~30 s of errors; queue kept (AOF)     |
| `POSTGRES_PASSWORD`             | generate; then `p=$(sed -n 's/^POSTGRES_PASSWORD=//p' /opt/ssrs/.env); printf "ALTER USER ssrs PASSWORD '%s';\n" "$p" \| ssrs exec -T postgres psql -U ssrs -d postgres -q; unset p`; `ssrs up -d --force-recreate api worker` | Brief errors while api/worker restart |
| `APP_DB_PASSWORD`               | generate; `ssrs run --rm --no-deps migrate node node_modules/@ssrs/database/dist/cli/app-role.js`; `ssrs up -d --force-recreate api worker`                                                                                    | Brief errors while api/worker restart |
| Google key                      | new key in Google Cloud; `nano /opt/ssrs/secrets/google-sa.json` (keep root:ssrs-secrets 0440); `ssrs up -d --force-recreate api worker`; delete the old key in Google Cloud                                                   | None                                  |
| GHCR token                      | new classic token (`read:packages`); `docker login` as in checklist step 13; revoke the old one                                                                                                                                | None                                  |
| `SENTRY_DSN`, healthchecks URLs | edit; `ssrs up -d --force-recreate api worker` (Sentry) — the URLs are read on each run                                                                                                                                        | None                                  |
| Backup age key                  | new key pair (checklist step 16); replace `age-recipients.txt`. Keep the OLD private key until every backup made with it has expired (8 weeks)                                                                                 | New backups use the new key           |

## Read logs

| What                         | Command                                                                   |
| ---------------------------- | ------------------------------------------------------------------------- |
| Containers and health        | `ssrs ps`                                                                 |
| One service                  | `ssrs logs -f --tail 100 api` (also `worker`, `web`, `caddy`, `postgres`) |
| API errors in the last hour  | `ssrs logs --since 1h api \| grep '"level":50'`                           |
| One request                  | `ssrs logs api \| grep '<X-Request-Id>'`                                  |
| Deploys                      | `cat /opt/ssrs/state/history`; the GitHub job log                         |
| Backups, disk checks, alerts | `journalctl -u ssrs-backup -u ssrs-disk -t ssrs-alert`                    |
| Memory now                   | `docker stats --no-stream`; `free -m`                                     |

Container logs rotate at 10 MB × 3 per container. API and worker logs are JSON with passwords,
tokens, cookies and keys redacted; never paste log lines with student names into tickets or chat.

## Out of memory

Signs: slow pages, `ssrs ps` shows restarts, `dmesg -T | grep -i oom` or
`docker inspect -f '{{.State.OOMKilled}}' <container>` is true, the disk check logs swap above
500 MB.

1. `docker stats --no-stream` and `free -m`: which container is near its limit, how much swap is
   used.
2. A container killed at its limit restarts by itself (`unless-stopped`). If the worker is the one
   (large sheet), keep `WORKER_CONCURRENCY=1`.
3. Short term: `ssrs restart <service>`.
4. **Move to t3.small** when swap use stays above 500 MB (the hourly `ssrs-disk` log line shows it)
   or OOM kills repeat: EC2 → the instance → Instance state → Stop → Actions → Instance settings →
   Change instance type → `t3.small` → Start. The Elastic IP, disk and data stay; Docker starts the
   stack again on boot. About 2 minutes of downtime. Then raise the limits in `deploy/compose.yml`
   in a pull request if needed.

## Out of disk

Signs: the disk check fails (healthchecks.io email, `journalctl -u ssrs-disk`), writes fail.

1. `df -h /` and `docker system df`.
2. Old images: `docker image prune -af --filter until=168h` (the last 3 releases' images are
   pulled again if a rollback needs them).
3. Build cache and stopped containers: `docker builder prune -af`; `docker container prune -f`.
4. Journal: `journalctl --vacuum-size=200M`.
5. Database growth: `ssrs exec postgres psql -U ssrs -d ssrs -c "SELECT pg_size_pretty(pg_database_size('ssrs'))"`.
6. Still full: grow the volume (EC2 → Volumes → Modify → larger size), then on the server
   `growpart /dev/nvme0n1 1 && resize2fs /dev/nvme0n1p1` (check the device with `lsblk`).

## Service worker

The web app installs a service worker (`apps/web/public/sw.js`) so it can be added to a phone's
home screen and shows an offline page. It caches only the build's static files, the icons and
`/offline.html`. It never stores pages, `/api/*` responses or user data. Signing out, an idle
sign-out and "signed in elsewhere" clear its caches.

**New release:** nothing to do. Each build registers `/sw.js?v=<build id>`, and `/sw.js` is served
with `Cache-Control: no-cache`. A browser's next visit installs the new worker, which takes over
at once and deletes the previous build's cache.

**Kill switch** (a broken worker sticks, pages fail to load or show old files):

1. Replace the whole of `apps/web/public/sw.js` with:

   ```js
   // Kill switch: removes this service worker and every cache. It handles no requests, so pages
   // load straight from the network; it never reloads them (no loop if step 2 is missed).
   self.addEventListener('install', () => self.skipWaiting());
   self.addEventListener('activate', (event) => {
     event.waitUntil(
       (async () => {
         for (const key of await caches.keys()) await caches.delete(key);
         await self.registration.unregister();
       })(),
     );
   });
   ```

2. In `apps/web/src/lib/pwa.ts`, set `SERVICE_WORKER_ENABLED = false`. Pages then unregister the
   worker and clear its caches instead of registering it. Ship steps 1 and 2 **in the same
   deploy**: with step 1 alone, each page load registers the kill switch again (harmless, but
   wasted work).
3. Deploy as usual. Browsers check `/sw.js` on their next visit (it is never served from a cache),
   get the kill switch, and drop the worker. No one needs to clear anything by hand.
4. Leave both in place for at least two weeks, so that rarely used browsers get the kill switch.
   Then fix the worker, restore `sw.js` and the flag, and deploy again.

To check one browser: DevTools → Application → Service workers (should be empty after the kill
switch) and Cache storage (no `krosa-static-*` caches).

## Replace the Telegram bot

Group notices (docs/plan-group-chat-notifications.md) use one Telegram bot. Its username and token
are configuration only, so moving from the test bot to a PNC-owned bot needs no code change. The
token is a secret: it lives only in the worker's environment, never in the database, the UI, logs,
a chat message or a command argument.

1. **Create the bot.** In Telegram, talk to `@BotFather`: `/newbot`, choose a name and a username
   ending in `bot`. Keep **privacy mode on** (the default; `/setprivacy` → Enable): the bot then
   only receives commands addressed to it and service messages. Do not add a webhook.
2. **Set the configuration** in the server's env file (`/etc/ssrs/app.env`; with Compose,
   `/opt/ssrs/.env`), with `nano`, never by pasting the token in a command:
   - `TELEGRAM_BOT_TOKEN=<token from BotFather>` (worker only),
   - `TELEGRAM_BOT_USERNAME=<username without @>` (worker and API),
   - `WEB_ORIGIN=https://<public host>` must be set for the worker (notice links),
   - leave `TELEGRAM_API_BASE` unset (the worker refuses any other value in production).
     Store the token in the school's password manager.
3. **Restart the worker and the API** so both read the new values (native beta:
   `sudo systemctl restart ssrs-worker ssrs-api`). In the worker log, check
   `Telegram poller lock acquired` and no `TELEGRAM_BOT_USERNAME is not the bot of
TELEGRAM_BOT_TOKEN`; a username that does not match the token stops polling.
4. **Re-link every group.** Links made with the old bot do not move: for each generation, open
   **Group chat** → **Link a group**, add the new bot to the group, and type the shown
   `/link@<new bot> CODE` there within 10 minutes. Every re-linked group, the same one included,
   starts off and unverified: send a test message from the card, then turn the group on.
5. **Remove the old bot.** Remove it from every group (or in BotFather `/revoke` its token, then
   `/deletebot`). Notices still queued for the old bot fail or are skipped; they are never resent
   by the new one.

Turning notices off entirely: blank `TELEGRAM_BOT_TOKEN` and restart the worker. The poller stops,
and any queued notice is marked skipped (`NOT_CONFIGURED`).

A notice that did not arrive: the generation's **Group chat** card lists recent notices with their
status and reason (`SKIPPED` with `TERM_RELEASED_AGAIN`, `NOT_CONFIGURED`, a BROKEN link…). A
BROKEN link means the bot was removed from the group: re-link it, send a test, turn it on. Worker
logs never contain message text, names or chat titles.

## Transcript exports

Admins export from the student page (one file) or the generation page (a ZIP built by the worker,
kept 1 hour). Setup: [deployment.md](deployment.md) "Transcript PDFs (LibreOffice)"; rules:
decisions.md TR1–TR14.

- **PDF shows as unavailable** (`PDF_UNAVAILABLE`): LibreOffice is not installed or `SOFFICE_BIN`
  is wrong for the api or the worker. Check `soffice --version` as the service user, fix
  `SOFFICE_BIN`, restart api and worker (availability is cached for 5 minutes). Word export still
  works meanwhile.
- **`PDF_BUSY`** (503 on a single export): more than 3 PDF conversions were waiting in the API.
  Retry after a few seconds.
- **`PDF_CONVERSION_FAILED`**: LibreOffice ran but failed or took over 60 s. The export's message
  names the student ID; the worker log has the same line. Try that student's export alone; check
  memory (`free -m`) and disk (`df -h /`), since each conversion needs about 212 MB while it runs.
- **An export stays RUNNING**: the worker writes a heartbeat after every student. If it stops for
  10 minutes (worker restarted or killed), the worker's sweep marks the export `FAILED` /
  `INTERRUPTED`, and the admin can start a new one. Only one QUEUED or RUNNING export per
  generation is allowed (`EXPORT_RUNNING`).
- **Download says expired** (`EXPORT_EXPIRED`): the ZIP is dropped after 1 hour on purpose. Export
  again.
- **Students missing from the ZIP**: `README.txt` lists each skipped student's ID and reason
  (`WITHDRAWN` or `DROPPED_OUT` from the study status, `NAME_NOT_SPLIT` when first or last name is
  empty). Fix the
  student, then export again.
- **PDF on a developer laptop**: install LibreOffice (on Windows,
  `winget install --id TheDocumentFoundation.LibreOffice -e`), set
  `SOFFICE_BIN=C:\Program Files\LibreOffice\program\soffice.exe` in `.env`, restart `pnpm dev`.

## Server lost

Launch a new instance (checklist steps 6, 11–16) and move the Elastic IP to it (EC2 → Elastic IPs
→ Associate, tick "Allow this Elastic IP address to be reassociated"). Update the stack's
`InstanceId` parameter (CloudFormation → the stack → Update → Use current template) and the `beta`
environment secret `EC2_INSTANCE_ID`. The new server has no recorded releases, so deploy by pushing
the last good commit to `beta` again (for example an empty commit through a pull request), then
restore the newest backup with `--replace-live`.
