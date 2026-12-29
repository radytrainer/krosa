# Beta server checklist

First installation of the beta server, in order. This is how the server running since 2026-11-19
was set up (native: systemd, apt packages, no Docker, no CI/CD). How it works:
[deployment.md](deployment.md). Later operation: [runbook.md](runbook.md).

Placeholders: `<public host>` (the address users open), `<key>` (the SSH key file). Keep both, and
every secret, in the school's password manager, not in the repository. Never paste a secret as a
command argument: edit files with `sudo nano`.

## A. AWS

1. **Instance.** EC2 in `ap-southeast-2` (Sydney), Ubuntu 26.04 LTS. Give it enough disk for
   builds and LibreOffice (the current server has 6.7 GB, which is tight: plan 10 GB or more).
2. **Security group.** Inbound 22 (SSH, your address only if possible), 80 and 443. Nothing else:
   PostgreSQL and Redis stay on the server.
3. **Address.** A fixed public IP (Elastic IP) and a host name pointing at it.
4. **SSH key.** Download the key pair once; store it in the password manager.

## B. Server

5. **Base.** `sudo apt update && sudo apt upgrade -y`; a 1 GB swap file; `sudo ufw allow 22,80,443/tcp`
   then `sudo ufw enable`; time zone UTC.
6. **Packages.** Node.js 22, pnpm 11 (`npm install -g pnpm@11`), PostgreSQL, Redis, Caddy.
7. **App user.** A system user `ssrs` with home `/opt/ssrs` (mode 700). Everything the app runs as
   is this user.
8. **Code.** A bare repository `/srv/krosa.git` (owner `ubuntu`). From the laptop:
   `git remote add beta-server ubuntu@<public host>:/srv/krosa.git`, then
   `GIT_SSH_COMMAND="ssh -i ~/.ssh/<key>.pem" git push beta-server <branch>`. On the server, clone it
   as `ssrs` into `/opt/ssrs/app`. The server needs no GitHub access.
9. **Database.** As `postgres`: a role `krosa_beta` (LOGIN, CREATEROLE, a new `openssl rand -hex 32`
   password) owning a database `krosa_beta`. The application role `krosa_beta_app` is created by
   the migrations.
10. **Redis.** `/etc/redis/ssrs.conf` (included from the main config): `requirepass` with a new
    random password, `bind 127.0.0.1`, `maxmemory` with `noeviction` (BullMQ needs it).
11. **Settings.**
    - `/etc/ssrs/app.env` (root:ssrs, 640) from [`deploy/.env.beta.example`](../deploy/.env.beta.example),
      with new secrets.
    - `/etc/ssrs/owner.env` (root, 600): the owner URL for `krosa_beta` and `APP_DB_PASSWORD`.
    - `/etc/ssrs/google-sa.json` (root:ssrs, 440): the Google service-account key.
12. **Build and migrate.** As in [runbook.md](runbook.md) "Deploy", steps 5 and 6:
    `pnpm install --frozen-lockfile`, `pnpm build`, then `pnpm db:deploy` and `pnpm db:app-role`
    through `scripts/db-guard.sh krosa_beta …`.
13. **Services.** Three systemd units, user `ssrs`, working directory `/opt/ssrs/app`,
    `EnvironmentFile=/etc/ssrs/app.env`, `Restart=on-failure`, started after PostgreSQL and Redis:
    - `ssrs-api`: the built API, listening on 127.0.0.1:4000;
    - `ssrs-worker`: the built worker;
    - `ssrs-web`: `next start` for `apps/web` on 127.0.0.1:3000.
      `sudo systemctl enable --now ssrs-api ssrs-worker ssrs-web`.
14. **Caddy.** Copy [`deploy/Caddyfile`](../deploy/Caddyfile) to `/etc/caddy/Caddyfile`, replace
    `{$SITE_ADDRESS}` with `<public host>` and `{$ACME_EMAIL}` with the school's address,
    `sudo systemctl reload caddy`. Caddy gets the certificate itself.

## C. Go live

15. **First administrator.** Create it with the command below; the
    password is asked without echo. This is the Admin role: accounts and
    passwords only. Sign in as that person and create a Manager for the academic work.

    ```bash
    # as ssrs (sudo -u ssrs -H bash), from /opt/ssrs/app; loads the settings without printing them
    set -a; . /etc/ssrs/app.env; set +a
    scripts/db-guard.sh krosa_beta "$DATABASE_URL" \
      pnpm --filter @ssrs/api admin:create -- --username <name> --display-name "<Name>"
    ```

16. **Checks.** `curl -s https://<public host>/health` → `OK`; `curl -sI https://<public host>/login`
    shows `strict-transport-security` and `content-security-policy`; `http://` redirects to
    `https://`; ports 5432 and 6379 are closed from outside.
17. **First backup.** Take a dump and copy it off the server ([runbook.md](runbook.md) "Backups").

Then tell beta users the address.

## D. Optional features

Each one needs its migration in `krosa_beta` first (owner approval, through `scripts/db-guard.sh`).

18. **Telegram group notices** (decisions TG1–TG6). Create a test bot with `@BotFather`, put
    `TELEGRAM_BOT_TOKEN` (worker only) and `TELEGRAM_BOT_USERNAME` (worker and API) in
    `/etc/ssrs/app.env`, check `WEB_ORIGIN` is the public address, restart api and worker. The
    worker log shows `Telegram poller lock acquired`. During beta, link only a small test group,
    never a real generation group. Changing or removing the bot: [runbook.md](runbook.md) "Replace
    the Telegram bot".
19. **Transcript PDFs** (decisions TR9). Grow the disk by 2–4 GB first, then install LibreOffice and
    Carlito and set `SOFFICE_BIN` ([deployment.md](deployment.md) "Transcript PDFs"). Restart api
    and worker, then export one student's PDF and open it: this is the first run of the app's
    converter against a real LibreOffice. Without these steps, Word export works and PDF shows as
    unavailable.
20. **Follow-up photo and files** (decisions FL1–FL9). A private S3 bucket, GuardDuty scanning and an
    instance role: [runbook.md](runbook.md) "Follow-up files".
