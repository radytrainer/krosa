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

## Server lost

Without automatic backups, the data since the last dump copied off the server is lost. Launch a new
instance and set it up with [beta-checklist.md](beta-checklist.md), push the last good commit,
deploy, then restore the newest dump ("Restore a backup"). Point the public address at the new
instance.
