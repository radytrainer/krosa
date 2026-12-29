# Krosa — Student Score Record System

Passerelles Numériques Cambodia (PNC). Teachers keep marks in one Google Sheet per term; the system
syncs them and shows each student their own results. Admins connect sheets, confirm tabs, sync,
release terms and manage students.

## Layout

| Path                  | What                                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------------------- |
| `apps/api`            | NestJS REST API (`/api/v1`)                                                                          |
| `apps/worker`         | BullMQ worker: syncs, Telegram notices, transcript exports, Follow-up posts, files and automatic add |
| `apps/web`            | Next.js admin and student app                                                                        |
| `deploy`              | Beta server (native): Caddyfile and the `app.env` template                                           |
| `packages/sheets`     | Reads term workbooks: layout detection, roster, subject rows                                         |
| `packages/sync`       | Sync engine, preview, term enrollments (`student-terms.ts`)                                          |
| `packages/database`   | Prisma schema, migrations, defaults (`ssrs_apply_term_defaults`)                                     |
| `packages/shared`     | Types and rules shared by API, worker and web (grading, results)                                     |
| `packages/transcript` | Transcript Word template filling, PDF via LibreOffice, ZIP export                                    |
| `packages/storage`    | Follow-up files: private S3 bucket, or a local folder for development                                |
| `e2e`                 | Playwright end-to-end scenario                                                                       |
| `docs`                | Requirements, design, decisions, operations; start at `docs/README.md`                               |

## Docs

| Doc                                                                       | For                                                         |
| ------------------------------------------------------------------------- | ----------------------------------------------------------- |
| [docs/README.md](docs/README.md)                                          | Index of all documents, decision codes, which document wins |
| [system-guide.md](docs/system-guide.md)                                   | The system in 15 minutes: features → code, risks, handover  |
| [sits-student-sync.md](docs/integration/sits-student-sync.md)             | Student sync for SITS: the contract (FU16)                  |
| [requirements.md](docs/requirements.md)                                   | What the system must do; glossary                           |
| [decisions.md](docs/decisions.md)                                         | Decisions since the delivery plan                           |
| [delivery-plan-2027.md](docs/delivery-plan-2027.md)                       | Decisions D1–D38, the term-workbook design                  |
| [plan-group-chat-notifications.md](docs/plan-group-chat-notifications.md) | Telegram group notices (TG1–TG6)                            |
| [plan-transcript-export.md](docs/plan-transcript-export.md)               | Transcript export (TR1–TR14)                                |
| [plan-student-followup.md](docs/plan-student-followup.md)                 | Follow-up board, files, roles (SF1–SF14)                    |
| [google-sheets-template.md](docs/google-sheets-template.md)               | The sheet format and import rules                           |
| [database-design.md](docs/database-design.md)                             | Tables and constraints                                      |
| [api-specification.md](docs/api-specification.md)                         | Every route                                                 |
| [deployment.md](docs/deployment.md)                                       | The beta server on AWS: how it works                        |
| [beta-checklist.md](docs/beta-checklist.md)                               | First install: AWS and server steps                         |
| [runbook.md](docs/runbook.md)                                             | Deploy, roll back, restore, rotate, logs                    |
| [backlog.md](docs/backlog.md)                                             | What is left to do                                          |
| [progress.md](docs/progress.md)                                           | What was built and verified, by date                        |

## Commands

```bash
pnpm install
pnpm infra:up              # PostgreSQL and Redis in Docker
pnpm db:deploy             # apply migrations to DATABASE_URL
pnpm dev                   # api, worker, web (web on http://localhost:3000)
pnpm lint && pnpm typecheck && pnpm build
pnpm test                  # unit
pnpm test:integration      # needs TEST_DATABASE_URL (name must end in _test)
E2E_CHANNEL=msedge pnpm test:e2e
```

## Hard rules

- Never write to the ssrs database (migrate deploy, migrate dev, db push, psql writes, seeds,
  resets) without my explicit approval in this session. ssrs contains real student data. Tests run
  only against ssrs_test or a disposable copy.
- Every command that writes to a database goes through `scripts/db-guard.sh`: it stops on the first
  error, refuses an empty database name or URL, refuses unless the URL names exactly the intended
  database, and prints the target host and database first.
- Never wrap a database or git command inside `bash -c`, `sh -c` or another script to avoid a
  permission prompt. Permission rules match the command as written, so a wrapped command would
  slip past them.

## Rules

