# Progress

Last verified: 2026-12-02, branch feature/export-trandscript (sections below carry their own dates).

Legend: ✅ done · 🟡 in progress · ⬜ pending · ⛔ blocked · unverified = finished at the time, but the
code was later removed or changed, so it cannot be checked now

_Last updated: 2026-12-29_

## SITS integration guide and handover documents (2026-12-29)

Documents only; code changed in comments only. New: [system-guide.md](system-guide.md) (how the system
works, handover checklist), [README.md](README.md) (index), the SITS contract
([integration/sits-student-sync.md](integration/sits-student-sync.md) and `.yaml`, decision FU16) and
`AGENTS.md`. Finished documents moved to [archive/](archive/README.md). The guide's sample code was run
against the API on `ssrs_test` with 405 invented students (3 pages), a wrong key and an unknown
generation. Not verified: SITS itself, the beta server.

## Automatic add on release, Phase 4 (2026-12-29, built, not deployed)

Decisions AA1–AA7. Branch `feature/followup-phase4`. Migration `20261229120000_followup_release_runs`
applied to `ssrs_test` and, with the owner's approval after a restore-tested backup, to the local
`ssrs` (2026-12-29); `krosa_beta` waits for approval. Team mode:
task-reviewer and security-reviewer PASS; their code findings were fixed and not reviewed again.
QA PASS, no product defect.

| Check                  | Result                                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| lint, typecheck, build | pass                                                                                                                   |
| unit                   | 885 pass                                                                                                               |
| integration            | 1,172 pass, 5 skipped                                                                                                  |
| e2e                    | 105 pass, 11 skipped; the 11 session-rule tests pass in their own run                                                  |
| Acceptance             | 20 of 20 checks through the built API and worker, with workbooks read from files                                       |
| Way back               | on a copy of `ssrs_test`: stops when System has added anything, otherwise restores the old schema                      |
| Not verified           | real Google Sheets, the beta server, a real phone; the retry waits and an unconfirmed grade scale only by worker tests |

## Permanent file deletion, action menus, moves in the thread (2026-12-29, built, not deployed)

The owner's choice (decisions.md FL5, LB10). A deleted file or photo cannot be restored: the worker
removes the stored file on its next run. Files and the photo have a "…" menu (Download, Delete;
Replace, Delete), with the confirmation after it. Moving a student out or back shows as a centred line
between the comments. No migration. Team mode without the QA agent: security and code review PASS;
their findings are fixed (a replacement whose storing fails keeps the old photo). Tests on `ssrs_test`
only: the affected API, worker, web and end-to-end tests. Not verified: real S3 and GuardDuty, a real
touch device, the full suites. Before this version starts on a database with files, see the runbook:
files deleted earlier under the 30-day promise go on the first run.

## Formatted reason and same-size board cards (2026-12-29, built, not deployed)

Decisions LB8 and LB9. Branch `feature/followup-phase1`. Migration `20261229110000_followup_rich_reason`
applied to `ssrs_test` and, with the owner's approval after a restore-tested backup, to the local
`ssrs` (2026-12-29); `krosa_beta` waits for approval. Team mode without the
QA agent (the owner tests by hand): task-reviewer and security-reviewer PASS; their findings were fixed
or accepted, and the fixes not reviewed again.

| Check                  | Result                                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| lint, typecheck, build | pass                                                                                                                    |
| unit                   | pass                                                                                                                    |
| integration            | the affected files only: 216 pass in the API, 20 pass in the database package                                           |
| e2e                    | `followup`, `followup-files` and `roles` specs, 27 pass, before the last small API fixes                                |
| Way back               | `reverts/20261229110000_followup_rich_reason.sql` run on `ssrs_test` through db-guard, then the migration applied again |
| Not verified           | the full integration and e2e suites, a real phone, a screen reader, a board with many very large reasons                |

## Labels and chat-style comments on follow-up cards (2026-12-29, built, not deployed)

Decisions LB1–LB7 and FC5. Branch `feature/followup-phase1`. Migrations
`20261229100000_followup_label_events` and `20261229100100_followup_labels` applied to `ssrs_test`
and, with the owner's approval after a restore-tested backup, to the local `ssrs` (2026-12-29);
`krosa_beta` waits for approval. Comments are formatted text (Tiptap 3.35.3) in a
chat panel; labels are one shared, coloured list. Team mode: security-reviewer PASS, task-reviewer
CHANGES NEEDED; the findings of both were fixed and not reviewed again. QA PASS with three small
defects, all fixed: pasted table cells ran together, Undo brought a sent comment back, a heading in a
pasted list left an empty bullet.

| Check                  | Result                                                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| lint, typecheck, build | pass                                                                                                                                |
| unit                   | 863 pass, and 12 in the web app                                                                                                     |
| integration            | 1140 pass, 5 skipped, not in one run: two tests were out of date or read the local `.env`; corrected, and those two files passed    |
| e2e                    | 99 pass, session-rules 11 on their own; after QA's defects were fixed only `followup.spec` ran again, 11 pass                       |
| Way back               | `reverts/20261229100100_followup_labels.sql` run on `ssrs_test` through db-guard, then the migration applied again                  |
| Not verified           | pasting from real Word, Excel or Google Sheets, a real phone, other browsers, screen readers                                        |
| Known, minor           | an unsent comment is lost on reload or when the tab closes; new comments of others appear only after a reload or return to the page |

## Photo and files on follow-up cards, Phase 3 (2026-12-28, built, not deployed)

Plan: `plan-student-followup.md`; decisions FL1–FL9. Branch `feature/followup-phase1`. Migrations
`20261229090000_followup_file_events` and `20261229090100_followup_files` applied to `ssrs_test`
and, with the owner's approval after a restore-tested backup, to the local `ssrs` (2026-12-28);
`krosa_beta` waits for approval. Team mode: task-reviewer and security-reviewer PASS
(findings fixed), QA PASS with two small defects. Fixed after QA: workbooks whose linked workbook is
missing or has a long path were refused as "contains macros". Left as it is: "Last changed" on a card
does not count comments or files.

