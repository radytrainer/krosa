# Runbook (beta server)

What to do on the beta server, by task. How it is set up: [deployment.md](deployment.md). First
install: [beta-checklist.md](beta-checklist.md). Admin-portal tasks: [operations.md](operations.md).

**Getting a shell.** `ssh -i ~/.ssh/<key>.pem ubuntu@<public host>` (the key and address are with
the owner). App commands run as the `ssrs` user: `sudo -u ssrs -H …`. Never paste a secret as a
command argument: edit the file with `sudo nano`.

**Never write to `krosa_beta`** (migrations, `psql` writes, restores) without the owner's approval
in that session. Every database write goes through `scripts/db-guard.sh krosa_beta …`.

## Deploy

There is no CI/CD: run the checks on your laptop first (`pnpm lint && pnpm typecheck && pnpm test`,
then `pnpm test:integration` and the e2e suite). Deploy outside class hours.

1. **Push** the branch to the server's bare repository from the laptop:
   `GIT_SSH_COMMAND="ssh -i ~/.ssh/<key>.pem" git push beta-server <branch>`.
2. **Check the disk**: `df -h /`. A build needs several hundred MB free ("Out of disk").
3. **Back up** if the release has a migration ("Backups" below).
4. **Update the code** on the server:

   ```bash
   sudo -u ssrs -H git -C /opt/ssrs/app fetch
   sudo -u ssrs -H git -C /opt/ssrs/app checkout <branch>      # usually already on it
   sudo -u ssrs -H git -C /opt/ssrs/app pull --ff-only
   sudo -u ssrs -H git -C /opt/ssrs/app log --oneline -1       # write the commit down
   ```

5. **Install and build**:

   ```bash
   sudo -u ssrs -H pnpm --dir /opt/ssrs/app install --frozen-lockfile
   sudo -u ssrs -H pnpm --dir /opt/ssrs/app build
   ```

   If `apps/api/dist` or `apps/worker/dist` is empty afterwards, delete its
   `dist/tsconfig.tsbuildinfo` and build again.