- **The `ALL` tab is the roster and the authority**: student ID, name, gender, class, and from
  Term 2 the program (class → program through the term's class list; `CLASS 2` cross-checks).
  Score columns in `ALL` are ignored. `_meta` identifies the workbook's generation and term. It
  is checked when connecting and syncing, and never imported.
- A later term's sync never changes an earlier term's enrollments or marks.
- Never delete marks or enrollments: flag, withdraw (with a reason) or keep history. Exceptions,
  each after a typed confirmation and nothing else:
  1. A sheet replacement (a pending sheet of another spreadsheet) replaces its term's data for
     good (decisions.md RP1–RP4).
  2. An admin deletes a whole **archived** generation after typing its code and their own
     password, through the owner function `ssrs_delete_generation` (decisions.md GL7–GL11). Its
     follow-up cards and comments go too.
  3. An admin deletes a student account that was never used (never signed in, password never
     changed, name never edited by an admin) and is no longer in any `ALL` tab, after typing the
     student ID, and has no follow-up card, through the owner function `ssrs_delete_student` (decisions.md GL12–GL14).
     Audit entries are never deleted by any of these. A student who left uses the Withdrawn /
     Dropped out status, never deletion.
- Rights come only from `user_roles` → `roles` → `permission_set_items`, read on every request, never from
  `users.role` or the token. Every route names its permission with `@RequirePermission`; what a role may
  do changes only by migration (decisions.md RO1–RO12). "Admin" for academic work below and above means
  Manager or Coordinator; accounts and passwords are the Admin's.
- Students see only their own data, and only released terms.
- Follow-up cards (`/admin/followup`, decisions.md FC1–FC10, FL1–FL9, LB1–LB10, AA1–AA7) are sensitive: only roles with
  `followup.read` see them. No student, integration, Admin or audit response may show that a card
  exists; reasons, comments, label names and file names never go to logs or the audit log. A file opens only after a
  clean virus scan. A student with a card is never
  deleted, except with their archived generation. Follow-up pages show released results only; Trainers
  may view unreleased marks on the academic pages, never change them (RO12).
- Teacher comments are plain text; never render them as HTML.
- Never put real student names in fixtures, logs, test output or reports. Use IDs and counts.
- Tests use `ssrs_test` only; never point tests at the dev or production database.
- More sync rules: [.claude/rules/sync.md](.claude/rules/sync.md). UI rules:
  [.claude/rules/frontend.md](.claude/rules/frontend.md).

## Work modes

Choose a mode at the start of every task and state it in the first message, with one line saying
why. If the prompt says `Mode: Direct`, `Mode: Lite` or `Mode: Team`, use that.

- **Direct** (lead only, no subagents): UI-only changes (text, layout, styling, icons, a
  component), copy and docs edits, and bug fixes contained in one area. No migration, no change to
  sync, import, calculation, auth, permissions or student isolation. Usually up to about 5 source
  files.
- **Lite** (lead builds, `task-reviewer` reviews the diff, no other agents): a change in one area
  (backend or frontend) with real logic, new or changed endpoints without data deletion, or about
  5 to 10 files.
- **Team** (`backend-dev`, `frontend-dev`, `qa-tester`, `task-reviewer`): any change to sync or
  import, calculation or grades, auth, permissions or student isolation, any migration, any
  deletion of data, a feature that needs new API work and UI work together, or more than about 10
  files.
- If a task turns out bigger or riskier than its mode, stop and tell me before switching up. Never
  switch down from Team without asking.

## Testing

- While building, run only the tests for the files you changed (by file or name pattern), plus
  lint and typecheck for the touched packages.
- Run the full unit, integration and e2e suites once, at the end, after review fixes. Run them
  again only if something failed or code changed after that run.
- After a small fix, rerun only the affected tests and specs, not every suite.
- Capture tests for existing behaviour: write only the ones that cover the behaviour about to
  change, not the whole area.
- All tests run against `ssrs_test` only.

## Team workflow

1. Lead investigates once and writes a brief to `.claude/scratch/brief.md` (gitignored): spec
   summary, files involved with paths, decisions, contract types, and what each agent owns. Agents
   read the brief instead of re-reading every doc, and open only the files they need.
2. Builders build, running only affected tests.
3. `task-reviewer` reviews the diff before QA. If the change touches auth, permissions, student
   isolation, sync or import, or deletes data, run `security-reviewer` in parallel with
   `task-reviewer` on the same diff.
4. Builders fix review findings (affected tests only).
5. `qa-tester` runs once: acceptance criteria plus the full suites.
6. After any QA fixes, `qa-tester` reruns only the affected areas.
7. Lead reports, including tool calls and time per agent.

## Working on Windows

- Files may be LF or CRLF in the working tree; Git stores LF. Keep a file's existing endings.
- If `apps/api/dist` or `apps/worker/dist` is empty after a build, delete
  `dist/tsconfig.tsbuildinfo` and build again.
- Playwright's own Chromium may not match its version: run end-to-end with `E2E_CHANNEL=msedge`.