After the owner tried it (2026-12-28): the board cards show the photo (a thumbnail route, loaded when in
view) and the photo on the card page is bigger. Both reviews PASS, findings fixed; the affected API
files and `followup-files.spec` (6) pass, the full suites were not run again.

| Check                  | Result                                                                                                                                                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lint, typecheck, build | pass                                                                                                                                                                                                                              |
| unit                   | 814 pass; after the last fix only the file checks again, 59 pass                                                                                                                                                                  |
| integration            | 1119 pass, 5 skipped, not in one run: one test failed when the laptop slept and three guard tests did not know the new routes (extended); those four files then passed, 90                                                        |
| e2e                    | 96 pass, not in one run: one spec expected an old message, and passed after the text was corrected; session-rules 11 on their own; QA's browser spec 9                                                                            |
| Not verified           | real S3 and GuardDuty, signed links in a browser, a 10 MB upload through the server's proxy, memory on the server, files saved by real Excel or Google Docs, photos from a real phone; the way back ran on a disposable copy only |
| Known, minor           | a Trainer cannot clear a blocked or failed file; "Not uploaded" stays until the next upload or a reload                                                                                                                           |

## Trainers view the academic pages, RO12 (2026-12-28, built, not deployed)

Dashboard, Generations, Students and Subject monitoring are view-only for Trainers, unreleased marks
included. Branch `feature/followup-phase1`. Migration `20261228090000_trainer_view_access` applied to
`ssrs_test` and, with the owner's approval after a backup, to the local `ssrs` (2026-12-28);
`krosa_beta` waits for approval. Team mode: task-reviewer and
security-reviewer PASS (low findings fixed or accepted), QA PASS with no product defect.

| Check                  | Result                                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| lint, typecheck, build | pass                                                                                                                         |
| unit                   | 726 pass                                                                                                                     |
| integration            | 1087 pass, 5 skipped                                                                                                         |
| e2e                    | 90 pass; session-rules (skipped there) 11, Trainer sync 2, `trainer-view.spec` 5 and `student-sync.spec` 7 pass on their own |
| Way back               | `reverts/20261228090000_trainer_view_access.sql` run on `ssrs_test` through db-guard, then the migration applied again       |
| Not verified           | the pages with real data or Khmer names                                                                                      |
| Known, minor           | on a phone, the last columns of three tables need a sideways scroll                                                          |

## Follow-up boards and cards, Phase 2 (2026-12-26, built, not deployed)

Plan: `plan-student-followup.md`; decisions FC1–FC10. Branch `feature/followup-phase1`. Migration
`20261225090000_followup` applied to `ssrs_test` and, with the owner's approval after a tested
backup, to the local `ssrs` (2026-12-28); `krosa_beta` untouched. Team mode: security-reviewer BLOCK (reads without audit, slow Markdown), fixed, second verdict PASS;
task-reviewer findings fixed; QA found no Follow-up defect. After QA two small review findings were
fixed (a change to the same value is audited as a view; no reload of comments and history on
reconnect) and the affected tests ran again.

| Check                  | Result                                                                                                                                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lint, typecheck, build | pass                                                                                                                                                                                                      |
| unit                   | 726 pass (before the last fixes)                                                                                                                                                                          |
| integration            | 1083 pass, 5 skipped (before the last fixes); the 5 follow-up files again after them, 75 pass                                                                                                             |
| e2e                    | 90 pass after the last fixes; session-rules (skipped there) 11 and the Trainer sync 2 pass on their own, before them                                                                                      |
| Service worker         | `src/lib/pwa.ts` no longer messages the old build's worker: that left the new one waiting in about 1 of 7 runs, and the next page load hung. Now 0 of 60. In 2 of those 60 the old cache stayed (backlog) |
| Not verified           | the way back's table lock line; the new wording of the delete and replacement dialogs in a browser                                                                                                        |

## Roles and permissions, Follow-up Phase 1 (2026-12-24, built, not deployed)

Plan: `plan-student-followup.md` §3 and §5; decisions RO1–RO11. Branch `feature/followup-phase1`.
Migrations `20261224090000_staff_role` and `20261224090100_roles_permissions` applied to `ssrs_test`
only; `ssrs` and `krosa_beta` untouched. Team mode: security-reviewer PASS, task-reviewer findings
fixed, QA PASS. Deploy with the runbook's "Deploy the roles release", not before 2027-01-01.

| Check                  | Result                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| lint, typecheck, build | pass                                                                                                                     |
| unit                   | 682 pass                                                                                                                 |
| integration            | 1037 pass, 5 skipped; one test timed out when the laptop slept, and passed alone                                         |
| e2e                    | 83 passed in one run; session-rules (skipped there) 11 pass on their own with short limits                               |
| Rollback rehearsal     | old API on the migrated `ssrs_test`: former admins work; `STAFF` sign-in and audit pages with `STAFF` entries answer 500 |
| Not verified           | the server-only runbook commands; the old web app and worker on the migrated database                                    |

## Audit log retention (2026-12-02, built, not deployed)

Decisions AR1–AR9. Branch `feature/audit-retention`, uncommitted. Owner-run CLI
`packages/database/src/cli/audit-retention.ts`, run only through `scripts/db-guard.sh krosa_beta …`
with `SSRS_AUDIT_RETENTION_DB` (runbook "Audit log retention"): archives audit
entries older than one month (JSONL → gzip → age, one file per batch), then deletes them; removes
archives older than one year; one `audit.retention.purged` summary row per run (also for a run that failed after some batches committed, marked `failed`). After review: the CLI loads no `.env` and checks the expected database; stricter recipients file and archive directory checks; age, statement and idle-transaction timeouts; age runs with PATH only; the unit is hardened. systemd service
and timer in `deploy/systemd/`, **not installed or enabled** on beta (waits for nightly backups
and a restore test). No migration; grants unchanged; no api, worker or web change. Unit and
integration tests (fake age) against `ssrs_test`; the real age round trip is skipped on machines
without `age`.