6. **Migrate** (only with the owner's approval, when the release adds migrations). As root, load
   `/etc/ssrs/owner.env` into the shell without printing it, then from `/opt/ssrs/app`:

   ```bash
   scripts/db-guard.sh krosa_beta "$OWNER_URL" pnpm db:deploy
   scripts/db-guard.sh krosa_beta "$OWNER_URL" pnpm db:app-role   # re-applies the app role's grants
   ```

   `OWNER_URL` stands for the owner URL in `owner.env` (use the name that file gives it); the
   app-role command also needs `APP_DB_PASSWORD` from the same file. db-guard prints the host and
   database first and refuses any other database.

7. **Restart**: `sudo systemctl restart ssrs-api ssrs-worker ssrs-web`, then
   `systemctl status ssrs-api ssrs-worker ssrs-web --no-pager`.
8. **Check**: `curl -s https://<public host>/health` → `OK`; sign in as an admin; open one student.

## Roll back

Code: check out the previous commit and repeat Deploy steps 5 and 7:

```bash
sudo -u ssrs -H git -C /opt/ssrs/app checkout <previous commit>
```

Migrations only go forward. If the new release's migration changed data, or the old code cannot
run on the new schema, restore the dump from Deploy step 3 ("Restore a backup"). Migrations should
stay backwards compatible (add, then remove in a later release).

## Deploy the roles release (Phase 1)

Once, for the release with the migrations `20261224090000_staff_role` and
`20261224090100_roles_permissions` (decisions.md RO1–RO11). **Not before 1 January 2027**, and only with
the owner's approval.

**Why the order matters.** After this release only an account with the Admin role can issue or reset a
password. Today's admin accounts become Managers and cannot. Without a working Admin account, nobody can.

1. [ ] The IT administrator who will hold the Admin account is available now.
2. [ ] Choose one student account you may reset (a test student, or a student waiting for a password).
3. [ ] Do Deploy steps 1 to 5. **Do not restart yet**: the old version keeps running.
4. [ ] Check that the backup of step 3 can be read: `pg_restore --list <dump> | grep -c "TABLE DATA"`.
5. [ ] Do Deploy step 6 (migrate, then `db:app-role`). The old version runs on the new tables.
6. [ ] Check the move, read only: every `ADMIN` account has a Manager row, so the two numbers are equal.

   ```bash
   # as root, with OWNER_URL loaded
   /usr/bin/psql -X "$OWNER_URL" -c "SELECT (SELECT count(*) FROM users WHERE role = 'ADMIN') AS admins,
     (SELECT count(*) FROM user_roles WHERE role_code = 'MANAGER') AS managers"
   ```

   On a second try after a rollback the migration does not run again: an admin account created on the old
   version in between has no role. The new Admin gives it one after step 8.

7. [ ] **Create the Admin account before the new version starts.** The IT administrator types
       the password. Until the restart this account cannot sign in: the old version does not know it.

   ```bash
   # as ssrs (sudo -u ssrs -H bash), from /opt/ssrs/app; loads the settings without printing them
   set -a; . /etc/ssrs/app.env; set +a
   scripts/db-guard.sh krosa_beta "$DATABASE_URL" \
     pnpm --filter @ssrs/api admin:create -- --username <name> --display-name "<Name>"
   ```

8. [ ] Restart (Deploy step 7), and at once, before telling anyone:
   - [ ] the Admin signs in and sees Staff accounts, Student accounts and the Audit log, nothing academic;
   - [ ] the Admin resets the password of the student from step 2, and that student signs in with it;
   - [ ] a former admin signs in as Manager and opens a generation, a student and the Sync center.
9. [ ] **If the Admin cannot sign in or cannot reset the password, roll back now** (below).
10. [ ] The Admin creates the Coordinator and other accounts. Managers send password requests to the Admin.

**Roll back.**

1. [ ] **First, while the new version still runs, look for people whose rights were reduced.** The old version
       reads only `users.role`, so a former admin who was made a Trainer or Admin, or has no role, gets every
       old right back. List them, and have the Admin disable each one in Staff accounts:

   ```bash
   # as root, with OWNER_URL loaded; read only
   /usr/bin/psql -X "$OWNER_URL" -c "SELECT u.username, r.role_code, u.status FROM users u
     LEFT JOIN user_roles r ON r.user_id = u.id
     WHERE u.role = 'ADMIN' AND coalesce(r.role_code, '') NOT IN ('MANAGER', 'COORDINATOR')"
   ```

2. [ ] Go back to the previous version ("Roll back" above: previous commit, build, restart). That is enough:
       the former admin accounts work as before. People may have to sign in again.

`STAFF` accounts, the new Admin included, cannot sign in on the old version: they see "An unexpected error
occurred". **Expect its audit page to fail** on every page or filter that includes an entry made by a `STAFF`
account, first of all the newest one. Nothing is lost; it works again on the new version. Rehearsed on
`ssrs_test` 2026-12-24 (API only; [progress.md](progress.md)).

Leave the new tables in place; they do no harm, and the next try continues from there. Remove them only if
the roles are given up. That needs a new backup and the owner's approval, and **it deletes every role
assignment**:

```bash
# as root, with OWNER_URL loaded; the previous version must already be running
scripts/db-guard.sh krosa_beta "$OWNER_URL" \
  /usr/bin/psql -X -v ON_ERROR_STOP=1 "$OWNER_URL" -f <path>/20261224090100_roles_permissions.sql
```

- The script is `packages/database/prisma/reverts/20261224090100_roles_permissions.sql` of this release.
  Copy it out before checking out the previous commit, which does not have it. Write `/usr/bin/psql` in
  full: plain `psql` makes db-guard look for a Docker container, and this server has none.
- It runs in one transaction: it puts back the earlier `ssrs_grant_app_role`, drops the four tables and
  the trigger, and removes its own migration record.
- The `STAFF` value and any `STAFF` account stay. PostgreSQL cannot drop an enum value.

## A migration failed

Prisma records the failed migration and refuses every later `db:deploy` (`P3009`) until it is
resolved.

1. Read the error. Prisma does not wrap a migration in one transaction: part of it may be applied.
   Check the tables it touches (`\d <table>` in `psql`, read only).
2. If part of it was applied and cannot be cleanly reversed by hand, restore the dump from Deploy
   step 3 instead.
3. Otherwise mark it rolled back, as the owner, through db-guard:
   `scripts/db-guard.sh krosa_beta "$OWNER_URL" pnpm --filter @ssrs/database exec prisma migrate resolve --rolled-back <migration name>`.
4. Fix the migration in a new commit and deploy again.

## Backups

**There are no automatic backups yet** (backlog). Before every deploy with a migration, and at least
weekly, take a dump as the owner and copy it off the server:

```bash
sudo install -d -m 700 -o root /var/backups/krosa
# as root, with OWNER_URL loaded from /etc/ssrs/owner.env:
pg_dump --format=custom --file=/var/backups/krosa/krosa_beta-$(date -u +%Y%m%d-%H%M).dump "$OWNER_URL"
```

Then copy the file to the school's storage (for example `scp` to the laptop, then an encrypted
drive). A dump holds real student data: never put it in the repository, a chat or a shared folder,
and delete old copies from the server once they are stored elsewhere.

