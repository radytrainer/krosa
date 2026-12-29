# Plan: Student Follow-up inside SSRS

Written 2026-12-23. The design is approved in principle. Phase 0 is built. Phase 1 is built and on GitHub
(`feature/followup-phase1`), not merged or deployed before 1 January 2027. Phase 2 starts on the same
branch by the owner's decision of 2026-12-25; its deployment still waits for the beta backups and a
tested restore. Phases 3 and 4 are built (2026-12-28 and 2026-12-29), not merged or deployed.

Follow-up replaces the Trello board trainers use today: one board per generation, one card per
student, notes as comments. The same work replaces the single `ADMIN` role with five roles.

Priorities, in order: security, performance, readable code, scalability, maintainability for 10 to
20 years.

## 1. Timing

| Phase | What                                                              | When                                                        |
| ----- | ----------------------------------------------------------------- | ----------------------------------------------------------- |
| 0     | Settle the integration; switch off what an outside system needed  | Built 2026-12-23 on `feature/followup-phase0`, not merged   |
| 1     | Permissions, roles, user management, account move, clear-data fix | Built from 2026-12-23; deployed after 1 January 2027        |
| 2     | Board, cards, search, comments, tutor, history, trainer sync      | Built from 2026-12-25; deployed after backups and a restore |
| 3     | Photo and attachments                                             | Built 2026-12-28                                            |
| 4     | Automatic add when a term is released                             | Built 2026-12-29 on `feature/followup-phase4`               |

Nothing here ships before go-live. Each phase has its own branch, reviews (`task-reviewer` and
`security-reviewer` side by side) and approval.

## 2. Decisions

| #    | Decision                                                                                                                                                                                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SF1  | The outside integration uses the shared **API key**. The bot-user version is removed from the code and stays in Git history (`f4596c3`).                                                                                                                                 |
| SF2  | Release posts to an outside system, and the "get one student with marks" route, stay in the code but are **off by default** (decisions.md FU15). The key, student search and both syncs stay on.                                                                         |
| SF3  | Every existing `ADMIN` account becomes a **Manager**. Its `users` row is not touched. A separate **Admin** account is created with the command line, as `STAFF`.                                                                                                         |
| SF4  | The Admin account is held by the **IT administrator**, who is not a daily Manager.                                                                                                                                                                                       |
| SF5  | The `STAFF` enum value, the 11 tables and the updated grant function are approved in principle. **The exact migration is shown to the owner before it is written.**                                                                                                      |
| SF6  | A card has two states: **Open** and **Moved out**. Only boards are archived.                                                                                                                                                                                             |
| SF7  | Trainers see **released** results only, on cards and student pages. The single-student sync preview may show the marks being changed, unreleased ones too (decisions.md RO10). Since 2026-12-28 Trainers also view the academic pages, unreleased marks included (RO12). |
| SF8  | Trainers can single-student-sync any student they find through search.                                                                                                                                                                                                   |
| SF9  | A student with a card is **protected**: neither a sheet replacement nor the "created by mistake" deletion can delete the account.                                                                                                                                        |
| SF10 | A System comment identical to the card's last System comment for the same term is skipped.                                                                                                                                                                               |
| SF11 | A System comment shows the term above the list of failed subjects.                                                                                                                                                                                                       |
| SF12 | Managers and Coordinators delete students created by mistake (GL12–GL14), not the Admin.                                                                                                                                                                                 |
| SF13 | Archived boards are kept. A Manager reviews them two years after graduation. Nothing is deleted automatically.                                                                                                                                                           |
| SF14 | Files: private S3 bucket, GuardDuty malware scan, 10 MB per file, 20 files per card.                                                                                                                                                                                     |

## 3. Roles and permissions

Permissions are stored in the database. One guard on the server checks them, and every route declares
the permission it needs. A route that declares none is refused, and a test fails. No role name
appears in route code.

| Permission                                                                          | Admin | Manager, Coordinator | Trainer | Student |
| ----------------------------------------------------------------------------------- | ----- | -------------------- | ------- | ------- |
| `users.manage`, `users.credentials.issue`, `audit.accounts.read`                    | yes   |                      |         |         |
| `generations.*`, `sheets.*`, `sync.*`, `scores.release`, `students.*`               |       | yes                  |         |         |
| `monitoring.read`, `transcripts.*`, `notices.*`, `audit.read`                       |       | yes                  |         |         |
| `students.search`, `students.sync_one`                                              |       | yes                  | yes     |         |
| `followup.read`, `.create`, `.edit`, `.comment`, `.files.upload`, `.files.download` |       | yes                  | yes     |         |
| `followup.move`, `followup.tutor.assign`, `followup.files.delete`                   |       | yes                  |         |         |
| `results.own.read`                                                                  |       |                      |         | yes     |

- **Admin** creates, disables and resets passwords for every kind of user and issues student
  credentials. For that the Admin sees only student ID, name, class and account status: no marks,
  syncs or follow-up. The first Admin can only be created with the command line.