## Transcript export (2026-12-02, built, not deployed)

Plan: `plan-transcript-export.md`; decisions TR1–TR14. Commit 58736ec on
`feature/export-trandscript` (pull request into `development`). Migration
`20261201120000_transcripts` applied to `ssrs_test` and, with the owner's approval after a backup,
to the local `ssrs` (2026-12-02); `krosa_beta` untouched. Team mode with task-reviewer and
security-reviewer (BLOCK on the grant function, fixed; re-check PASS), then QA PASS.

| Check                      | Result                                                                                                                                                    |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lint, typecheck, build     | pass (Next.js build prints the known 16.4.3 advisory, see backlog)                                                                                        |
| unit (`pnpm test`)         | 584 pass                                                                                                                                                  |
| integration                | api 606 pass plus the 2 QA route-catalogue tests updated for the new routes; database, sync and worker 183 pass                                           |
| e2e (`E2E_CHANNEL=msedge`) | 74 pass                                                                                                                                                   |
| Layout                     | Word and LibreOffice renders compared with the sample's measured positions (tables, title, grade scale); 21 subject rows fit before the Term 4 page break |
| Not verified               | The app's `SofficeConverter` against an installed LibreOffice (renders used a local Docker image); PDF export on Windows (no LibreOffice installed)       |

## Telegram group notices (2026-11-24, merged into `development` 2026-11-30, not deployed)

Plan: `plan-group-chat-notifications.md`; decisions TG1–TG6. Committed ca6940a with the hide-notice
follow-up (TG3, migration `20261130090000_notice_kind_hidden`), merged into `development` through
pull request #6 (f46ec8e) together with 19bb411 (5xx errors logged through the request logger with
the request id). Migrations applied to `ssrs_test` and the local `ssrs`; `krosa_beta` untouched,
and the beta server does not run it yet. Team mode with task-reviewer and security-reviewer (PASS
WITH FIXES, all fixed).

| Check                      | Result                                                                                                                  |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| lint, typecheck, build     | pass                                                                                                                    |
| unit (`pnpm test`)         | 523 pass                                                                                                                |
| integration                | database 62, sync 63, worker 56 (+2 skipped), api 587: pass                                                             |
| e2e (`E2E_CHANNEL=msedge`) | 71 pass, 11 skipped (session-rules specs, skipped before too); new `group-chat.spec.ts` 8/8 with a fake Telegram server |
| Not covered by e2e         | Sync Center tick box (API integration only); "Send release notice" after release-after-sync; the notice preview dialog  |

## Phases

| Phase                         | Status     | Notes                                                                                                                                                                                                      |
| ----------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 Requirements & architecture | ✅         | Docs; decisions A1 (hybrid) and A7 (no `EX`) adopted as defaults                                                                                                                                           |
| 1 Repository & infrastructure | ✅         | Monorepo, api/worker/web skeletons, compose, health                                                                                                                                                        |
| 2 Database & authentication   | ✅         | Full schema + constraints, auth, guards, audit, admin bootstrap CLI                                                                                                                                        |
| 3 Academic management         | unverified | Scope partly removed by D15. Grading engine and generations verified. Originally: grading engine; generations/terms, courses/offerings, criteria, versioned schemes, student accounts, audit API           |
| 4 Google Sheets integration   | unverified | Template parser removed by D14; URL and reader verified. Originally: `@ssrs/sheets` (URL, Google reader with retries, template parser, fakes); source registration + preview API                           |
| 5 Synchronization engine      | ✅         | `@ssrs/sync` engine, BullMQ worker + orphan recovery, sync API, bulk credential CSV                                                                                                                        |
| 6 Student results API         | ✅         | Results assembler + version-keyed cache; `/student/me*`; admin student results; `EXPLAIN` checked                                                                                                          |
| 7 Admin frontend              | unverified | Offering and scheme pages removed by D15; the others verified. Originally: all admin pages incl. scheme editor with live 100% total, credential issuance, sync center with polling; `GET /admin/dashboard` |
| 8 Student frontend            | ✅         | Overview with term chart, results by term (tables → cards on mobile), course detail, profile, forced password change                                                                                       |
| 9 Security & performance      | ✅         | Nonce CSP, throttling, CORS/CSRF tests, route-policy test, log/Sentry scrubbing, sync run lease, orphan sweep, load test                                                                                   |
| 10 Testing & deployment       | 🟡         | Beta runs natively since 2026-11-19. The Docker/CI/CD setup was never used and was removed 2026-12-02; no backups or restore drill yet                                                                     |
| S1 Term workbooks (plan v2)   | ✅         | Sprint 1 of `delivery-plan-2027.md`: migration, term-workbook parser, connect + detect API                                                                                                                 |
| S2 Confirm and sync           | ✅         | Tab mapping API and UI, engine, `NEEDS_REMAP`, `UNMAPPED_TAB`, integration tests. `content_hash` skip not built                                                                                            |
| Sync center targets, issues   | ✅         | D19–D22: Generation + Term target, term number with all generations, issues roll up on the job page                                                                                                        |
| Sheet change                  | ✅         | D23–D29: replace, review, preview, promote; Discard; Remove; sheet controls in Edit term. Not tried on a real second Google Sheet                                                                          |

## Requirement groups (see `requirements.md`)