## Restore a backup

Only with the owner's approval. Restore into a **new** database first and compare row counts, then
decide whether to switch.

```bash
# as the owner, through db-guard for every write:
scripts/db-guard.sh postgres "<owner URL to the postgres database>" psql -c 'CREATE DATABASE krosa_restore_<date> OWNER krosa_beta'
pg_restore --no-owner --dbname="<owner URL to krosa_restore_<date>>" /var/backups/krosa/<file>.dump
```

To make it live: stop the three services, rename the databases (`ALTER DATABASE … RENAME TO …`,
through db-guard), run `pnpm db:app-role` against the restored one, and start the services again.

## Restore one generation deleted by mistake

`ssrs_delete_generation` cannot be undone (decisions.md GL7–GL11). The only way back is a backup
taken before the deletion. Only with the owner's approval; never restore over the live database.

1. Find the deletion: the audit entry `generation.deleted` gives the generation id, code, time and
   counts. Pick the last backup taken before that time.
2. Restore that backup into a **new** database (`krosa_restore_<date>`), as in "Restore a backup".
3. Check that the code is not taken again in the live database (a new generation may have been
   created with it); if it is, stop and decide with the owner.
4. Copy the generation's rows from the restored copy into the live database, as the owner, in one
   transaction, parents first: generation → terms → term programs → term classes → grade scale →
   grade bands → sheet sources → users (role STUDENT) → students → student terms → student issues
   → offerings → offering programs → criteria → grading schemes → scheme items → enrollments →
   scores → score history → tab and column mappings → previews → sync jobs → sync errors →
   Telegram link, codes and notices (optional) → transcript exports (optional; they expire anyway).
   Use `INSERT … SELECT` over a `dblink` or `postgres_fdw` link, or `pg_dump --data-only` of those
   rows, filtered by `generation_id` (and by its student ids for users). Run every write through
   `scripts/db-guard.sh`. Inserts are allowed into the append-only tables; nothing is updated.
5. Compare the copied counts with the `generation.deleted` audit counts. Marks entered after the
   backup are lost and must be synced again from the sheets.
6. Students get their old accounts back but were signed out; their sessions are gone (they sign in
   again). Re-apply grants (`pnpm db:app-role`) if anything was created outside migrations.
7. Note the restore (date, generation code, counts, backup used) in operations.md, then drop the
   restored copy.

## Audit log retention

Archives audit log entries older than one month (age-encrypted) and deletes them, nightly at 00:00
Phnom Penh time (decisions.md AR1–AR9). **Not enabled yet.** Install and enable it only after
nightly backups (including `/var/backups/krosa/audit`) run and a restore has been tested, and
with the owner's approval:

1. `sudo apt install age`. Put the backup public key(s) (`age1…`, one per line; `#` comments allowed,
   nothing else) in `/etc/ssrs/age-recipients.txt`, owned by root, mode 600 (the job refuses a
   file not owned by root or writable by group/others). The private key stays off the server.
   Classic X25519 keys (`age1` + 58 characters) and post-quantum hybrid keys (`age1pq1…`, about
   1,950 characters; the `age-keygen` default since age 1.3) are both accepted. A post-quantum key
   needs age 1.3 or later on the server: check `age --version`; with an older apt package, make
   the backup key with `age-keygen -pq=false`.
2. `sudo install -d -m 700 -o root -g root /var/backups/krosa` (the job creates `audit/` inside, 700).
3. Take a dump ("Backups" above).
4. Copy `deploy/systemd/ssrs-audit-retention.service` and `.timer` to `/etc/systemd/system/`.
   Check the variable name in `/etc/ssrs/owner.env` (names only, never the values:
   `sudo cut -d= -f1 /etc/ssrs/owner.env`) and set it in the unit: the unit ships with the
   placeholder `${OWNER_URL}` in `ExecStart`; an unset name expands empty and db-guard refuses. Check
   `command -v node` and fix the `/usr/bin/node` in `ExecStart` if it differs; check
   `command -v age` against `SSRS_AGE_BIN`. `owner.env` must be plain `KEY=value` lines (no `export`,
   no shell quoting tricks), since systemd reads it, not a shell. `sudo systemctl daemon-reload`.
5. Dry run (counts only, writes nothing), as root from `/opt/ssrs/app` with the owner URL loaded:
   `SSRS_AUDIT_RETENTION_DB=krosa_beta scripts/db-guard.sh krosa_beta "$OWNER_URL" node packages/database/dist/cli/audit-retention.js --dry-run`
   → `{"dryRun":true,"cutoff":"…","eligible":<n>}`. Do not use `pnpm db:audit-retention` on the
   server: always the db-guard command (or the unit).
6. `sudo systemctl enable --now ssrs-audit-retention.timer`; check with
   `systemctl list-timers ssrs-audit-retention`.

| What      | Command                                                                                      |
| --------- | -------------------------------------------------------------------------------------------- |
| Last runs | `journalctl -u ssrs-audit-retention -n 50` (one JSON line per run: counts, cutoff, duration) |
| Run now   | `sudo systemctl start ssrs-audit-retention`                                                  |
| Disable   | `sudo systemctl disable --now ssrs-audit-retention.timer`                                    |

Exit codes: 0 done (or another run held the lock). 1 failed: the failing batch rolled back and
its file removed, except when COMMIT itself failed (outcome unknown, so the file is kept); earlier
batches stay done and are recorded with `failed: true`. 2 refused: no owner URL, a wrong or
missing `SSRS_AUDIT_RETENTION_DB`, an invalid or unsafe recipients file, or a bad archive
directory.

### Read an audit archive

Only with the owner's approval, on a trusted machine (never the server: the private key stays off
it). The private key and the plain text live only in a private directory in `/dev/shm`, removed
afterwards:

```bash
umask 077
d=$(mktemp -d /dev/shm/audit.XXXXXX)
# paste the private key from the password manager into "$d/key.txt" (e.g. with an editor), then:
age -d -i "$d/key.txt" audit-<stamp>-b0001.jsonl.gz.age | gunzip > "$d/audit.jsonl"
# read "$d/audit.jsonl" (one JSON object per line), then:
rm -r "$d"
```

`/dev/shm` is memory, but tmpfs pages can be swapped to disk: prefer a machine with encrypted or no
swap. Never write the plain text or the private key anywhere else, a chat or a ticket.

## Rotate a secret

Edit `/etc/ssrs/app.env` (or `owner.env`) with `sudo nano`, update the password manager, then:

| Secret              | Steps                                                                                                                   | Effect                        |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `JWT_ACCESS_SECRET` | new value; restart `ssrs-api ssrs-worker`                                                                               | Everyone is signed out        |
| Redis password      | change it in `/etc/redis/ssrs.conf` and `REDIS_URL`; restart `redis-server`, then the three apps                        | ~30 s of errors               |
| `APP_DB_PASSWORD`   | new value in `owner.env` and in `DATABASE_URL`; `pnpm db:app-role` through db-guard; restart api and worker             | Brief errors while restarting |
| Owner password      | `ALTER ROLE krosa_beta PASSWORD …` through db-guard, then update `owner.env`                                            | None for the running apps     |
| Google key          | new key in Google Cloud; replace `/etc/ssrs/google-sa.json` (root:ssrs 440); restart api and worker; delete the old key | None                          |
| Telegram bot token  | "Replace the Telegram bot" below                                                                                        | Groups must be re-linked      |
| `SENTRY_DSN`        | new value; restart api and worker                                                                                       | None                          |

## Read logs

| What                        | Command                                                                      |
| --------------------------- | ---------------------------------------------------------------------------- |
| Services                    | `systemctl status ssrs-api ssrs-worker ssrs-web caddy --no-pager`            |
| One service                 | `journalctl -u ssrs-api -f -n 100` (also `ssrs-worker`, `ssrs-web`, `caddy`) |
| API errors in the last hour | `journalctl -u ssrs-api --since -1h \| grep '"level":50'`                    |
| One request                 | `journalctl -u ssrs-api \| grep '<X-Request-Id>'`                            |
| Deployed commit             | `sudo -u ssrs -H git -C /opt/ssrs/app log --oneline -1`                      |
| Memory now                  | `free -m`; `systemctl status ssrs-api` (Memory line)                         |

API and worker logs are JSON with passwords, tokens, cookies and keys redacted; never paste log
lines with student names into tickets or chat. Keep the journal small:
`sudo journalctl --vacuum-size=200M`.

## Out of memory

Signs: slow pages, a service restarting (`systemctl status`), `dmesg -T | grep -i oom`, swap use
near 1 GB in `free -m`.

1. `free -m` and `systemctl status ssrs-api ssrs-worker ssrs-web`: which one uses most.
2. Keep `WORKER_CONCURRENCY=1`. A transcript PDF needs about 212 MB while it converts.
3. Short term: `sudo systemctl restart <service>`.
4. If it repeats: stop the instance, change it to a larger type (EC2 → Instance settings → Change
   instance type), start it. The disk and data stay; the services start on boot.

## Out of disk

The disk is small (6.7 GB). Signs: a build or `pnpm install` fails, writes fail.

1. `df -h /`; `sudo du -xh --max-depth=2 / 2>/dev/null | sort -h | tail -20`.
2. Journal: `sudo journalctl --vacuum-size=200M`.
3. pnpm store: `sudo -u ssrs -H pnpm store prune`.
4. Old dumps in `/var/backups/krosa`, once they are stored elsewhere.
5. Database growth (read only): `SELECT pg_size_pretty(pg_database_size('krosa_beta'))`.
6. Still full, or before installing LibreOffice: grow the volume (EC2 → Volumes → Modify → larger
   size), then `sudo growpart /dev/nvme0n1 1 && sudo resize2fs /dev/nvme0n1p1` (check the device
   with `lsblk`).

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
2. **Set the configuration** in `/etc/ssrs/app.env` with `sudo nano`, never by pasting the token in
   a command:
   - `TELEGRAM_BOT_TOKEN=<token from BotFather>` (worker only),
   - `TELEGRAM_BOT_USERNAME=<username without @>` (worker and API),
   - `WEB_ORIGIN=https://<public host>` must be set for the worker (notice links),
   - leave `TELEGRAM_API_BASE` unset (the worker refuses any other value in production).
     Store the token in the school's password manager.
3. **Restart the worker and the API** so both read the new values
   (`sudo systemctl restart ssrs-worker ssrs-api`). In the worker log
   (`journalctl -u ssrs-worker`), check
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
  is wrong for the api or the worker. Check `sudo -u ssrs -H soffice --version`, fix
  `SOFFICE_BIN` in `/etc/ssrs/app.env`, `sudo systemctl restart ssrs-api ssrs-worker` (availability is cached for 5 minutes). Word export still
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

## Follow-up API key

