# Operations

Last updated: 2026-12-02 (native beta server, no Docker).

Running the system after it is installed ([deployment.md](deployment.md)). Server procedures
(deploy, roll back, restore, rotate secrets, logs, low memory or disk) are in
[runbook.md](runbook.md). Server commands run over SSH; app commands as the `ssrs` user.

## 1. Health and logs

| Check         | Command                                                                  | Healthy result               |
| ------------- | ------------------------------------------------------------------------ | ---------------------------- |
| Services      | `systemctl status ssrs-api ssrs-worker ssrs-web caddy`                   | every one `active (running)` |
| Public check  | `curl -fsS https://<public host>/health`                                 | `OK`                         |
| Recent errors | `journalctl -u ssrs-api -u ssrs-worker --since -1h \| grep '"level":50'` | nothing                      |
| Disk          | `df -h /`                                                                | under 80 %                   |
| Sync failures | Admin portal → Dashboard → _Failed syncs_                                | 0 in the last 7 days         |

Logs are JSON, one line per event, with `req.id` (API) or `syncJobId` (worker). Passwords,
tokens, cookies and keys are redacted before logging. If `SENTRY_DSN` is set, unexpected errors also
appear in Sentry (api and worker; the web app has no Sentry yet, [backlog.md](backlog.md)).

## 2. Backups and restore

**What is backed up:** the PostgreSQL database, which holds everything (accounts, results, audit
log). Redis holds the job queue, caches, rate limits, revoked sessions and the worker heartbeat, and
needs no backup. The Google key and `/etc/ssrs/app.env` / `owner.env` are configuration: keep a
copy in the school's password manager.

**Automatic:** none yet ([backlog.md](backlog.md)). Take a manual dump before every deploy with a
migration and at least weekly, and copy it off the server ([runbook.md](runbook.md) "Backups").

**On demand, restore drill and real restore:** [runbook.md](runbook.md) "Backups" and "Restore a
backup". Always restore into a new database first and compare row counts before switching.

| Restore drill | Date | Backup file | Result | By  |
| ------------- | ---- | ----------- | ------ | --- |
|               |      |             |        |     |

## 3. Routine checklists

**Daily (glance at it):** no failed syncs on the dashboard; the public check answers `OK`.

**Weekly:** a manual dump copied off the server; services active; `df -h /` under 80 %; `free -m`
(swap under 500 MB); review the audit log for
unexpected `auth.account.locked`, `student.credentials.issued` or `scheme.published` activity.

**Monthly:** restore drill ([runbook.md](runbook.md)); security updates install themselves
(unattended-upgrades, if enabled): reboot in a quiet hour when `/var/run/reboot-required` exists;
confirm the certificate renews (Caddy logs).

**Every term:**

- Archive the generation of students who have left (Generations → Archive): its data becomes
  read-only.
- Check each term's release state on its generation page before telling students.
- The Admin disables the accounts of staff who no longer need access.

## 4. Common tasks

| Task                             | How                                                                                                                                                                                                  |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add a staff account              | The Admin: Staff accounts → _New account_, choose the role, hand over the temporary password. The first Admin is created on the server ([runbook.md](runbook.md) "Deploy the roles release", step 7) |
| A student forgot their password  | The Admin: Student accounts → the student → _Reset password_. Managers and Coordinators ask the Admin                                                                                                |
| Issue first passwords to a class | The Admin: Student accounts → _Issue credentials_ → by generation and class → CSV                                                                                                                    |
| Disable an account               | The Admin: Student accounts or Staff accounts → the person → _Disable_ (signs them out everywhere)                                                                                                   |
| A sync failed                    | Sync center → the job: the failure code and every rejected row with its sheet location. Fix the sheet, then _Retry_                                                                                  |
| Release results to students      | Generations → the generation → _Release scores_ on the term                                                                                                                                          |
| Change a term's sheet            | Generations → the generation → _Edit_ on the term → _Replace_. Review the tabs, run and confirm the preview, then _Sync now_ ([google-sheets-template.md §6](google-sheets-template.md))             |
| Disconnect a term's sheet        | Same dialog → _Remove_. Scores stay. Blocked during a sync or while a new sheet is waiting                                                                                                           |
| Rotate the Google key            | [runbook.md](runbook.md) "Rotate a secret"                                                                                                                                                           |
| Rotate `JWT_ACCESS_SECRET`       | [runbook.md](runbook.md) "Rotate a secret" (signs everyone out)                                                                                                                                      |

## 5. Pilot plan (first deployment)

Start with **one generation** before moving the whole school onto the system.

1. **Prepare (week 0).** Install on the server ([beta-checklist.md](beta-checklist.md)). Create
   one Admin for accounts and passwords, and one Manager or Coordinator account per registrar. Take a backup and run the restore drill.
2. **Connect one generation.** Create the generation, connect each term's sheet, detect its tabs,
   confirm each subject and fix what is reported in the sheet. Then sync. Compare 10–20 students'
   final scores with the spreadsheet by hand.
3. **Keep results hidden** while checking: subjects stay hidden until their term is released. Review
   a few students in the admin view (it shows hidden subjects).
4. **Release to a small group.** Issue credentials to one class (CSV, distributed by the class
   teacher), release the term, and collect feedback for one to two weeks: sign-in problems,
   unclear results, wrong marks.
5. **Measure.** Track: students who signed in; support requests and their causes; sync failures; any
   result corrected after release. Agree a go/no-go with the registrar's office.
6. **Expand.** Remaining classes of the generation, then the other generations one at a time.

**Roll back the pilot** at any point with _Hide scores_ on the term (students then see nothing) or
disabling the accounts; the spreadsheets remain the source of truth throughout.

## 6. Note for students: the app on your phone

Hand this to students with their first password.

- **Install it:** on Android (Chrome), open the site and tap _Install_ (or ⋮ → _Add to home
  screen_). On an iPhone (Safari), tap _Share_ → _Add to Home Screen_.
- **iPhone:** the home-screen app and Safari count as **two separate browsers**. You can be signed
  in on only one at a time: signing in on one signs you out of the other. Use one of them.
- **Shared phone or computer:** always tap _Sign out_ when you finish. Nothing about your results
  is kept on the device.
- **No connection:** the app shows an "offline" page. Your results need the internet.