| Group       | Status     | Notes                                                                                                                      |
| ----------- | ---------- | -------------------------------------------------------------------------------------------------------------------------- |
| AUTH-01…12  | ✅         | AUTH-11 admin reset (temporary password, shown once, expiring, forced change) done in Phase 3                              |
| ACAD-01…06  | unverified | ACAD-03 removed by D15. Enrollments are written by sync (ACAD-05)                                                          |
| CRIT-01…05  | unverified | CRIT-04 and 05 UI and API removed by D15                                                                                   |
| GRADE-01…10 | ✅         | Engine applied on read to raw marks + the PUBLISHED scheme (GRADE-08)                                                      |
| GS-01…07    | unverified | GS-01, 03, 05 superseded by term workbooks. Live connect not yet run: needs the sheet URL                                  |
| SYNC-01…12  | ✅         | All twelve covered by engine, worker and API integration tests                                                             |
| PROV-01…04  | ✅         | PENDING accounts with a locked hash; single and bulk (CSV) issuance; 14-day expiry                                         |
| STU-01…05   | ✅         | API + UI. STU-05: responsive (checked at 390 px and 1280 px, no page overflow), labelled controls, status never color-only |
| ADM pages   | unverified | Offering, criteria and scheme pages removed by D15                                                                         |
| OBS-01…04   | ✅         | OBS-04: Sentry in API and worker, off without `SENTRY_DSN`, all data collection disabled                                   |

## Restricted application role (2026-11-18, actually executed)

Migration `20261118120000_app_role`, on `ssrs_test` only (not on `ssrs`). Every suite ran with
the code under test connected as `ssrs_test_app`; resets and fixtures that need it use the owner.

| Check                                                                                                                                                                                                                                                                                                                                                                                                                                     | Result                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Database suite, incl. new role checks: no superuser/BYPASSRLS/CREATEDB/CREATEROLE/INHERIT, owns nothing; cannot DROP, ALTER, DISABLE or DROP TRIGGER, TRUNCATE, CREATE TABLE/TEMP TABLE/FUNCTION (also `pg_temp`), replace a trigger function, set `session_replication_role`, create a role, run `ssrs_grant_app_role()`, read `_prisma_migrations`; cannot UPDATE/DELETE audit rows, even with the purge flag; only the owner can purge | 62/62 ✅ (after review fixes; incl. a test pinning RESTRICT on score history, so no cascade can bypass the owner-only purge) |
| Sync suite (replacement bypass, roster lock, enrollments)                                                                                                                                                                                                                                                                                                                                                                                 | 63/63 ✅                                                                                                                     |
| Worker suite                                                                                                                                                                                                                                                                                                                                                                                                                              | 15 passed, 2 skipped (need `QA_*` containers) ✅                                                                             |
| API suite (auth, session rules, replacement, audit, isolation)                                                                                                                                                                                                                                                                                                                                                                            | 563/563 ✅                                                                                                                   |
| e2e (Edge)                                                                                                                                                                                                                                                                                                                                                                                                                                | 59 passed, 11 skipped (short-limit session specs) ✅                                                                         |
| Stand-in server: first deploy and redeploy run the app-role step after migrations; the api connects as `<db>_app`; admin sign-in over HTTPS                                                                                                                                                                                                                                                                                               | ✅                                                                                                                           |
| `restore.sh --replace-live`: typed confirmation, old database kept, grants re-applied (`users` DML yes, `audit_logs` DELETE no), app healthy and sign-in works                                                                                                                                                                                                                                                                            | ✅                                                                                                                           |
| api image: app-role command in `/app/migrate`, no picomatch, no TypeScript; 1.54 GB (the Prisma client of `@ssrs/database`)                                                                                                                                                                                                                                                                                                               | ✅                                                                                                                           |

Review fixes (task-reviewer, security-reviewer: PASS WITH FIXES): `TEST_APP_DATABASE_URL` passed
through turbo (CI); role steps skipped in `prisma migrate dev` shadow databases (checked with a real
`migrate dev` on `ssrs_test`: no drift, no leftover role); connection limit 20; the grant function
re-revokes its own EXECUTE (lost on restore otherwise); `ALTER ROLE ... RESET ALL` on every run; the CLI
accepts only `DATABASE_MIGRATION_URL`; `restore.sh --replace-live` refuses a backup from before the role
and closes the kept old database to the role. Limits recorded in database-design.md "Roles" and
security.md §13; follow-ups in backlog.md.

Two existing database tests changed on purpose: audit-log updates and deletes by the app role now
fail with "permission denied" (no privilege) instead of reaching the trigger, and the purge flag
only works for the owner; `ssrs_backfill_student_terms()` (a maintenance function that uses a
temporary table) is called as the owner.

## Dependency audit fix (2026-11-18, actually executed)

- multer GHSA-q7qp-rjg7-q26m: pnpm override to 2.5.0 (`@nestjs/platform-express` 12.2.0 pins 2.4.0).
  The app has no upload route; `robustness.integration-spec.ts` (multipart bodies) passes 29/29.
- picomatch GHSA-fc5q-39xc-vjpf: no fixed release exists; ignored in `pnpm-workspace.yaml` with
  the reasons and a review date (2026-12-31).
- Images searched for picomatch after the change: api none, worker none, web only Next.js's own
  bundled copy (`next/dist/compiled/picomatch`). Next compiles patterns only from
  `images.localPatterns`/`remotePatterns`, which are not set; `headers()` (`/:path*`) and the
  proxy matcher are path patterns, not globs; no extglob anywhere.
- `/app/migrate` is now `@ssrs/migrate` (Prisma CLI only): 401 → 280 MB, api image 1.63 → 1.46 GB.
  `prisma migrate deploy` from the image applied every migration to an emptied `ssrs_test`
  (read-only root file system).
- `pnpm audit --audit-level high` passes ("1 high (1 ignored)"); lint, typecheck, build pass.

## Beta deployment setup verification (2026-11-18, actually executed)

Branch `feature/beta-deploy`, on a laptop (Docker Desktop), not on AWS. The server scripts ran in a
stand-in host container against a local registry, with `systemctl` and the S3 calls stubbed and
Caddy on port 8443 (80/443 were taken locally). Test values and a throwaway `ssrs_test` database.