The Student Follow-up system reads students with one shared API key (docs/integration/follow-up-api.md
Part A, docs/security.md "Follow-up integration"). The server keeps only the key's SHA-256 hash, in
`INTEGRATION_API_KEY_HASHES` in `/etc/ssrs/app.env` (at most 2, comma-separated). Run the command as
`ssrs`, from `/opt/ssrs/app`. It writes nothing anywhere.

- **Create a key:** `pnpm --filter @ssrs/api integration:new-key`. It prints the key and its hash
  once. Put the hash in `INTEGRATION_API_KEY_HASHES`, then `sudo systemctl restart ssrs-api`. Store
  the key in the password manager and give it to the Follow-up team only through a secure channel.
- **Rotate it:** create a new key and add its hash after the old one
  (`INTEGRATION_API_KEY_HASHES=<old>,<new>`), restart `ssrs-api`, give the new key to the Follow-up
  team. When they confirm they switched, remove the old hash and restart again.
- **Revoke it** (the key leaked): remove its hash and restart `ssrs-api`. Calls with it get `401`
  at once. Then create a new key as above.
- **The route with marks** (`GET /integration/students/{studentId}`) is off by default and answers
  404 to a valid key. To turn it on: `INTEGRATION_STUDENT_RESULTS_ENABLED=true`, restart `ssrs-api`.
- **Turn Part A off:** blank `INTEGRATION_API_KEY_HASHES` and restart `ssrs-api`; every
  integration route answers 404.
- Refused calls are audited (`integration.auth.failed`, `integration.rate_limited`); successful
  calls are only in the API log.

## Follow-up posts (Part B): turn off, on, or resend

When an admin releases a term, the worker posts each ACTIVE student who failed a subject to the
Follow-up system (docs/integration/follow-up-api.md Part B, decisions.md FU11–FU14). Settings in
`/etc/ssrs/app.env`: `FOLLOWUP_POSTS_ENABLED` (**off unless `true`**, FU15), `FOLLOWUP_BASE_URL` (https), `FOLLOWUP_USERNAME`, `FOLLOWUP_PASSWORD`. Nothing
is stored in the database; posts are jobs in Redis (queue `followup`).

- **Turn off:** set `FOLLOWUP_POSTS_ENABLED=false` (or remove it), then
  `sudo systemctl restart ssrs-api ssrs-worker`. Each logs one line, for example "Follow-up posts
  are off: FOLLOWUP_POSTS_ENABLED is not true". Releases work as before and queue nothing.
- **Queued posts stay.** Posts waiting or being retried when it is turned off are kept in Redis and
  sent when it is turned on again (still-failing students only, with the scores of that moment).
- **Turn on:** set `FOLLOWUP_POSTS_ENABLED=true` and the other three (https URL), then `sudo systemctl restart ssrs-api ssrs-worker`.
  Releases made while it was off are not sent; resend them if needed (below).
- **Resend a term** (it was released while Part B was off, a release could not be queued, or posts
  failed): `pnpm --filter @ssrs/api followup:resend -- --generation GEN2027 --term 2`. It
  refuses unless Part B is on and the term has released subjects, prints the target database host
  and name, queues the term once and writes one audit entry (`followup.resend`) to that database.
  Run it with the server's settings loaded, as for `admin:create`. The worker posts every currently
  failing ACTIVE student with new keys; the Follow-up side decides what to do with repeats.
- **Where to look:** the worker log (counts per release, one line per post, ids only); audit
  actions `followup.release.not_queued` (a release could not be queued: resend it),
  `followup.release.failed` (the worker could not work out the term's failing students, for
  example the database was down: resend it) and `followup.post.failed` (a post that failed for
  good: student ID, term, status code). Their token
  is cached in Redis key `ssrs:v1:followup:token`; deleting the key forces a fresh sign-in.
- **Wrong password on their side:** posts retry with backoff for about 4 hours, then fail with an
  audit entry each. Fix the setting, restart, and resend the term.

## Follow-up after a release (System cards)

Releasing a term leaves one row in `followup_release_runs`. The worker takes it within about 15 seconds
and adds the students who failed a subject to Follow-up (plan-student-followup.md §8). There is no
setting. It is not the posts to the outside system above.

