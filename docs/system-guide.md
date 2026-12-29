# System guide and handover

Start here if you are new to SSRS (code name **Krosa**), the student score record system of
Passerelles Numériques Cambodia (PNC). This guide explains the whole system in about 15 minutes and
links to the detail. Written 2026-12-29. What each document covers: [README.md](README.md).

| I want to…                           | Go to                                                                  |
| ------------------------------------ | ---------------------------------------------------------------------- |
| Understand what the system does      | [1](#1-what-the-system-does) to [4](#4-features-and-where-the-code-is) |
| Know what I must never do            | [5](#5-rules-you-must-not-break)                                       |
| Run it on my laptop                  | [README, "Getting started"](../README.md#getting-started)              |
| Change the code safely               | [8](#8-making-a-change)                                                |
| Look after the server                | [9](#9-running-the-server)                                             |
| Connect SITS                         | [integration/sits-student-sync.md](integration/sits-student-sync.md)   |
| Hand over, or take over, the project | [10](#10-handover-checklist)                                           |

## 1. What the system does

Teachers keep marks in Google Sheets, one spreadsheet per term. SSRS copies those marks into its own
database, calculates results, and shows each student only their own results, once staff release the
term. Staff also follow up students who need help, export transcripts, and monitor subjects.

**Where things stand (2026-12-29)**

| Part                                                     | State                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------ |
| Sheets, sync, results, monitoring, transcripts, Telegram | Built. A beta server runs an earlier version (deployed 2026-12-08)       |
| Five roles, Follow-up, automatic add, SITS sync          | Live on the beta since 2026-12-29. Files and the SITS sync are off there |
| Go-live                                                  | Planned for 1 January 2027 or later                                      |
| Open work                                                | [backlog.md](backlog.md), most urgent first                              |

This table goes out of date first. [progress.md](progress.md) has the latest dated entry at the top.

## 2. Who uses it

| Role                    | Can do                                                                     | Cannot do                                           |
| ----------------------- | -------------------------------------------------------------------------- | --------------------------------------------------- |
| Admin                   | Create accounts, reset passwords, enable or disable accounts               | See marks, sheets or follow-up                      |
| Manager and Coordinator | All academic work: sheets, sync, release, students, transcripts, follow-up | Manage accounts and passwords                       |
| Trainer                 | View academic pages, work on follow-up cards, sync one student             | Release, change sheets, move cards                  |
| Student                 | See their own released results                                             | See other students, or that a follow-up card exists |

A sixth caller, **SITS**, is a computer system, not a person: it reads student records with an API key.
Rights are stored in the database and checked on every request ([decisions.md](decisions.md) RO1–RO12).

## 3. How it works

```mermaid
flowchart LR
    S[Students and staff<br/>browser] -->|HTTPS| C[Caddy<br/>reverse proxy]
    X[SITS server] -->|"HTTPS + API key"| C
    C -->|pages| W[web<br/>Next.js]
    C -->|"/api"| A[api<br/>NestJS]
    A --> P[(PostgreSQL<br/>all data)]
    A -->|jobs| R[(Redis<br/>queues, cache)]
    R --> K[worker<br/>NestJS + BullMQ]
    K --> P
    A -->|check, preview| G[Google Sheets<br/>read only]
    K -->|sync| G
    K -->|optional| T[Telegram]
    A -->|optional| F[Follow-up files<br/>private S3]
    K -->|scan result, removal| F
```

- **web** shows pages. It holds no data and makes no access decisions.
- **api** checks who is asking, reads and writes data, and calculates results.
- **worker** does the slow work in the background: syncs, notices, exports, follow-up tasks.
- **PostgreSQL** holds everything that matters. Losing Redis loses only waiting jobs and cache.

**The journey of a mark**

1. A teacher enters a mark in the term's Google Sheet.
2. A Manager connects the sheet once, and confirms each subject tab and its weights.
3. A Manager presses Sync. The worker reads the sheet, checks every row and saves the good ones. Rows
   with problems are listed, not guessed.
4. SSRS calculates the score each time it is viewed. Calculated scores are never stored as marks.
5. A Manager releases the term. Students now see it.
6. Students with a failed subject are added to Follow-up by "System".

More detail: [architecture.md](architecture.md). Full pictures: [today](diagrams/ssrs-architecture.png) and the
[proposed production hosting](diagrams/target-architecture.png); edit the `.drawio` files next to them.

## 4. Features and where the code is

API code is in `apps/api/src/`, worker code in `apps/worker/src/`, pages in `apps/web/src/app/`.

| Feature               | Page                                      | API folder                         | Worker and shared code                                   | Read more                                                            |
| --------------------- | ----------------------------------------- | ---------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------- |
| Sign-in and sessions  | `/login`                                  | `auth`                             | none                                                     | [security.md](security.md) §2–§4                                     |
| Accounts and roles    | `/admin/users`, `/admin/student-accounts` | `users`                            | `packages/shared/src/permissions.ts`                     | decisions RO                                                         |
| Generations and terms | `/admin/generations`                      | `generations`                      | none                                                     | decisions GL                                                         |
| Sheets and tabs       | `/admin/terms`, `/admin/sources`          | `sheets-sources`, `sheet-mappings` | `packages/sheets`                                        | [google-sheets-template.md](google-sheets-template.md)               |
| Sync                  | `/admin/sync`                             | `sync`                             | `sync`, `packages/sync`                                  | [architecture.md](architecture.md) §5                                |
| Students              | `/admin/students`                         | `students`                         | `packages/sync`                                          | decisions GL, SS                                                     |
| Results and grades    | `/student`                                | `results`                          | `packages/shared`                                        | [requirements.md](requirements.md) §2.4                              |
| Subject monitoring    | `/admin/monitoring`                       | `monitoring`                       | none                                                     | [decisions.md](decisions.md) "Subject monitoring"                    |
| Transcripts           | `/admin/transcript-settings`              | `transcripts`                      | `transcripts`, `packages/transcript`                     | [plan-transcript-export.md](plan-transcript-export.md)               |
| Telegram notices      | Generation page                           | `group-chat`                       | `notify`                                                 | [plan-group-chat-notifications.md](plan-group-chat-notifications.md) |
| Follow-up             | `/admin/followup`                         | `followup-cards`                   | `followup-files`, `followup-release`, `packages/storage` | [plan-student-followup.md](plan-student-followup.md)                 |
| Student sync for SITS | none                                      | `integration`                      | none                                                     | [integration/sits-student-sync.md](integration/sits-student-sync.md) |
| Audit log             | `/admin/audit`                            | `audit`                            | `packages/database/src/audit-retention.ts`               | decisions AR                                                         |

The folders called `followup` (without `-cards`) in the API and worker are the **old** posts to an
outside Follow-up system. They are switched off ([archive/follow-up-api.md](archive/follow-up-api.md)).

## 5. Rules you must not break

These protect real students. The full list, with the reasons, is in [CLAUDE.md](../CLAUDE.md).

1. **The Google Sheet is the source of marks.** SSRS never edits a mark.
2. **Marks and enrollments are not deleted.** They are flagged or withdrawn. The three exceptions need
   a typed confirmation.
3. **Students see only their own, released results.**
4. **Follow-up is private.** No student, Admin or outside system may learn that a card exists.
5. **A blank mark is not zero.**
6. **Real databases need the owner's approval.** `ssrs` (laptop) and `krosa_beta` (beta server) hold real
   student data. Every write goes through `scripts/db-guard.sh`. Tests use `ssrs_test` only.
7. **No real names or secrets** in Git, logs, tests, screenshots or chat.

## 6. Data

| Tables                                                                  | Hold                                             |
| ----------------------------------------------------------------------- | ------------------------------------------------ |
| `users`, `user_roles`, `roles`, `permission_*`, `auth_sessions`         | Accounts, rights, sessions                       |
| `generations`, `terms`, `programs`, `term_classes`                      | School structure                                 |
| `students`, `student_terms`                                             | Student profile, and class and program per term  |
| `courses`, `course_offerings`, `grading_schemes`, `assessment_criteria` | Subjects and their weights                       |
| `enrollments`, `assessment_scores`, `assessment_score_revisions`        | Marks and the history of every change            |
| `google_sheet_sources`, `sheet_*`, `sync_jobs`, `sync_errors`           | Connected sheets and sync results                |
| `followup_*`                                                            | Follow-up cards, comments, labels, files         |
| `audit_logs`                                                            | Who did what. The application can only add to it |

Every table and constraint: [database-design.md](database-design.md). The schema itself is
`packages/database/prisma/schema.prisma`, and it changes only through migrations.

## 7. Environments and outside services

| Environment | Where                        | Database     | Notes                                 |
| ----------- | ---------------------------- | ------------ | ------------------------------------- |
| Local       | A laptop, `pnpm dev`         | `ssrs`       | Holds real data on the owner's laptop |
| Test        | A laptop, test commands      | `ssrs_test`  | Wiped by every test run               |
| Beta        | One AWS EC2 server in Sydney | `krosa_beta` | Real data: treat as production        |
| Production  | Not set up                   | none         | [backlog.md](backlog.md)              |

| Outside service    | Used for                   | If it is down or off                                           | Setting names                     |
| ------------------ | -------------------------- | -------------------------------------------------------------- | --------------------------------- |
| Google Sheets      | Reading marks              | Sync stops. Students still see their results                   | `GOOGLE_*`                        |
| Telegram           | Group notices (optional)   | No notices                                                     | `TELEGRAM_*`, `NOTIFY_PER_MINUTE` |
| AWS S3 + GuardDuty | Follow-up photos and files | Files unavailable, cards still work. **Never set up for real** | `FOLLOWUP_FILES_*`                |
| LibreOffice        | PDF transcripts (optional) | Word export still works                                        | `SOFFICE_BIN`                     |
| Sentry             | Error reports (optional)   | Errors only in the logs                                        | `SENTRY_*`                        |
| SITS               | Copies student records     | SSRS is not affected                                           | `INTEGRATION_API_KEY_HASHES`      |

Each setting is explained in [`.env.example`](../.env.example) (laptop) and
[`deploy/.env.beta.example`](../deploy/.env.beta.example) (server).

## 8. Making a change

1. Read the feature's row in section 4 and its decisions.
2. Make a branch. Do not work on `main` or `beta`.
3. Change the code and its tests. A database change needs a migration, a way back in
   `packages/database/prisma/reverts/`, and the owner's approval of the exact SQL.
4. Check: `pnpm lint && pnpm typecheck && pnpm build`, then `pnpm test`, `pnpm test:integration` and
   `pnpm test:e2e`.
5. Update the document that describes what you changed ([README.md](README.md#keeping-the-documents-right)).
6. Open a pull request. There is no automatic check on GitHub yet, so the tests on your laptop are
   the only gate.

## 9. Running the server

| Task                                           | Where                                                       |
| ---------------------------------------------- | ----------------------------------------------------------- |
| Daily and weekly checks, common admin tasks    | [operations.md](operations.md)                              |
| Deploy, roll back, back up, restore, read logs | [runbook.md](runbook.md)                                    |
| Change a password, key or token                | [runbook.md, "Rotate a secret"](runbook.md#rotate-a-secret) |
| How the server is built                        | [deployment.md](deployment.md)                              |
| Set up a new server                            | [beta-checklist.md](beta-checklist.md)                      |

**Know these risks before you take over**

- There are **no automatic backups** on the beta server, and no restore drill is recorded.
- The server disk is small (6.7 GB). Check free space before every deploy.
- Nothing sends an alert when the server is down or full.
- Deploying Follow-up needs all its database migrations, the owner's approval, a backup and a tested
  restore first.
- PNC has not yet confirmed student consent for follow-up photos.

## 10. Handover checklist

**The person leaving gives** (secrets go through the password manager, never this file or a chat):

- [ ] GitHub: owner access to the repository
- [ ] AWS: access to the account, the SSH key and the server address
- [ ] The domain or DNS account
- [ ] Google Cloud: the project with the service account that reads the sheets
- [ ] The Telegram bot, ideally owned by PNC and not by a person
- [ ] Sentry, if it is used
- [ ] The password manager entries: database, Redis, `JWT_ACCESS_SECRET`, the integration key, and the
      private key that opens the audit archives
- [ ] A recent database backup, stored outside the server
- [ ] The files on the owner's laptop that are not in Git: `.env`, backups and the private security audit
- [ ] Names of the contacts: PNC owner, teachers who keep the sheets, the SITS team

**The person taking over does**

- [ ] Day 1: read this guide, then run the app with the demo data ([README](../README.md#getting-started))
- [ ] Day 1: sign in as an Admin, a Manager and a student, and follow the journey in section 3
- [ ] Week 1: run all the tests once and see them pass
- [ ] Week 1: open the server, read the logs, and take and restore a backup into a new database
- [ ] Week 1: do one small change and one deploy with the person leaving
- [ ] Before the other person goes: change every password and key they knew, and remove their access
- [ ] Read [backlog.md](backlog.md) and agree the next priorities with the PNC owner

Words you will meet: [glossary](requirements.md#glossary).