| Check                                                                                                                                                                                                                                                                                                          | Result                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `docker compose config`: only caddy publishes ports (80, 443/tcp+udp); every service has a memory limit, a health check and `unless-stopped`; a missing `IMAGE_TAG` is refused                                                                                                                                 | ✅                                           |
| Three images build; no env, key, dump or credential files and no Sheets test fakes inside; uid 1000; `/app` not writable; no secret in the build history                                                                                                                                                       | ✅                                           |
| First deploy: migrations from the api image (19 applied), every health check healthy, release recorded                                                                                                                                                                                                         | ✅                                           |
| Redeploy over a running database: pre-deploy backup encrypted and confirmed, then `OK`                                                                                                                                                                                                                         | ✅                                           |
| Release with an unhealthy web: health checks fail, previous release started again (`ROLLED_BACK`), `/health` OK                                                                                                                                                                                                | ✅                                           |
| Release with a failing migration: `FAILED_MIGRATION`, the running containers untouched; `migrate resolve --rolled-back` then a normal deploy                                                                                                                                                                   | ✅                                           |
| Google key at root:2000 0440 readable by api and worker through `group_add`                                                                                                                                                                                                                                    | ✅                                           |
| Admin sign-in over HTTPS through Caddy: Secure cookies (tokens HttpOnly), HSTS, CSP, `X-Frame-Options`; `/health` → `OK`                                                                                                                                                                                       | ✅                                           |
| `backup.sh`: age-encrypted custom dump, upload confirmed by size; `--local-dir`                                                                                                                                                                                                                                | ✅                                           |
| `restore.sh`: from S3 key and from a file into a new database, row counts match; refuses the live name, an existing database, `--replace-live` without a terminal; a wrong key drops the partial copy                                                                                                          | ✅                                           |
| Memory after 180 requests: api 222, worker 156, web 74, postgres 47, caddy 31, redis 10 MiB                                                                                                                                                                                                                    | ✅                                           |
| shellcheck 0.10.0 (all server scripts, including the two inside `bootstrap.sh`), actionlint 1.7.7, Prettier                                                                                                                                                                                                    | ✅                                           |
| After the review fixes, the whole sequence again through the real `ssrs-deploy` (registry check pointed at the local registry): images pulled and run by digest, digests recorded per release; first deploy, redeploy, rollback, failed migration then `migrate resolve`, and a rollback with `stored` digests | ✅                                           |
| `ssrs-deploy` refuses a sha whose api image carries another revision label, malformed digests, and `stored` for a release the server never deployed                                                                                                                                                            | ✅                                           |
| Failed release: container logs only in `/opt/ssrs/state/last-failure.log` (none in the job output)                                                                                                                                                                                                             | ✅                                           |
| Public `/api/v1/health*` → 404, `/health` → `OK`; web has no route out; Redis password not on its command line; postgres and redis healthy with capability allowlists                                                                                                                                          | ✅                                           |
| `restore.sh` refuses an identity outside `/dev/shm`; the key in `/dev/shm` is shredded after use                                                                                                                                                                                                               | ✅                                           |
| `bootstrap.sh` on Ubuntu 24.04, systemd timers, SSM, S3, IAM, OIDC, GHCR, `--replace-live`                                                                                                                                                                                                                     | not run (needs the real server and accounts) |

Found and fixed during the run: the Prisma engine was built for OpenSSL 1.1, so `migrate deploy`
tried to download another engine at run time (the old `migrate` image had the same latent bug);
a failed timer install after a successful start would have failed the job for a live release.

## Term workbook flow verification (2026-10-30, actually executed)

| Check                                                                                                                                                                                                                      | Result                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Migrations `20261030090000_term_workbooks`, `20261030130000_term_workbooks_only`, `20261030150000_sync_job_term_number`, `20261031090000_source_status_pending`, `20261031090100_sheet_change` applied to the dev database | ✅                                                                                                                                                          |
| `pnpm typecheck` (13/13), `pnpm lint` (zero warnings)                                                                                                                                                                      | ✅                                                                                                                                                          |
| `pnpm test` (unit)                                                                                                                                                                                                         | ✅ see `verifying-term-workbooks.md`                                                                                                                        |
| `pnpm test:integration`                                                                                                                                                                                                    | ✅ see `verifying-term-workbooks.md`; API suite covers connect → confirm → sync → release → student sees the score                                          |
| Live connect with a real Google Sheet                                                                                                                                                                                      | ⬜ Not run: needs the sheet URL. Google accepts the key (a made-up ID returned `SHEET_NOT_FOUND`)                                                           |
| Browser scenario (`e2e/tests/scenario.spec.ts`) with installed Edge, production build                                                                                                                                      | ✅ 12 of 12 steps (2026-10-31), including changing a term's sheet: student score unchanged until the new sheet's sync completes                             |
| `pnpm build`                                                                                                                                                                                                               | ✅ 8 of 8 (2026-10-31). An earlier failure was a corrupted build cache: delete `apps/web/.next`. `next build --webpack` compiles but has no Tailwind styles |

## Phase 9 verification (2026-10-26, actually executed)