- **First deploy:** migrate before the restart. Terms already released get nothing; releasing one again
  adds its failing students. **Going back to an older version** after System added something: that version
  cannot show those cards (error 500), and the revert script refuses. Fix forward or restore the backup.
- **Nobody was added** and the worker log warns `the grade scale is not confirmed`: confirm the
  generation's grade scale, then release the term again.
- **A FAILED run** could not be finished for at least one student in five attempts (about 80 minutes, less
  after a worker restart). The other students are done, except when many rows were locked
  (`LOCK_TIMEOUT`): three in a row end an attempt. The worker log has one line `Follow-up release run
failed` with the kinds of error, the audit log one entry `followup.run.failed` (ids and counts). See the
  open and failed runs:

  ```sql
  SELECT id, term_id, status, attempts, created_at FROM followup_release_runs WHERE status <> 'DONE';
  ```

- **Try again:** find and fix the cause first. Then, with the owner's approval and through
  `scripts/db-guard.sh`, make the run open again; nothing is written twice:

  ```sql
  UPDATE followup_release_runs SET status = 'PENDING', attempts = 0, finished_at = NULL
   WHERE id = '<run id>' AND status = 'FAILED';
  ```

  Releasing the term again works too, but also sends what a release sends (posts, group notice).

## Follow-up files (AWS setup, turn on or off)

Off until `FOLLOWUP_FILES_STORAGE` is set (decisions.md FL7). First confirm PNC has the students'
permission for photos (FL9). In the AWS console, region `ap-southeast-2`:

1. **Bucket.** Private: Block Public Access fully on, ACLs disabled, default encryption on, **versioning
   and Object Lock off** (with versions, a file "removed for good" would stay). Add a bucket policy that
   refuses requests without TLS (`aws:SecureTransport` false).
2. **Scan.** GuardDuty → Malware Protection for S3 → enable for this bucket and turn on **tagging of
   scanned objects**, before the first upload (older files are never tagged). Also add the AWS
   [tag-based access policy](https://docs.aws.amazon.com/guardduty/latest/ug/tag-based-access-s3-malware-protection.html):
   reads need a clean tag and only GuardDuty may set it. The worker reads the tag `GuardDutyMalwareScanStatus`; without it every file ends
   as "could not be checked".
3. **Server access.** An IAM role for EC2, attached to the instance, with only `s3:PutObject`,
   `s3:GetObject`, `s3:DeleteObject` and `s3:GetObjectTagging` on `<bucket>/followup/*`. Not
   `s3:PutObjectTagging`: the server must not be able to mark a file clean. No access keys.
4. **Budget.** A billing alarm; prices are in plan-student-followup.md §7.
5. **Server.** Set `FOLLOWUP_FILES_STORAGE=s3`, `FOLLOWUP_FILES_BUCKET` and `FOLLOWUP_FILES_REGION` in
   `/etc/ssrs/app.env`, restart `ssrs-api` and `ssrs-worker`.
6. **Check.** On a test student's card upload a PDF: it becomes Ready and downloads. Then upload the
   harmless EICAR test text inside an accepted file: it must become Blocked.

Turn off: remove `FOLLOWUP_FILES_STORAGE` and restart both; the section is hidden and nothing is
deleted; deletions already made are finished when files are on again.

A deleted file is gone for good: the worker removes it from storage within seconds (it looks every 15
seconds, and tries again after a storage error; the worker log shows `removal of <id> failed`).

**Before the first start of this version on a database that already has files:** the worker's first
run also removes every file deleted earlier, when a deletion could still be undone for 30 days. Count
them and tell the owner first:

```sql
SELECT count(*) FROM followup_attachments WHERE deleted_at IS NOT NULL AND purged_at IS NULL;
```

Database backups do not contain the files. After restoring an older database, files removed
since then cannot come back, and files added since then stay in the bucket without a row.

## Server lost

Without automatic backups, the data since the last dump copied off the server is lost. Launch a new
instance and set it up with [beta-checklist.md](beta-checklist.md), push the last good commit,
deploy, then restore the newest dump ("Restore a backup"). Point the public address at the new
instance.