- **Manager and Coordinator** have different names and share one permission set, so they cannot drift.
- **Trainer** sees every card in every generation, but cannot move a card, assign a tutor, archive or
  delete. Since 2026-12-28 the Trainer also holds `generations.read`, `students.read` and
  `monitoring.read`, view only (decisions.md RO12).
- **Student** never learns that a card exists: no page, field, count or error mentions it.
- The one-session rule and the 15-minute idle logout apply to every human role.
- The role and permissions are read with the session check on each request, never from the token, so a
  change takes effect at once.
- Marks are never edited in SSRS: fix the Sheet, then sync that student.
- The integration key stays separate from users and has no role.

## 4. Database changes (approved in principle, not written)

Existing tables, columns and rows are not renamed, changed or removed. Added:

| Table                       | Phase | Why it is needed                                                                              |
| --------------------------- | ----- | --------------------------------------------------------------------------------------------- |
| `permission_sets`           | 1     | A named list of permissions; Manager and Coordinator point to the same one                    |
| `permission_set_items`      | 1     | The permissions in each set                                                                   |
| `roles`                     | 1     | The five role names and the set each one uses                                                 |
| `user_roles`                | 1     | One role per user, without changing `users` rows                                              |
| `followup_cards`            | 2     | One card per student for ever (unique student); reason, status, state, tutor, added by, dates |
| `followup_comments`         | 2     | The thread, by staff or by System; at most one System comment per release and card            |
| `followup_comment_versions` | 2     | The earlier text of an edited comment                                                         |
| `followup_card_events`      | 2     | Card history: added, moved, tutor changed, files                                              |
| `followup_attachments`      | 3     | File name, type, size, scan state and storage key; the file itself is in S3                   |
| `followup_file_deletions`   | 3     | Files still to remove from S3 after their row is gone, so a failed removal is retried         |
| `followup_release_runs`     | 4     | One row per release action: the worker's work list, and why it never comments twice           |

Also:

- `STAFF` in `UserRole`, in a migration of its own: PostgreSQL cannot use a new enum value in the
  transaction that adds it. It cannot be dropped easily, so a rollback leaves it there, unused.
- `ssrs_grant_app_role` changes because it grants every table again on each run. The app role gets
  read-only access to the first three tables and no `DELETE` on comments, versions and events.
- There is no board table: a board is a generation. Its columns come from the students' current class,
  and it is read-only when the generation has graduated or is archived.
- A System comment is stored as the list of failed subjects, with its release (and so its term); it is
  shown with the student's current name.

Before each migration the owner sees the exact SQL, the reason for each part and the way back.

## 5. Phase 1: roles

**Account move**

1. Take a backup and check it.
2. Add the tables and give every `ADMIN` account a Manager row. `users` is not written.
3. Create the Admin account with the command line, as `STAFF`, for the IT administrator.
4. Deploy, then test one account of each role.

**Rollback:** deploy the previous version. Existing accounts work as before, because their rows did
not change. `STAFF` accounts are refused by the old code. The old audit page may not show entries
made by a `STAFF` account; the rehearsal checks this.

**Rehearsal:** the whole move and the rollback run on `ssrs_test` first.

**Clearing data:** the old `scripts/clear-data-keep-admins.sql` would have deleted every `STAFF` account
and the permission tables. Phase 1 replaced it with `scripts/clear-data-keep-staff.sql`, which keeps them
and refuses any database not named `ssrs` or `ssrs_…`. A test proves that no staff account is deleted.

**Tests:** every route with every role. The current 87 admin and 5 student routes must allow exactly
what the table above says.

## 6. Phase 2: board, cards, comments

- **Board:** one per generation, a column per class and a "Moved out" column. Filters: class, tutor
  ("my students"), open or moved out. A graduated generation's board is read-only and still visible.
- **Card:** the student's SSRS profile (name, class, program, generation, released results), reason,
  status, who added it, dates, tutor, comments and history.
- **New follow-up:** search by ID or name while typing. It reuses the integration's search code.
- **Moving:** Managers and Coordinators only. Phase 4 may move a card back by itself.
- **Tutor:** one Trainer per card, assigned by a Manager or Coordinator, kept in the audit log and the
  card history. A disabled trainer is shown as inactive and the card as "needs a new tutor".
- **Comments:** all staff except the Admin. Authors edit their own; "edited" is shown and the earlier
  text is kept. No permanent deletion.
- **Comment format:** bold, italic, lists, line breaks and links (`http`, `https`, `mailto`), 10,000
  characters at most. Both the server and the browser allow only this list. Never raw HTML. New
  libraries: `mdast-util-from-markdown` (server), `react-markdown` and `rehype-sanitize` (browser).
- **Audit:** opening or changing a card is recorded with IDs only, never the text. Opening a board is
  not recorded.

**Deletion rules (SF9), changed together in Phase 2**

| Rule                                       | Change                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Sheet replacement (RP10)                   | A student with a card counts as protected: the account and card stay, only that term's data goes        |
| "Created by mistake" (GL12–GL14)           | Refused with a new reason, `HAS_FOLLOWUP_CARD`, in the check and in `ssrs_delete_student`               |
| Deleting an archived generation (GL7–GL11) | Still removes everything of that generation, now cards, comments and files too; the dialog shows counts |

