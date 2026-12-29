# Student Score Record System (SSRS, code name Krosa)

The score system of Passerelles Numériques Cambodia (PNC). Teachers keep marks in Google Sheets, SSRS
syncs them, and students sign in to see their own released results across five terms, with every mark,
weight and contribution explained.

**New to the project? Read the [system guide and handover](docs/system-guide.md).** All documents:
[docs/README.md](docs/README.md). AI agents: [CLAUDE.md](CLAUDE.md).

> **Status (2026-12-29):** built and tested; go-live is planned for 1 January 2027. A beta server runs an
> earlier version ([docs/deployment.md](docs/deployment.md)). There is no CI/CD and no production server
> yet. Log: [docs/progress.md](docs/progress.md). Open work: [docs/backlog.md](docs/backlog.md).

## Contents

- [Features](#features)
- [Tech stack](#tech-stack)
- [Getting started](#getting-started)
- [Test accounts and demo data](#test-accounts-and-demo-data)
- [Testing the application by hand](#testing-the-application-by-hand)
- [Everyday commands](#everyday-commands)
- [Automated checks](#automated-checks)
- [Configuration](#configuration)
- [Troubleshooting](#troubleshooting)
- [Repository layout](#repository-layout)
- [Documentation](#documentation)

## Features

### Managers and Coordinators

- Generations (cohorts) with five terms each, and one Google Sheet per term
- Connect a sheet, detect its tabs, confirm each subject and its weights (must total 100%), then sync
  with live progress and row-level problems
- Release or hide a term's scores for students
- Replace or remove a term's sheet. A replacement is reviewed and previewed, and marks change only
  when its sync succeeds
- Students, subject monitoring, transcripts (Word or PDF), Telegram notices, and an append-only audit log
- Follow-up board: cards, comments, labels and files for students who need help. Failing students are
  added when a term is released

### Trainers

- View the academic pages, work on follow-up cards, and sync one student

### Admins

- Accounts only: create staff, issue student passwords one by one or in bulk (CSV), enable or disable

### Other systems

- SITS copies student records through a read-only API
  ([guide](docs/integration/sits-student-sync.md))

### Students

- Overview with an average per term (chart, or as a table)
- Results by term: each course collapses to a summary and expands to marks, weights and contributions
- A missing mark is never treated as zero; final scores appear once every mark is in
- Profile and password change; a temporary password must be replaced at first sign-in

## Tech stack

| Area           | Technology                                                                          |
| -------------- | ----------------------------------------------------------------------------------- |
| Web            | Next.js 16, React 19, Tailwind CSS 4, shadcn/ui (Base UI), TanStack Query, Recharts |
| API and worker | NestJS 12, BullMQ                                                                   |
| Data           | PostgreSQL 17 (Prisma 7), Redis 7                                                   |
| Spreadsheets   | Google Sheets API (read-only service account)                                       |
| Tooling        | pnpm workspaces, Turborepo, TypeScript (strict), Vitest, oxlint, ESLint, Prettier   |

## Getting started

### 1. Prerequisites

- **Node.js 22.15 or newer** (see `.nvmrc`)
- **pnpm 11**: run `corepack enable`, or install pnpm globally
- **Docker Desktop** (or Docker Engine with Compose v2) for PostgreSQL and Redis

### 2. Install and configure

```bash
pnpm install
cp .env.example .env
```

Open `.env` and replace every `change-me` value with a random secret. To generate one:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Use the same PostgreSQL and Redis passwords in `DATABASE_URL`, `REDIS_URL` and the `TEST_*` URLs.

### 3. Start the database and build

```bash
pnpm infra:up       # PostgreSQL + Redis in Docker, listening on 127.0.0.1 only
pnpm build          # generates the Prisma client and builds every package
pnpm db:deploy      # applies the database migrations
```

### 4. Create the first accounts

There are no built-in accounts. Create an Admin (accounts and passwords) and a Manager (all academic
work). Each command prompts for a password (hidden while you type):

```bash
pnpm admin:create --username admin --display-name "Admin"
pnpm admin:create --username manager --display-name "Manager" --role manager
```

The password must be 10–128 characters, not a common password, and must not contain the username.

### 5. Load demo data (optional, local only)

```bash
pnpm demo:seed
```

This adds a small dataset (one generation, five courses, three students with marks) so you can try
the student portal without Google Sheets. See [Test accounts and demo data](#test-accounts-and-demo-data).

### 6. Run the application

```bash
pnpm dev
```

| Service | Address                                                                                |
| ------- | -------------------------------------------------------------------------------------- |
| Web app | <http://localhost:3000>                                                                |
| API     | <http://localhost:4000/api/v1> (Swagger UI at `/api/docs` when `SWAGGER_ENABLED=true`) |
| Worker  | background process, no address                                                         |

The home page shows **Service online** when the web app can reach the API.

## Test accounts and demo data

After steps 4 and 5:

| Role    | Sign in with              | Password                    | Notes                                                                    |
| ------- | ------------------------- | --------------------------- | ------------------------------------------------------------------------ |
| Admin   | `admin`                   | the one you chose in step 4 | Accounts and passwords only                                              |
| Manager | `manager`                 | the one you chose in step 4 | All academic work                                                        |
| Student | `GEN26-0001` (Sokha Chan) | `Student-Pass-2026x`        | Two completed courses, one in progress, one not graded yet; term chart   |
| Student | `GEN26-0002` (Dara Pich)  | `Student-Pass-2026x`        | One completed course                                                     |
| Student | `GEN26-0003` (Malis Keo)  | none yet                    | Awaiting credentials: the Admin issues a password under Student accounts |

The demo data also contains a course hidden from students (**Physics I**) and a course without a
grading scheme (**Art & Design**). To use another student password:
`pnpm demo:seed -- --student-password "Your-Own-Pass-2026"`.

`demo:seed` only adds data. It refuses to run if the demo generation already exists, and it never
runs with `NODE_ENV=production`. **These are local test credentials: never load demo data on a
shared or production server.**

## Testing the application by hand

A walkthrough that covers the main flows. Each step says what you should see.

### Manager

Sign in as `manager`.

1. **Dashboard**: 3 students and 5 subjects, and how many are released.
2. **Generations → the generation → Release scores** on Term 1. Sokha now sees every subject of
   that term, including Physics I.
3. **Audit log**: `term.released` is listed.

### Admin

Sign in as `admin`. There are no marks or academic pages here.

1. **Student accounts → Malis Keo → Issue password**: a temporary password is shown once. Copy it.

### Student, first sign-in

Sign in as `GEN26-0003` with the temporary password the Admin issued.

1. You are asked to choose a new password. A weak one (for example one containing the student ID)
   is rejected with a reason; a strong one takes you to the student portal.

### Student

Sign in as `GEN26-0001`.

1. **Overview**: overall average, term chart (hatched bars are provisional), course list.
2. **My results**: switch terms; click a course to expand its marks. "Not entered" marks show no
   contribution and the course stays _In progress_. Absent counts as 0.
3. Open `/admin` in the address bar: you are sent back to the student portal.
4. **Sign out**: you return to the sign-in page.

### Also worth checking

- A phone-sized window: menu button, courses shown as cards.
- Collapsing the sidebar on a desktop: the choice is remembered.
- Five wrong passwords in a row from one address: sign-in for that ID pauses there for a minute,
  longer after further failures.

## Everyday commands

| Command             | What it does                                                               |
| ------------------- | -------------------------------------------------------------------------- |
| `pnpm dev`          | Runs web, API and worker with live reload                                  |
| `pnpm infra:up`     | Starts PostgreSQL and Redis                                                |
| `pnpm infra:down`   | Stops them (data is kept in Docker volumes)                                |
| `pnpm db:deploy`    | Applies new database migrations (run after pulling changes)                |
| `pnpm db:migrate`   | Creates a migration after editing `packages/database/prisma/schema.prisma` |
| `pnpm admin:create` | Creates a staff account (`--role`: admin, manager, coordinator, trainer)   |
| `pnpm demo:seed`    | Loads the demo dataset into an empty database                              |

To start over with an empty local database, run `docker compose down -v` (this **deletes all local
data**), then repeat step 3 onward.

## Automated checks

```bash
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test               # unit tests, no database needed
pnpm test:integration   # needs `pnpm infra:up`; wipes the *_test database and Redis DB 15
pnpm build
pnpm test:e2e           # browser scenario; needs `pnpm infra:up` and the TEST_* URLs
```

`pnpm test:e2e` uses Chromium. To use an installed browser, set `E2E_CHANNEL`, for example to
`msedge`. On a Windows checkout with `core.autocrlf=true`, `pnpm format:check` reports files because
of line endings. Do not run `pnpm format` there: use `prettier --end-of-line auto` on changed files.

Load test of the results endpoints (needs prepared data and a raised `RATE_LIMIT_PER_MINUTE`; see
the header of [`scripts/load-test.mjs`](scripts/load-test.mjs)):

```bash
node scripts/load-test.mjs --base http://localhost:4100 --password <student pw> --admin-password <admin pw>
```

## Configuration

All settings live in `.env` (template: [`.env.example`](.env.example)). The ones you are most likely
to change:

| Variable                         | Purpose                                                                                               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`, `REDIS_URL`      | Connections for the API and worker                                                                    |
| `WEB_ORIGIN`                     | Public address of the web app; used for CSRF checks and secure cookies                                |
| `JWT_ACCESS_SECRET`              | Signs sign-in tokens; at least 32 random characters                                                   |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path to the Google service-account key. Without it, the portal says "Google access is not configured" |
| `TEMP_PASSWORD_TTL_DAYS`         | How long issued temporary passwords stay valid (default 14)                                           |
| `RATE_LIMIT_PER_MINUTE`          | Requests per minute per IP address (default 300)                                                      |
| `SENTRY_DSN`                     | Optional error reporting; off when unset                                                              |

How to prepare a spreadsheet: [docs/google-sheets-template.md](docs/google-sheets-template.md).

## Troubleshooting

| Symptom                                                                              | Cause and fix                                                                                                                              |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Sign-in shows **Internal Server Error**, or the home page says _Service unavailable_ | The API isn't running. Check the `pnpm dev` output for an API error; stop it (Ctrl+C) and run `pnpm dev` again                             |
| `port is already allocated` when starting Docker                                     | Another program uses 5432 or 6379. Change `POSTGRES_PORT` / `REDIS_PORT` in `.env` and the port in `DATABASE_URL` / `REDIS_URL`            |
| `EADDRINUSE` on 3000 or 4000                                                         | An old dev server is still running. Stop it (Ctrl+C in its terminal, or end the `node` process in Task Manager), then run `pnpm dev` again |
| Errors about a missing column or table                                               | Run `pnpm db:deploy` after pulling changes                                                                                                 |
| "Too many sign-in attempts"                                                          | Sign-in is limited to 10 tries a minute per address and 5 per account; wait a minute                                                       |
| "Google access is not configured" when adding a sheet                                | Set `GOOGLE_APPLICATION_CREDENTIALS` and share the sheet with the service account (Viewer)                                                 |

Health endpoints: `GET /api/v1/health` (the API is up) and `GET /api/v1/health/ready` (PostgreSQL
and Redis reachable; 503 if not).

## Repository layout

| Path                  | What                                                                          |
| --------------------- | ----------------------------------------------------------------------------- |
| `apps/web`            | Next.js frontend: admin portal, student portal, sign-in                       |
| `apps/api`            | NestJS REST API under `/api/v1`, plus the `admin:create` and `demo:seed` CLIs |
| `apps/worker`         | Background work: syncs, notices, transcript exports, follow-up tasks          |
| `packages/database`   | Prisma schema, migrations and client                                          |
| `packages/sheets`     | Google Sheets reader and term-workbook parser (with test fakes)               |
| `packages/sync`       | The synchronization engine used by the worker                                 |
| `packages/shared`     | Shared domain logic: grading engine, student IDs, environment validation      |
| `packages/transcript` | Fills the transcript template; PDF through LibreOffice                        |
| `packages/storage`    | Follow-up files: private S3 bucket, or a local folder                         |
| `packages/config`     | Shared TypeScript configuration                                               |
| `scripts/`            | Load test, workbook verifier, `.xlsx` converter, `db-guard.sh`                |
| `e2e/`                | Playwright browser scenario                                                   |
| `docker/`             | Local PostgreSQL init (for `docker-compose.yml`)                              |
| `deploy/`             | Beta server: Caddyfile and the `app.env` template (native, no Docker)         |
| `docs/`               | All documents; start at [docs/README.md](docs/README.md)                      |

## Documentation

| I want to…                         | Read                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| Understand or take over the system | [docs/system-guide.md](docs/system-guide.md)                                   |
| Find any document                  | [docs/README.md](docs/README.md)                                               |
| Run the server                     | [docs/operations.md](docs/operations.md), [docs/runbook.md](docs/runbook.md)   |
| Prepare a Google Sheet             | [docs/google-sheets-template.md](docs/google-sheets-template.md)               |
| Connect SITS                       | [docs/integration/sits-student-sync.md](docs/integration/sits-student-sync.md) |