| Check                                                                                                                                                                                                                                                                                               | Result                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm build` / `pnpm typecheck` / `pnpm lint` (zero warnings) / `pnpm format:check`                                                                                                                                                                                                                 | ✅                                                                                                                                   |
| `pnpm test` (unit)                                                                                                                                                                                                                                                                                  | ✅ 181: shared 51 (incl. Sentry scrubbing 3), sheets 80, sync 3, api 45 (incl. route policy 4, log redaction 2), worker 2            |
| `pnpm test:integration`                                                                                                                                                                                                                                                                             | ✅ 143: database 20, sync engine 26 (incl. run lease 4), worker 3 (incl. periodic sweep 1), API 94 (incl. security 7, concurrency 2) |
| Throttling: global per-IP limit with `Retry-After`, health exempt; refresh 30/min per IP; credentials 20/min per admin shared by bulk and single                                                                                                                                                    | ✅                                                                                                                                   |
| CSRF: missing / foreign Origin rejected, Referer fallback, other session's token rejected; CORS only for `CORS_ORIGINS`                                                                                                                                                                             | ✅                                                                                                                                   |
| Route policy: every route has exactly one policy; `/admin` → ADMIN, `/student` → STUDENT; public surface fixed. Mutation check: removing `@Public()` from health fails the test                                                                                                                     | ✅                                                                                                                                   |
| Concurrency: 6 simultaneous sync requests → one 202, five 409, one job row. Same job delivered twice at once → **found a bug** (ran twice); fixed with a run lease, now one run + one `busy`                                                                                                        | ✅                                                                                                                                   |
| CSP in the browser (production build): nonce differs per request, full admin + student flow with zero CSP violations; dev server (port 3000) also violation-free. SRI-only policy tried first: blocked Next's inline scripts, page dead                                                             | ✅                                                                                                                                   |
| Migration `20261026150000_sync_job_lease` applied; `prisma migrate diff` database → schema empty                                                                                                                                                                                                    | ✅                                                                                                                                   |
| Load test (`scripts/load-test.mjs`, autocannon, 50 connections × 20 s, 4,000 students × 40 offerings, one API process on the dev machine): A cached `/student/me/results` 471 req/s, p50 97 ms, p99 254 ms; B uncached admin results over 1,000 students 78 req/s, p50 622 ms, p99 899 ms; 0 errors | ✅                                                                                                                                   |

## Phases 7–8 verification (2026-10-26, actually executed)

| Check                                                                                                                                                                                                                                   | Result                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `pnpm build` (8/8, web: 21 routes) / `pnpm typecheck` / `pnpm lint` (zero warnings) / `pnpm format:check`                                                                                                                               | ✅                                                                        |
| `pnpm test` (unit)                                                                                                                                                                                                                      | ✅ 172 (unchanged)                                                        |
| `pnpm test:integration`                                                                                                                                                                                                                 | ✅ 129: database 20, sync engine 22, worker 2, API 85 (incl. dashboard 1) |
| Browser run (Playwright driving installed Edge, production build, separate API on the test database, seeded demo data)                                                                                                                  | ✅ see below                                                              |
| Admin: wrong password message; dashboard counts; generation detail; offerings; scheme editor shows 95% → publish disabled, 100% → published v1; criteria reorder; issue password (shown once); sync center, audit log, catalog, account | ✅                                                                        |
| Student: temporary password → forced change; weak password rejected by the API policy; overview with chart and table view; results by term; hidden course absent; course detail                                                         | ✅                                                                        |
| Access: student opening `/admin/*` is sent to `/student`; student calling an admin API → 403; after sign-out the API returns 401                                                                                                        | ✅                                                                        |
| Mobile 390 px: navigation menu, results as cards, admin lists; horizontal page overflow 0 px                                                                                                                                            | ✅                                                                        |
| No password text left in kept-alive pages after sign-in or sign-out; no 5xx and no unexpected 4xx during the run                                                                                                                        | ✅                                                                        |
| Chart color validated with the dataviz palette checker against both surfaces                                                                                                                                                            | ✅                                                                        |

## Phase 6 verification (2026-10-26, actually executed)

| Check                                                                                                                                                                                               | Result                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `pnpm typecheck` / `pnpm lint` (zero warnings) / `pnpm format:check`                                                                                                                                | ✅                                                                                         |
| `pnpm test` (unit)                                                                                                                                                                                  | ✅ 172 (unchanged)                                                                         |
| `pnpm test:integration`                                                                                                                                                                             | ✅ 128: database 20, sync engine 22, worker 2, API 84 (incl. results 11)                   |
| Results: five terms; contributions, final, ABSENT, INCOMPLETE progress, NOT_CONFIGURED; term filter; profile, course list, course detail, summary                                                   | ✅                                                                                         |
| Access: hidden / withdrawn / not-enrolled / unknown → 404; `?studentId`/`?studentCode` → 400; spoofed header ignored; admin route → 403; unauthenticated 401; admin 403; forced password change 403 | ✅                                                                                         |
| Cache: per-student keys under the generation version; served from cache; isolation between students; invalidated by visibility, term and generation edits; corrupt entry falls back to PostgreSQL   | ✅                                                                                         |
| Admin view: hidden + withdrawn with `admin` metadata, withdrawn not counted, not cached                                                                                                             | ✅                                                                                         |
| `EXPLAIN ANALYZE` on 4,000 students (2 generations × 2,000) × 40 offerings, 160k enrollments, 800k scores                                                                                           | ✅ Large tables use indexes (≤ 0.9 ms each); small tables seq-scan but have usable indexes |

## Phase 5 verification (2026-10-26, actually executed)

| Check                                                                                                                                                                                                                                                                                                                                    | Result                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `pnpm build` / `pnpm typecheck`                                                                                                                                                                                                                                                                                                          | ✅ 8/8, 12/12                                                                      |
| `pnpm lint` (zero warnings) / `pnpm format:check`                                                                                                                                                                                                                                                                                        | ✅                                                                                 |
| `pnpm test` (unit)                                                                                                                                                                                                                                                                                                                       | ✅ 172 (shared 48, sheets 80, sync 3, api 39, worker 2)                            |
| `pnpm test:integration`                                                                                                                                                                                                                                                                                                                  | ✅ 117: database 20, sync engine 22, worker 2 (real BullMQ), API 73 (incl. sync 8) |
| Engine: first import; idempotent re-run (no writes); mark revisions; cleared cell kept; existing account untouched; missing enrollment flagged; hybrid scheme drafts; admin draft respected; max-mark guard; cross-generation refusal; ownership conflict; per-course rollback; fatal, access and transient failures; parent aggregation | ✅                                                                                 |
| Live: real API + worker processes; HTTP login (Secure cookies); sync request → queue → worker → FAILED `GOOGLE_NOT_CONFIGURED` (no credentials configured); structured logs with `syncJobId`; no secrets in logs                                                                                                                         | ✅                                                                                 |

## Phase 4 verification (2026-10-26, actually executed)

| Check                                             | Result                                                                                     |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `pnpm build` / `pnpm typecheck`                   | ✅                                                                                         |
| `pnpm lint` (zero warnings) / `pnpm format:check` | ✅                                                                                         |
| `@ssrs/sheets` unit tests                         | ✅ 77 (URL 16, retry 4, Google error mapping 4, cells 30, workbook parser 23)              |
| API integration: sources                          | ✅ 15 (registration rules, sharing errors, generation guard, preview, no-credentials mode) |
| Example CSVs generated from the test fixture      | ✅ `docs/templates/`                                                                       |

## Phase 3 verification (2026-10-26, actually executed)

| Check                                                                | Result                                                                  |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `pnpm build` / `pnpm typecheck`                                      | ✅ 6/6, 8/8                                                             |
| `pnpm lint` (zero warnings) / `pnpm format:check`                    | ✅                                                                      |
| `pnpm test` (unit)                                                   | ✅ 85 tests (shared 48 incl. 27 grading-engine cases, api 35, worker 2) |
| `pnpm test:integration`                                              | ✅ 70 tests: database 20, API 50 (health 4, auth 23, academic 23)       |
| Live: Swagger lists all 29 routes; unauthenticated admin route → 401 | ✅                                                                      |

## Phase 2 verification (2026-10-26, actually executed)

| Check                                                      | Result                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------- |
| `prisma validate`                                          | ✅                                                            |
| `prisma migrate deploy` (dev DB)                           | ✅ 1 migration                                                |
| `prisma migrate diff` live DB → schema                     | ✅ empty (no drift)                                           |
| `pnpm build` / `pnpm typecheck`                            | ✅ 6/6, 8/8                                                   |
| `pnpm lint` (zero warnings) / `pnpm format:check`          | ✅                                                            |
| `pnpm test` (unit)                                         | ✅ 52 tests (shared 23, api 27, worker 2)                     |
| `pnpm test:integration`                                    | ✅ 47 tests: database constraints 20, API health 4 + auth 23  |
| Admin CLI: weak password / bad username / duplicate        | ✅ rejected with exit 1                                       |
| Admin CLI: create (test DB)                                | ✅ Argon2id hash, `admin.created` audit row without secrets   |
| Live: login via Next proxy (unknown user / no Origin / me) | ✅ 401 `INVALID_CREDENTIALS` / 403 `ORIGIN_NOT_ALLOWED` / 401 |
| Live: Swagger lists auth routes                            | ✅                                                            |

## Known issues / deferred

- Graceful SIGTERM shutdown of api/worker is wired but cannot be exercised on Windows. Not yet run in
  Linux containers.
- `pnpm format:check` fails on a Windows checkout with `core.autocrlf=true` (241 files on 2026-10-31).
  Expected cause is line endings; not confirmed file by file.
- Deviations from written rules are listed in `delivery-plan-2027.md` and `security.md`.
- Results summaries count only ENROLLED courses; withdrawn ones appear in the admin view only.
- If Redis is down when a session is revoked, its access token stays valid until expiry
  (≤ 15 min); the error is logged. Revocation checks themselves fall back to PostgreSQL.
- A duplicate delivery that arrives while a crashed worker's lease (≤ 2 min) has not expired yet is
  completed as `BUSY`; the job then stays RUNNING until the orphan sweep (≤ 5 min) marks it
  `WORKER_LOST`, and an admin retries it. Rare: it needs a crash and a fast redelivery together.
- Per-request rendering (for the CSP nonce) costs a server render per page view. Fine for this
  traffic; revisit if pages ever move behind a CDN.
- Local machine: `POSTGRES_PORT=5433` (5432 is taken by another project); compose project name
  `student-score-system`.

## Environment (inspected 2026-10-26)

- Windows 11, Node 22.17.0, npm 11.7.0, pnpm 11.20.0, Docker 29.9.2, Compose v5.6.1, Git 2.42.
- PostgreSQL 17 and Redis 7.4 run in Docker.
- Git repository on `main`; Phases 0–6 committed by the user (`initial krosa`, `api`).

## Open questions

See the open items in `delivery-plan-2027.md`. A7 (no `EX` marks) is implemented as a default. A1 was superseded by D17.

## Blocked

Nothing blocks development. **A live connect through the app needs a real sheet URL.** Automated tests use the in-memory reader, which follows the same contract. Error mapping and retries are unit-tested. Google accepted the key on 2026-10-30, with a made-up ID returning `SHEET_NOT_FOUND`.

## Incident: a migration applied to the dev database without approval (2026-11-12)

- **What happened:** while testing migration `20261113090000_grade_scale_2026_11` on a copy of the
  dev database, creating the copy failed (`ssrs` had open sessions). The command chain went on: the
  copy's name variable was empty, so the URL ended in `/` with no database name, and PostgreSQL
  defaulted to the user's own database, `ssrs`. `prisma migrate deploy` applied the migration to
  `ssrs` at 14:01 (Asia/Phnom_Penh) without the approval it needed.
- **Effect:** only what the migration writes: the grade bands of the one generation were replaced
  by the new scale, its scale marked confirmed, its cache version bumped, and two database functions
  added or replaced. No marks, scores, offerings or visibility changed. Kept by decision (B); not
  reverted.
- **Cause:** an empty database name defaulted to `ssrs`; the guard that checked the target name was
  left out of that command; the chain did not stop on the first error.
- **Guardrails added:** `scripts/db-guard.sh` runs every database write: it stops on the first
  error, refuses an empty name or URL, refuses unless the URL names exactly the intended database,
  refuses `ssrs` without explicit approval, and prints the target first. CLAUDE.md has a hard rule
  against writing to `ssrs` without approval. Copies for testing are built from a dump, so nobody
  has to stop using `ssrs`.

## Term enrollments, part 3c: admin screens and history (2026-11-04)

API (`apps/api/src/programs`): programs, a term's class lists (edit; a class in two programs or a
class with students is refused), student issues per term, approve and reverse a program switch
(withdrawn subjects keep their marks, flagged for admins, restored on reverse), and an admin's
program/class per term. Tab confirm takes `audience`; detection proposes it. Students list filters
by term, program and class; admin student page and the student profile show program and class per
term. `termNumber` in a sync request is 1–5 (`TERMS_PER_GENERATION` in `@ssrs/shared`, checked
against the database's CHECK). Web: **Generations → term → Classes and students**, audience on the
tab review, term/program filters, history sections.

## Term enrollments, part 3b: sync and preview (2026-11-04)

`ALL` decides each student's class and program per term (`packages/sync/src/student-terms.ts`);
`CLASS 2` cross-checks; subject-tab CLASS/MAJOR only warn; swapped names are silent; a name of
another student rejects the row and over 20% blocks the tab; row-number columns are recognised.
Tab audience: confirmed, or guessed once by the sync from who the tab lists and saved
(`AUDIENCE_GUESSED`). Student issues (unknown class, conflict, duplicate, program switch) block
only that student. The preview counts new enrollments, class changes and program changes. Fixtures
shaped like the real files: `program-workbooks-fixture.ts` (made-up people). Rehearsed on a copy
of the dev database with the real workbooks: Term 1 101 General (A 26, B 24, C 25, D 26); Term 2
75 WEP + 25 SNAC with Term 1 unchanged; audiences guessed right; Web Design and UXUI blocked
(74 of 75 rows carry another student's name); re-sync changes nothing. Admin screens (class lists,
issue list, audience on confirm, program-switch approval) are part 3c.

## Term enrollments, part 3a: data model (2026-11-03)

Migration `20261103090000_term_enrollments`: `program_aliases`, `term_programs`, `term_classes`,
`student_terms`, `student_term_issues`, tab audience on `sheet_tab_mappings`,
`enrollments.ended_reason`, column roles PROGRAM and ROW_NUMBER. Defaults and the backfill are SQL
functions (`ssrs_apply_term_defaults`, `ssrs_backfill_student_terms`); new generations get the
defaults. Rehearsed on a copy of the dev database: 101 Term 1 General rows (A 26, B 24, C 25, D 26),
none from another term, re-run creates 0, no schema drift. **Not applied to the dev database yet.**
Sync does not use the new tables until part 3b. Check report: `qa/step3-check.md`.

## Issue lists, 5 per page (2026-11-03)

Retest issue 2. Job, preview and tab-detection issues share one component (`paged-issues.tsx`):
5 per page, "1–5 of 23", no page controls at 5 or fewer, back to page 1 on any filter change, tab
and severity filters everywhere (plus workbook on multi-source jobs). Jobs and previews are paged
on the server; a preview now keeps up to 20,000 issues and its summary carries only counts
(`GET /admin/sources/:id/preview/:previewId/issues`). Detection issues are not stored, so they are
paged in the browser. What is reported did not change. The dev database held 5 stored warnings,
none repeated per row; detection warnings are not stored, so a flood there is not yet explained.

## Teacher comments (2026-11-03)

Retest issue 1. The comment was stored but never returned by the results API or shown on the student
screen, and the preview ignored it (D6 was "stored only"). Now: shown to the student per released
subject, also when Incomplete, as plain text; counted in the preview (`comments`) and the job
(`enrollments.commentsUpdated`); blank or whitespace-only cells clear it; over 4000 characters
(code points) it is not imported and `COMMENT_TOO_LONG` is reported. Results cache key is now
`ssrs:v2:results:`. Results: 343 unit, all integration packages green (worker: 2 skipped without
QA containers), 12 of 12 e2e with `E2E_CHANNEL=msedge`. Next: warnings pagination, then term
enrollments (classes and programs).

## QA fixes (2026-11-01)

All 17 defects in `qa/qa-report.md` fixed and re-tested, on top of commit `66888b7`. Decisions D32-D37
are in `delivery-plan-2027.md`. Results: 338 unit, 349 integration (2 skipped without QA containers),
12 of 12 e2e, 22 of 22 QA UI, 3 of 3 QA session in 10 runs, 14 of 14 QA worker on the `ssrs-qa`
containers. Migrations `20261101090000_score_cleared` and `20261101090100_pending_sheet_review` are
applied to the dev database. Not yet tried on a real Google Sheet.

## Re-review (2026-10-31)

Full review of the docs against the code at commit `b222954` plus the uncommitted working tree. All
findings: [doc-review.md](archive/doc-review.md). `docs/existing-code-audit.md` does not exist, so the
section is here.

| Check                                       | Result                                                  |
| ------------------------------------------- | ------------------------------------------------------- |
| `pnpm lint`, `pnpm typecheck`               | ✅                                                      |
| `pnpm test`                                 | ✅ 217: shared 51, sheets 114, sync 3, worker 3, api 46 |
| `pnpm build`                                | ✅ 8 of 8                                               |
| `pnpm test:integration`                     | ✅ 178: database 25, sync 31, api 119, worker 3         |
| `pnpm test:e2e` with `E2E_CHANNEL=msedge`   | ✅ 12 of 12                                             |
| `pnpm format:check`                         | ❌ 241 files, expected cause is line endings on Windows |
| Routes compared with `api-specification.md` | ✅ 53 of 53                                             |

Docs corrected: `README.md`, `api-specification.md`, `architecture.md`, `database-design.md`,
`delivery-plan-2027.md`, `deployment.md`, `google-sheets-template.md`, `implementation-plan.md`,
`operations.md`, `progress.md`, `requirements.md`, `security.md`, `verifying-term-workbooks.md`.

Historical run logs above are kept as written. Rows naming removed pages, specs or `docs/templates/`
record what passed on that date and are unverified now.

Tests lost when `apps/api/test/academic.integration-spec.ts` was deleted are listed as a task in
`delivery-plan-2027.md`.