`CLAUDE.md`, `.claude/rules/sync.md`, `decisions.md` and `google-sheets-template.md` change in the same
commit.

## 7. Phase 3: photo and attachments

Built 2026-12-28 (decisions.md FL1–FL9); AWS setup: [runbook.md](runbook.md) "Follow-up files".

- One photo per card, plus Word, Excel, PDF and image files. 10 MB per file, 20 files per card.
- The type is checked from the content, not the name. Files with macros are refused. Images are
  encoded again, which removes hidden data such as location.
- Uploads go through the API to a private bucket. A file cannot be opened until its scan is clean.
- Downloads use a link valid for 60 seconds. Office files are download-only
  (`Content-Disposition: attachment`). The photo is served through the API.
- Trainers upload. Only Managers and Coordinators delete. Deleting, or replacing a photo, is for good:
  nobody can open the file from then on, and the worker removes it from storage on its next run. The
  row stays as history. Every upload, download and deletion is
  audited.

**GuardDuty Malware Protection for S3, Sydney (`ap-southeast-2`)**

| Item          | Free every month | After that         |
| ------------- | ---------------- | ------------------ |
| Data scanned  | first 1 GB       | US$0.102 per GB    |
| Files scanned | first 1,000      | US$0.242 per 1,000 |

Source: the [AWS price list for GuardDuty in Sydney](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonGuardDuty/current/ap-southeast-2/index.csv),
prices effective 2026-12-01, read 2026-12-23. The list has no end date for the free amount, and the
[GuardDuty guide](https://docs.aws.amazon.com/guardduty/latest/ug/pricing-malware-protection-for-s3-guardduty.html)
calls it a monthly allowance per account and Region, but AWS's launch announcement tied it to an
account's first 12 months. Check the account's Free Tier page before Phase 3. Without any free amount,
500 files of 2 MB in a month would cost about US$0.22. S3 storage and requests are billed separately.

## 8. Phase 4: automatic add on release

Built 2026-12-29. When a term is released, every student with at least one failed subject (complete,
grade E) gets a card or a new comment. A card in "Moved out" moves back.

```text
Term 2
<Student name>
+ <Failed subject>: <score>
+ <Failed subject>: <score>
```

- The author is "System".
- The release saves one row in `followup_release_runs`, in its own transaction. The worker looks every 15
  seconds and does the work; it needs neither Redis nor the posts to the outside system. A term released
  before this version gets nothing until it is released again.
- A new card has the reason "Failed 1 subject in Term 2". The reason of an existing card stays.
- Just before writing, the worker checks that the term is still released, and that the student is active
  and still fails, with the scores of that moment. A graduated or archived generation gets nothing.
  Known small gap: a term hidden in the moment between that check and the write still gets the comment of
  the student at hand.
- Without a confirmed grade scale nobody can have failed: nothing is added and the worker logs a warning.
  Confirm the scale, then release the term again.
- At most one comment per release and student. A comment identical to the card's last System comment
  for the same term is skipped (SF10): a card a person moved out then stays out.
- One student's failure does not stop the others; only three students in a row whose rows are locked (a
  sheet replacement) end the attempt. The run is tried again after 1, 5, 15 and 60 minutes;
  after five attempts it is FAILED ([runbook.md](runbook.md) "Follow-up after a release").
- It reuses the failing-student calculation in `packages/sync/src/followup.ts`.

## 9. What Phase 0 changed

- Committed the API-key version of the integration (the 11 December work), unchanged, in one commit.
- Added `FOLLOWUP_POSTS_ENABLED` and `INTEGRATION_STUDENT_RESULTS_ENABLED`, both off by default.
- Fixed one bug: the contract's own example, `?cursor=&limit=200`, was refused with 400.
- No migration and no database change.

## 10. Risks

| Risk                                                                                       | What we do                                                                            |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| The Admin can create a Manager account, or reset one's password, and so reach student data | Not prevented. Visible in the audit log; the Admin is one named person                |
| Beta has no automatic backups                                                              | Phase 2 waits for backups and a tested restore                                        |
| All staff share the school's address: 10 sign-ins and 300 requests a minute                | Measure with the new roles in Phase 1; any change to the limits needs approval        |
| Follow-up notes are sensitive                                                              | Staff permissions only, IDs in logs and audit, private files, student isolation tests |

## 11. Before Phase 1 starts

1. Done 2026-12-23, with the owner's approval: the removed bot migration
   `20261210120000_followup_integration` was reverted on `ssrs` after a backup. `ssrs` and
   `krosa_beta` both have exactly the 26 migrations in the code.
2. Done 2026-12-23: the owner approved the exact Phase 1 migration (decisions.md RO1–RO11).
3. **Before deploying Phase 1:** the IT administrator is named and ready to hold the Admin account
   ([runbook.md](runbook.md) "Deploy the roles release").

**Not in this plan:** notifications about cards, meeting records, and importing the Trello board.
