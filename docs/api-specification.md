# REST API Specification (v1)

Last verified: 2026-11-01, commit 66888b7 plus uncommitted working tree.

Base path: `/api/v1`. JSON only. Interactive docs: Swagger UI at `/api/docs`, only when
`SWAGGER_ENABLED=true` (default false; production compose forces false).
This file is the contract. The generated OpenAPI document must stay consistent with it.

## 1. Conventions

**Authentication**: cookies set by `/auth/login`:

- `ssrs_at`: access JWT, HttpOnly, SameSite=Lax, Path=/api, 15 min.
- `ssrs_rt`: refresh token, HttpOnly, SameSite=Strict, Path=/api/v1/auth, 7 days.
- `ssrs_csrf`: CSRF token, readable by JS, SameSite=Lax, Path=/.

Cookies are `Secure` when `COOKIE_SECURE` is on, which production requires.

All non-GET requests (except `/auth/login`) must send header `X-CSRF-Token` equal to the
`ssrs_csrf` cookie, and an `Origin` (or `Referer`) matching `WEB_ORIGIN` or `CORS_ORIGINS`.

**Error envelope** (all 4xx/5xx). `details` entries always have `message`. `field` is optional, and
is absent on 400 validation errors:

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "Human readable",
    "details": [{ "field": "name", "message": "must not be empty" }],
    "requestId": "…"
  }
}
```

Status codes: 400 validation, 401 unauthenticated, 403 forbidden / password change required
(`code: PASSWORD_CHANGE_REQUIRED`), 404 not found (also used for other students' resources),
409 conflict, 422 business rule violation (e.g. `WEIGHTS_NOT_100`), 429 rate limited, 502 Google
authentication failed (`GOOGLE_AUTH_FAILED`), 503 dependency down.

Authentication and authorization error codes (all endpoints):

| Status | Code                       | Meaning / client action                                                        |
| ------ | -------------------------- | ------------------------------------------------------------------------------ |
| 401    | `UNAUTHENTICATED`          | No or invalid access token. Try `/auth/refresh` once, then sign in             |
| 401    | `ACCESS_TOKEN_EXPIRED`     | Call `/auth/refresh` and retry                                                 |
| 401    | `SESSION_REVOKED`          | Signed out elsewhere, password changed, or token theft detected. Sign in again |
| 401    | `SESSION_REPLACED`         | The account signed in on another browser or device (one session per user)     |
| 401    | `SESSION_IDLE`             | No activity for the idle limit (default 15 min). Sign in again                 |
| 403    | `ORIGIN_NOT_ALLOWED`       | Unsafe method from a foreign (or missing) Origin                               |
| 403    | `CSRF_INVALID`             | Missing or wrong `X-CSRF-Token`                                                |
| 403    | `PASSWORD_CHANGE_REQUIRED` | Redirect to the change-password page                                           |
| 403    | `FORBIDDEN`                | Role not allowed (also returned for routes without an access policy)           |

Access policy: every route is either `@Public()`, `@Roles(...)` or `@Authenticated()`. Routes with
none of these are denied by `RolesGuard` (deny by default).

**Pagination**: `?page=1&pageSize=25` (`page` at most 1,000,000, `pageSize` at most 100). Response:

```json
{ "data": [ … ], "meta": { "page": 1, "pageSize": 25, "total": 312 } }
```

**Decimals** are serialized as fixed-precision strings to avoid float loss: 3 decimal places for marks
and weights (`"41.500"`), 2 for scores (`"41.50"`).

**Mass assignment**: every body is a whitelisted DTO; unknown fields → 400. Fields like `role`,
`status`, `passwordHash`, `generationId` of students are never accepted from generic update bodies.

## 2. Auth

| Method | Path                  | Role   | Description                                                                                                                                                                                                                                                                                                                                              |
| ------ | --------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | /auth/login           | public | `{ identifier, password }` → 200 `{ user }` + cookies. Generic 401 `INVALID_CREDENTIALS` for unknown accounts and wrong passwords. 429 `RATE_LIMITED` (with `Retry-After`), the same for real and unknown accounts. After a correct password: 403 `ACCOUNT_DISABLED` / `ACCOUNT_PENDING` / `TEMPORARY_PASSWORD_EXPIRED`                                  |
| POST   | /auth/refresh         | cookie | Rotates the refresh token and issues a new access token → 204. Needs `X-CSRF-Token` for the refresh token's session. Errors: 401 `INVALID_REFRESH_TOKEN` / `SESSION_EXPIRED` / `SESSION_REVOKED` / `SESSION_REPLACED` / `SESSION_IDLE` / `REFRESH_TOKEN_REUSED` (whole session revoked) / `ACCOUNT_NOT_ACTIVE`, 403 `CSRF_INVALID`                                                             |
| POST   | /auth/logout          | cookie | Revokes the session identified by the access cookie, or the refresh cookie if the access token has expired, and clears cookies → 204. Needs `X-CSRF-Token` for that session                                                                                                                                                                              |
| POST   | /auth/change-password | any    | `{ currentPassword, newPassword }` → 204. Policy: 10–128 characters, doesn't contain the username/student ID, not a common password, not one repeated character, differs from the current password. Revokes the user's other sessions and re-issues the access cookie. Errors: 400 `INVALID_CURRENT_PASSWORD`, 422 `WEAK_PASSWORD` (with `details`), 429 |
| GET    | /auth/me              | any    | `{ id, role, username, displayName, mustChangePassword, student, session }`, where `student` is `{ id, studentCode, fullName }` or `null` and `session` is `{ idleTimeoutSeconds, heartbeatIntervalSeconds }` |
| POST   | /auth/heartbeat       | any    | Records activity -> 204 (the only request that does). Needs `X-CSRF-Token`; allowed while a password change is required; 10 per minute per user. Never revives a session: 401 `SESSION_IDLE` / `SESSION_REPLACED` / `SESSION_REVOKED` once it has ended |
| GET    | /auth/live            | any    | Needs `X-CSRF-Token` (403 `CSRF_INVALID` without it or with `Sec-Fetch-Site: cross-site`, before a slot is taken). `text/event-stream` (`Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`): `event: ready` + `data: {}`, a `: ping` comment every 25 s, and `event: ended` + `data: {"reason":...}` (`SIGNED_IN_ELSEWHERE`, `IDLE_TIMEOUT` or `REVOKED`; no ids) before it closes. Closes without `ended` when the access token expires (refresh, then reconnect). 401 as for any route; 429 `TOO_MANY_LIVE_CONNECTIONS` above 3 open per session or 5 per user |

## 3. Student (role STUDENT; identity from session) ✅ (Phase 6)

Students see only offerings that are `VISIBLE` and where their enrollment is `ENROLLED`. Hidden,
withdrawn, unknown (well-formed ID) and other students' offerings all return the same 404
`NOT_FOUND`. A malformed ID returns 400. No route
accepts a student identifier; unknown query parameters are rejected with 400. Students who must
change their password get 403 `PASSWORD_CHANGE_REQUIRED`.

| Method | Path                            | Description                                                                                                                                                         |
| ------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | /student/me                     | Profile: id, studentCode, fullName, gender, className (latest term), generation {id, code, name}, terms [{ termNumber, termName, program {code, name}, className }] |
| GET    | /student/me/results             | All 5 terms. `?term=1..5` filters to one term                                                                                                                       |
| GET    | /student/me/courses             | Visible offerings the student is enrolled in (lightweight list)                                                                                                     |
| GET    | /student/me/courses/:offeringId | One course result; 404 if not enrolled/visible                                                                                                                      |
| GET    | /student/me/summary             | Per-term summary + counts (for dashboard and chart)                                                                                                                 |

A mark erased in the sheet returns `score: null`, like one never entered.

`GET /student/me/results` response:

```json
{
  "student": {
    "id": "uuid",
    "studentCode": "GEN26-0001",
    "fullName": "…",
    "gender": "FEMALE",
    "className": "A",
    "generation": { "id": "uuid", "code": "GEN2026", "name": "Generation 2026" }
  },
  "terms": [
    {
      "number": 1,
      "name": "Term 1",
      "summary": {
        "status": "INCOMPLETE",
        "completedCourses": 1,
        "totalCourses": 2,
        "topScoring": {
          "finalScore": "86.75",
          "finalGrade": "B",
          "subjects": [{ "offeringId": "uuid", "courseCode": "MATH101", "title": "Mathematics I" }]
        }
      },
      "courses": [
        {
          "offeringId": "uuid",
          "termNumber": 1,
          "courseCode": "MATH101",
          "title": "Mathematics I",
          "credits": "3.0",
          "status": "COMPLETE",
          "schemeVersion": 1,
          "criteria": [
            {
              "criterionId": "uuid",
              "key": "Q1",
              "name": "Quiz 1",
              "category": "QUIZ",
              "order": 1,
              "maxMark": "10.000",
              "weight": "5.000",
              "score": { "status": "RECORDED", "mark": "8.000" },
              "invalidMark": false,
              "contribution": "4.00"
            }
          ],
          "finalScore": "86.75",
          "finalGrade": "B",
          "attemptedWeight": "100.000",
          "earnedSoFar": "86.75",
          "teacherComment": "Works well in a team."
        }
      ]
    }
  ]
}
```

Course `status`: `COMPLETE` | `INCOMPLETE` (finalScore null; attemptedWeight/earnedSoFar shown) |
`NEEDS_REVIEW` (a stored mark lies outside 0…maxMark; that criterion has `invalidMark: true` and
no contribution; no final score) | `NOT_CONFIGURED` (no published scheme; `criteria` is `[]`,
`schemeVersion` is null).
`finalGrade` is the letter for `finalScore` (decisions.md G2–G6; one of A, B+, B, C+, C, D, E,
lower bound inclusive, E the only fail): only when `status` is
`COMPLETE`, otherwise null; null too when the generation has no confirmed, usable scale. Grades
appear only beside a final score: a course's `finalGrade`, and the same letter beside a term's
`topScoring` and the summary's `latestTermHighest`. Criteria, `earnedSoFar` and course counts never
carry one.
`score` is `null` when no mark has been entered. `ABS` appears as `{ "status": "ABSENT", "mark": "0.000" }`.
`teacherComment` is the sheet's COMMENTS cell as plain text, or null. Clients must render it as
text, never as HTML. It is never used in any calculation.
Courses also carry `termNumber`; terms carry `startDate`/`endDate` (`YYYY-MM-DD` or null). All five
terms are always returned; a term without courses has summary status `EMPTY`. Courses within a
term are ordered by course code.

Term `summary` (decisions.md T1–T3): `status` (`COMPLETE` | `INCOMPLETE` | `EMPTY`),
`completedCourses`, `totalCourses` and `topScoring`. There is no average and no credit total.
`topScoring` is the highest final score among the term's COMPLETE subjects, as
`{ finalScore, finalGrade, subjects: [{ offeringId, courseCode, title }] }`, listing every subject
tied on that score (compared as displayed, 2 decimals) in the term's order; it is `null` when the
term has no COMPLETE subject yet (shown as "No final score yet", never a zero). Withdrawn
enrollments never count. Student responses hold released subjects only; in the admin view
(`GET /admin/students/:id/results`) hidden subjects count and carry `hiddenFromStudent: true`
(`false` otherwise; the field is absent from student responses).

`GET /student/me/summary` → `{ student, terms: [{ number, name, summary }], overall,
latestTermHighest }`, where each term `summary` is as above and `overall` is
`{ status, completedCourses, totalCourses }` across all terms.
`latestTermHighest` (decisions.md S1–S3) is null when no subject is released, otherwise
`{ termNumber, termName, finalScore, finalGrade, subjects: [{ offeringId, courseCode, title }] }`
for the highest term number with a released subject: the highest COMPLETE final score there and
every subject tied on it. `finalScore` is null and `subjects` empty when that term has no COMPLETE
subject yet; there is no fallback to an older term. It is that term's `topScoring`, computed by the
same helper (`packages/shared/src/top-scoring.ts`), so the two never disagree.
`GET /student/me/courses` → `[{ offeringId, termNumber, courseCode, title, credits, status, finalScore, finalGrade }]`.

## 4. Admin (role ADMIN)

### Generations & terms ✅ (Phase 3)

| Method | Path                              | Description                                                                                                                                                                                                               |
| ------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | /admin/generations                | paginated; filters `status`, `q` (code/name)                                                                                                                                                                              |
| POST   | /admin/generations                | `{ code, name, startDate, endDate? }` (dates `YYYY-MM-DD`) → 201 with the 5 terms created in the same transaction. 409 `GENERATION_CODE_EXISTS` (case-insensitive), 422 `INVALID_DATE_RANGE`                              |
| GET    | /admin/generations/:id            | details: terms (each with `subjects`, `visibleSubjects`), `counts { students, offerings, sources }`                                                                                                                       |
| PATCH  | /admin/generations/:id            | `{ name?, startDate?, endDate? }`. 409 `GENERATION_ARCHIVED`, 422 `INVALID_DATE_RANGE`                                                                                                                                    |
| POST   | /admin/generations/:id/archive    | → 200; blocks term, workbook, mapping, release and sync changes. Discard, preview and confirm preview too                                                                                                                 |
| POST   | /admin/generations/:id/activate   | → 200                                                                                                                                                                                                                     |
| GET    | /admin/generations/:id/terms      | the five terms                                                                                                                                                                                                            |
| PATCH  | /admin/terms/:id                  | `{ name?, startDate?, endDate? }` (null clears a date). 409 `GENERATION_ARCHIVED`, 422 `INVALID_DATE_RANGE`                                                                                                               |
| GET    | /admin/programs                   | `[{ id, code, name, aliases }]`                                                                                                                                                                                           |
| GET    | /admin/terms/:id/classes          | `{ termId, termNumber, termName, generationId, programs: [{ id, code, name, classes: [{ id, name, students }] }] }`                                                                                                       |
| PUT    | /admin/terms/:id/classes          | `{ programs: [{ program, classes: [] }] }` replaces the term's programs and classes → 200. 422 `UNKNOWN_PROGRAM`, `CLASS_IN_TWO_PROGRAMS`, `DUPLICATE_CLASS`; 409 `CLASS_IN_USE`, `PROGRAM_IN_USE`, `GENERATION_ARCHIVED` |
| GET    | /admin/terms/:id/student-issues   | paginated `{ id, studentCode, studentId, fullName, kind, detail, createdAt, resolvedAt, resolution }`. `status` OPEN (default), RESOLVED, ALL                                                                             |
| POST   | /admin/student-issues/:id/approve | Applies an open program switch → 200. Subjects the new program does not take become WITHDRAWN with `endedReason` PROGRAM_SWITCH. 409 `NOT_AN_OPEN_SWITCH`                                                                 |
| POST   | /admin/student-issues/:id/reverse | Undoes an approved switch: previous program, class and subjects back → 200. 409 `NOT_AN_APPROVED_SWITCH`                                                                                                                  |

### Term workbooks

| Method | Path                                           | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GET    | /admin/sources/service-account                 | `{ configured, email }`: the address to share workbooks with (Viewer)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| GET    | /admin/generations/:id/sources                 | workbooks of a generation, each with its `term` and `rosterTab`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| POST   | /admin/terms/:id/sources                       | `{ url, label, rosterTab? = "ALL" }` → 201. Checks URL, readability, roster tab (422 `ROSTER_TAB_MISSING`) and `_meta`, which must name this generation and term; a `_meta` error is the response code even when other errors are listed in `details` (422 `META_MISSING`: no `_meta` tab or a blank / unreadable `generation_code` or `education_term`; 422 `WORKBOOK_MISMATCH`: another generation or term, the message shows both). Nothing is saved on a 422. A refusal by `_meta` is audited `source.connect.blocked` (see below). One active workbook per term (409 `TERM_SOURCE_EXISTS`); one spreadsheet once (409 `SOURCE_EXISTS`, except a sheet removed from this never-synced term, which comes back). 409 `USE_CHANGE_SHEET` when the term has synced scores, `GENERATION_ARCHIVED` |
| GET    | /admin/sources/:id                             | one workbook                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| PATCH  | /admin/sources/:id                             | `{ label?, status? }` (`ACTIVE` / `DISABLED`). `DISABLED` removes the sheet from its term; scores stay. 409 `SYNC_IN_PROGRESS`, `PENDING_SHEET_EXISTS`, `NOT_PENDING` (a pending sheet cannot change status here), `USE_CHANGE_SHEET` (enabling on a synced term), `TERM_SOURCE_EXISTS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| GET    | /admin/sources/:id/sync-history                | paginated sync jobs of this workbook, newest first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| POST   | /admin/sources/:id/detect                      | Reads the workbook and stores a DRAFT tab + column mapping per subject tab → 200 `{ spreadsheetTitle, fatal, meta, rosterTab, rosterStudents, issues[≤500], issuesTruncated, tabs[], changes[] }`. Imports nothing; voids previews. 409 `DETECT_IN_PROGRESS`, `SOURCE_DISABLED`, `GENERATION_ARCHIVED`. See Tab detection below                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| GET    | /admin/term-workbooks                          | every term of the active generations with its `active`, `pending` (+ `previewState`) and `history` sheets, and `runningJobId`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| POST   | /admin/terms/:id/sources/check                 | `{ url, rosterTab? }` → 200 `{ spreadsheetId, spreadsheetTitle, tabs }`. Validates a replacement sheet; changes nothing. 422 as for connecting (`ROSTER_TAB_MISSING`, `META_MISSING`, `WORKBOOK_MISMATCH`). 409 `SAME_SHEET` if it is already the term's active sheet, `SOURCE_EXISTS` if another term uses it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST   | /admin/terms/:id/sources/change                | `{ url, label, rosterTab? }` → 201. Connects the sheet as PENDING (reusing its record if the term used it before). Scores don't change. 422 as for connecting (`META_MISSING`, `WORKBOOK_MISMATCH`, ...): nothing saved, the active sheet stays ACTIVE and a pending one is untouched. 409 `SYNC_IN_PROGRESS`, `SAME_SHEET`, `SOURCE_EXISTS`. Audited `source.switched`                                                                                                                                                                                                                                                                                                                                                                                                                          |
| POST   | /admin/sources/:id/discard                     | gives up on a pending sheet. Nothing to undo: its review wrote only mappings. 409 `NOT_PENDING`, `SYNC_IN_PROGRESS`, `GENERATION_ARCHIVED`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GET    | /admin/sources/:id/preview                     | newest usable preview, or null                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST   | /admin/sources/:id/preview                     | pending or active sheets (409 `SOURCE_DISABLED`) → 201. Compares the sheet with the database and imports nothing. The summary has `issueCounts` `{ total, errors, warnings }` and `firstErrors` (up to 5 messages), not the issues: list them with the issues route below. `summary.comments` and each `tabs[].comments` = `{ new, changed, cleared, unchanged, tooLong }`. `summary.comparison` = `{ kept, added[{ subject, tabName, returning }], removed[{ offeringId, subject, tabName, students, scores }], possibleRenames[{ from, to }], blockers }`                                                                                                                                                                                                                                      |
| GET    | /admin/sources/:id/preview/:previewId/issues   | paginated issues of that preview (up to 20,000 kept), errors first, then in sheet order, plus `tabs[]` and `notListed`. Filters `severity`, `sheetTab`. 404 for an unknown preview or one of another sheet                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| POST   | /admin/sources/:id/preview/:previewId/confirm  | `{ acknowledgeRemovals?, confirmTermLabel?, rosterChecked? }` → 200. Required before a pending sheet can sync. Needs `acknowledgeRemovals: true` when `removed` is not empty: 422 `REMOVAL_ACK_REQUIRED`. `summary.replacement.students.accountsProtected` (`{ studentCode, fullName, reason: 'LOGGED_IN'                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 'NAME_EDITED' }[]`) and `counts.accountsProtected` list accounts a replacement keeps (decisions.md RP10). A replacement (`summary.replacement`not null; decisions.md RP1) instead needs`confirmTermLabel`equal to`replacement.termLabel`after trim, case sensitive: 422`TERM_LABEL_MISMATCH`. `summary.rosterCheck`with a non-empty`missing`or`new`list needs`rosterChecked: true`: 422 `ROSTER_CHECK_REQUIRED`. The summary also has `nameMismatches`, `nameOrderWarnings`and`studentConflicts`(admin-only, names shown). Audit`source.preview.confirmed`adds`replacement`(counts) and`rosterCheck` (`{ missing, new }`counts). Jobs may fail`REPLACEMENT_CHANGED`or`ROSTER_CHANGED`; job `counts.newStudents.ids`lists created students,`counts.replacement`what a replacement deleted. 422`PREVIEW_HAS_ERRORS`, 409 `PREVIEW_STALE` |
| GET    | /admin/sources/:id/mappings                    | stored tab mappings with their columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| POST   | /admin/sources/:id/mappings/:mappingId/confirm | `{ subjectName, audience?, columns: [{ columnIndex, role, name?, weight? }] }` → 200. `audience`: `SHARED` or a program code of the term; left out, the proposal from detection (or the sync's guess) stays. 422 `UNKNOWN_AUDIENCE`. Creates or reuses the subject, term offering and mark columns. On a pending sheet it writes only the mapping; `offeringId` can be null, and the promoting sync applies the rest. 422 `STUDENT_ID_COLUMN_REQUIRED`, `NO_CRITERIA`, `MISSING_WEIGHT`, `WEIGHTS_NOT_100`, `INVALID_WEIGHT`, `TOO_MANY_DECIMALS`, `INVALID_COLUMN`; 409 `SUBJECT_ALREADY_MAPPED`                                                                                                                                                                                                |
| POST   | /admin/sources/:id/mappings/:mappingId/ignore  | marks the tab as not a subject                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST   | /admin/sources/:id/mappings/:mappingId/reopen  | back to DRAFT for review; run detect next                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| POST   | /admin/terms/:id/release                       | `{ visible, notifyGroup? }` → 200 `{ termId, visible, subjects, notice }`. `notice`: `QUEUED` (a group release notice was queued), `NOT_SENT` (asked, not queued: not newly fully released, group not active, or a notice within the hour) or `null` (not asked); see Group chat notices. Shows or hides every subject of the term to students. Same logic as `POST /admin/sources/release` (decisions.md R1); audit `term.released` / `term.hidden` with `oldState`, `newState`, `subjects`, `students`. 422 `NOTHING_TO_RELEASE`, 409 `GENERATION_ARCHIVED`                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| GET    | /admin/sources/release?ids=a,b                 | `[{ sourceId, label, status, generation, term, state, subjects, visibleSubjects, students, groupActive }]` for 1–50 sources, in the order asked. `state`: `RELEASED`, `HIDDEN`, `PARTLY_RELEASED` or `EMPTY` (nothing synced). `subjects` are the term's ACTIVE subjects; `students` the distinct ENROLLED students they reach. Changes nothing (decisions.md R1–R3)                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| POST   | /admin/sources/release                         | `{ sourceIds (1–50), visible, notifyGroup? }` → 200 `[{ sourceId, termId, oldState, newState, subjects, students, notice }]` (`notice` is decided once per term and carried by that term's first listed source; other sources of the same term get `null`. `QUEUED` = a notice was queued; `NOT_SENT` only when the term could have been notified (newly fully released, active group) but the hourly guard stopped it; `null` otherwise: not asked, hiding, already released or no active group). With `notifyGroup`, the per-term notice locks are taken first, in term-id order. Releases or hides the term of each source, like the term button, in one transaction: all or nothing. A term named twice changes once. One audit entry per source, `source.released` / `source.hidden`, with `sourceId`, `termId`, `termNumber`, `generationId`, `oldState`, `newState`, `subjects`, `students`. 404 unknown source, 422 `NOTHING_TO_RELEASE`, 409 `GENERATION_ARCHIVED`                                                                                                                                                                                                                                                                                                  |

**Tab detection** (decisions.md TD1–TD3). One run per source at a time: a second request while one
runs gets 409 `DETECT_IN_PROGRESS` and writes nothing (no audit entry). The lock is a lease of 2
minutes, released when the run ends or fails, so a crashed run never blocks detection for long.
The web app runs it once, automatically, right after a sheet is connected (first sheet or a new
pending sheet); never on a page load. A failed run leaves the connection as it is.

- Never-confirmed DRAFT tabs are proposals and follow the sheet; their stale drafts are deleted.
- CONFIRMED and IGNORED tabs are not changed (a changed header only flags `headersChanged`).
- A tab confirmed before and reopened keeps what the admin set: its audience, and each column
  matched by header keeps its role, name, weight and criterion. New columns get a proposal. When
  the sheet now suggests another audience, `tabs[].audienceSuggestion` names it (`SHARED` or a
  program code); it is never applied. A reopened tab whose sheet tab is gone is kept.
- A reopened tab's column the sheet no longer has is kept as the admin set it, with
  `missingFromSheet: true` and `columnIndex: null`. If its header comes back, the next detection
  puts it back in place, flag cleared. Flagged columns exist on DRAFT tabs only; the sync, the
  preview and scores never read them.
- Confirming a tab with flagged columns needs `dropMissingColumns: true` (else 409
  `MISSING_COLUMNS` with `columns: [{ header, role, name, weight }]`): only their mapping rows go,
  audited as `mapping.columns_dropped`; marks and criteria stay. The weights of the remaining
  columns must total 100 as always (422 `WEIGHTS_NOT_100`). "Not a subject" drops them the same
  way. `appliedAudienceSuggestion: true` on confirm records `mapping.audience_suggestion_applied`
  with the old and new audience.
- `changes[]`: `{ tabName, kind, detail }` with kind `TAB_NEW`, `TAB_GONE`, `COLUMN_ADDED`,
  `COLUMN_MISSING`, `COLUMN_RETURNED`, `HEADERS_CHANGED` or `AUDIENCE_SUGGESTED` (`detail`: the
  column header or the suggested audience).
- Detection never syncs and never changes marks, enrollments, visibility or cached results.

### Students

| Method | Path                               | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------ | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | /admin/students                    | filters `generationId`, `termId`, `program` (code), `className` (with `termId` or `program`: that term's class; alone: the latest), `status`, `q` (name/ID). Each student carries `program` and `terms[]`                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| GET    | /admin/students/:id                | profile + account status + `terms [{ termId, termNumber, termName, program, className, programSource }]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GET    | /admin/students/:id/results        | ✅ same shape as student results, all offerings incl. hidden and withdrawn; each course adds `admin: { visibility, enrollmentStatus, presentInSource }`. Withdrawn courses are listed but not counted in summaries. Never cached                                                                                                                                                                                                                                                                                                                                                                                                               |
| PUT    | /admin/students/:id/terms/:termId  | `{ program, className }` → 200. An admin sets the program and class for a term (`programSource` ADMIN; sync keeps the program). Moving program withdraws subjects the new one does not take (marks kept). Settles open student issues. 422 `CLASS_NOT_IN_LIST`, `TERM_NOT_IN_GENERATION`                                                                                                                                                                                                                                                                                                                                                       |
| PATCH  | /admin/students/:id/name           | `{ firstName?: string \| null, lastName?: string \| null, fullName?: string }` → 200 StudentView. Trimmed, 1–200 characters, no NUL; without `fullName` and with a first or last name given, the full name is "FIRST LAST". 422 `NAME_REQUIRED` / `INVALID_NAME`, 409 when the generation is archived. Audit `student.name.changed` with old and new names; bumps the generation's cache version; sets `students.name_edited_at` (the account is then never deleted by a sheet replacement, RP10). StudentView includes `firstName` and `lastName` (nullable)                                                                                  |
| PATCH  | /admin/students/:id/status         | ✅ `{ status }` with status `ACTIVE` or `DISABLED`. Disabling revokes all sessions. PENDING → ACTIVE: 409 `CREDENTIALS_NOT_ISSUED` (use reset-password)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| POST   | /admin/students/:id/reset-password | ✅ → 200 `{ studentCode, temporaryPassword, expiresAt }`, shown once (`no-store`). Also activates PENDING accounts. Forces a password change at next login, expires after `TEMP_PASSWORD_TTL_DAYS` (14), revokes sessions. 409 `ACCOUNT_DISABLED`                                                                                                                                                                                                                                                                                                                                                                                              |
| POST   | /admin/students/issue-credentials  | ✅ `{ studentIds? \| generationId?, className?, onlyPending = true }` → 200 `text/csv` attachment (`student_id, student_name, class, temporary_password, expires_at`; UTF-8 BOM, formula-injection safe), header `X-Issued-Count`, `no-store`. At most 500 students per request (over 500 `studentIds`: 400; a larger selection: 422 `TOO_MANY_STUDENTS`; 422 `SELECTION_REQUIRED` without a selection). `onlyPending: false` also resets active accounts. Audited as `student.credentials.issued` for PENDING accounts, `student.password.reset` for others, plus one `student.credentials.bulk_issued`; passwords are never stored or logged |

### Sync ✅ (Phase 5)

| Method | Path                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | /admin/sync               | `{ scope, sourceId?, generationId?, termId?, termNumber?, previewId?, releaseAfterSync? }` with scope `SOURCE`, `TERM`, `GENERATION` or `ALL` → 202 `{ jobId }`. `termNumber` is 1–5. TERM needs `generationId` and `termId` and starts that term's workbook as a SOURCE job: 422 `TERM_NOT_IN_GENERATION`, `NO_WORKBOOK_FOR_TERM`. ALL accepts `termNumber` to limit the run to that term of every active generation. SOURCE: 409 `SYNC_IN_PROGRESS` (with the active `jobId`), `SOURCE_DISABLED`, `GENERATION_ARCHIVED`; 422 `NO_CONFIRMED_TABS`, `PREVIEW_REQUIRED`, `PREVIEW_STALE` (pending sheets, or an unusable `previewId`). Only a job with a confirmed preview archives subjects (D38). GENERATION/ALL: a parent job with one child job per active source that has a confirmed tab (pending sheets are skipped); busy sources are skipped and reported as `SOURCE_BUSY` warnings on the parent; 409 if every source is busy, 422 `NO_SOURCES`. 503 `QUEUE_UNAVAILABLE` if Redis is down (the job is recorded as FAILED, `ENQUEUE_FAILED`). `releaseAfterSync` (default false; children of a GENERATION/ALL job inherit it, a retry does not): once a source job ends `SUCCEEDED` or `SUCCEEDED_WITH_ERRORS`, its term is released, audited as `source.released` with `syncJobId` (decisions.md R4); if that fails the job gets a `RELEASE_FAILED` warning. Rate limit: 10/min per admin |
| GET    | /admin/sync               | paginated, newest first; filters `status`, `scope`, `generationId`, `sourceId`; `includeChildren=true` also lists per-source child jobs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| GET    | /admin/sync/:jobId        | `{ id, scope, termNumber, status, phase, progress { current, total }, counts, errorCount, warningCount, failureCode, failureMessage, source, generation, requestedBy, parentId, retryOfId, releaseAfterSync, queuedAt, startedAt, finishedAt, children[] }`. Poll this endpoint while the job is QUEUED or RUNNING                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| GET    | /admin/sync/targets       | active generations with their terms, for the sync form                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| GET    | /admin/sync/plan          | `scope` (`TERM`, `GENERATION`, `ALL`), `generationId`, `termId`, `termNumber` as for `POST /admin/sync` → the workbooks that sync would read, each as in `GET /admin/sources/release`. For the Sync Center confirmation. Changes nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| GET    | /admin/sync/:jobId/errors | paginated issues `{ severity, code, message, sheetTab, rowNumber, columnKey, studentCode, courseKey, criterionKey, rawValue, source }` plus `tabs[]` and `notListed`, the count past the 20,000 stored per job. A parent job returns its own rows and all its children's, read at query time; `source` is null for a job-level row. Filters `severity`, `code`, `sheetTab`, `sourceId`. Codes: docs/google-sheets-template.md                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| POST   | /admin/sync/:jobId/retry  | only `FAILED` / `SUCCEEDED_WITH_ERRORS` → 202 `{ jobId }` of a new job with the same target and `retryOfId`. 409 `JOB_NOT_RETRYABLE`. Shares the limit of 10/min per admin with `POST /admin/sync`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Job statuses: `QUEUED` → `RUNNING` (phases `FETCH`, `APPLY`, `WAITING_RETRY` during backoff, `DONE` at the end) → `SUCCEEDED` (warnings at most) / `SUCCEEDED_WITH_ERRORS` (some rows, cells or courses rejected; everything else applied) / `FAILED` (no course applied; `failureMessage` says so if a worker failure left some subjects saved) / `CANCELLED` (no API sets this). Failure codes: `SHEET_NOT_SHARED`, `SHEET_NOT_FOUND`, `GOOGLE_NOT_CONFIGURED`, `GOOGLE_UNAVAILABLE`, `RATE_LIMITED` (after 3 attempts), `META_MISSING` / `WORKBOOK_MISMATCH` (the workbook's `_meta` is missing or names another generation or term; `failureMessage` is the issue's message, nothing was written), `TEMPLATE_INVALID` (other file-level errors; also on jobs from before 2026-11-13 whose issue was `TERM_MISMATCH`), `SOURCE_DISABLED`, `GENERATION_ARCHIVED`, `APPLY_FAILED`, `ENQUEUE_FAILED`, `WORKER_LOST`, `WORKER_ERROR`, `ALL_SOURCES_FAILED` (parent), `SHEET_CHANGE_REJECTED`, `REMOVAL_REJECTED`, `REMOVALS_CHANGED`, `PREVIEW_REQUIRED`, `PREVIEW_STALE`, `INVALID_JOB`, `GOOGLE_AUTH_FAILED`.

`counts`: `students`, `offerings` (`created`/`updated`/`unchanged`/`rejected`/`failed`), `criteria`, `schemes` (`published`/`unchanged`; `drafted` and `skipped` are always 0), `enrollments` (`created`/`unchanged`/`missingInSource`/`commentsUpdated`), `scores` (`created`/`updated`/`unchanged`/`rejected`/`clearedInSource`).

Apply-time issue codes: `STUDENT_IN_OTHER_GENERATION`, `STUDENT_ID_CONFLICT`, `OFFERING_NOT_FOUND`, `APPLY_FAILED` (errors); `MARK_CLEARED_IN_SOURCE`, `ENROLLMENT_MISSING_IN_SOURCE`, `CRITERION_REMOVED_IN_SOURCE`, `SOURCE_BUSY` (warnings).

### Group chat notices

Telegram group per generation (docs/plan-group-chat-notifications.md). Admin only; the API never
talks to Telegram (the worker does). `botConfigured` = `TELEGRAM_BOT_USERNAME` is set. A group is
**active** when the bot is configured and the link is LINKED, verified (a test message succeeded)
and enabled. The chat id is never returned.

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET    | /admin/generations/:id/chat | `GroupChatView`: `{ botConfigured, botUsername, link: null \| { status: LINKED\|BROKEN, brokenReason, enabled, verifiedAt, linkedAt, lastSentAt, lastErrorCode, lastErrorAt }, pendingCode: null \| { expiresAt }, active, resultsUrl, lastTest: null \| { status, reason, createdAt } }`. `resultsUrl` = `WEB_ORIGIN/student/results`, the link every notice ends with |
| POST   | /admin/generations/:id/chat/link-code | → 200 `{ code, command, expiresAt }`: a one-time code (10 characters, valid 10 minutes), `command` = `/link@<bot> <code>`. Shown once; stored as a SHA-256 hash; earlier unused codes are revoked (two requests at once leave one valid code: per-generation transaction lock). Audit `group_chat.code_created` (no code). 422 `BOT_NOT_CONFIGURED`, 409 `GENERATION_ARCHIVED` |
| DELETE | /admin/generations/:id/chat | → 200 `GroupChatView`. Removes the link and revokes the generation's unused codes, in one transaction (notices and codes stay as history). Audit `group_chat.unlinked` (with `revokedCodes`) when a link existed |
| PUT    | /admin/generations/:id/chat | `{ enabled }` → 200 `GroupChatView`. Audit `group_chat.enabled` / `group_chat.disabled` on change. 422 `GROUP_NOT_LINKED`; turning on: 422 `GROUP_NOT_VERIFIED` unless LINKED and verified, 409 `GENERATION_ARCHIVED`. Turning off always works, also for an archived generation |
| POST   | /admin/generations/:id/chat/test | → 202 `{ notificationId }`: queues a test message; success sets `verifiedAt`. Audit `group_chat.test_requested`. 422 `BOT_NOT_CONFIGURED`, 422 `GROUP_NOT_LINKED` (no link or BROKEN) |
| GET    | /admin/generations/:id/chat/notifications | `?page=1` → `{ items: [{ id, kind, status, reason, termNumber, createdAt, sentAt }], page, pageSize: 5, total }`, newest first |
| POST   | /admin/terms/:id/notice | → 202 `{ notificationId, kind }`. `kind` = `TERM_UPDATED` when a release notice for the term was sent, else `TERM_RELEASED`. Audit `term.notice_requested`. 422 `TERM_NOT_FULLY_RELEASED`, 422 `GROUP_NOT_ACTIVE`, 409 `NOTICE_TOO_SOON` with `error.retryAt` (ISO time). Decided under a per-term transaction lock |

Guard: at most one release or update notice per term per hour; PENDING, SENDING and SENT rows count,
FAILED and SKIPPED do not. A release with `notifyGroup: true` inserts a `TERM_RELEASED` row in the
release transaction only when it makes the term RELEASED from another state, the group is active
and the guard allows it; the job is enqueued after commit (a failed enqueue is left to the worker
sweep). `GET /admin/generations/:id` adds `groupActive` and, per term, `notice: { lastAt, lastKind,
nextAllowedAt, releaseNoticeSent }`.

### Audit & dashboard

| Method | Path              | Description                                                                                                                                                                                                                                    |
| ------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | /admin/audit-logs | ✅ paginated; filters `action` (exact, or a prefix ending in `.`), `actorUserId`, `entityType`, `entityId`, `from`, `to`. Each row has `actorUserId` and `actor`; `actor` is null when that account was deleted                                |
| GET    | /admin/dashboard  | ✅ `{ generations { active, archived }, students { total, pending, active, disabled }, sources { active, disabled }, offerings { total, visible, withoutPublishedScheme }, jobs { active, failedRecently, failedWindowDays }, recentJobs[5] }` |

`source.connect.blocked`: a sheet refused at `POST /admin/terms/:id/sources` (`route: connect`),
`/sources/check` (`check`) or `/sources/change` (`change`) because of `_meta` (`META_MISSING` or
`WORKBOOK_MISMATCH`). Written although the request fails. `entityType` `term`, `entityId` the term,
actor the admin, metadata `{ route, generationCode, termNumber, found { generationCode, term },
code, spreadsheetId }`: the selected generation and term, and `_meta`'s values as written (trimmed;
null when missing; cut to 100 characters + "…"). No URL, names or secrets. At most one entry per
request. A `change` or `connect` is not recorded when the same admin's latest identical entry (term,
spreadsheet, code and found values) is a `check` from the last 10 minutes
(`CONNECT_BLOCKED_DEDUP_MS`), so `check` then `change` records once; repeated `check`, `change` or
`connect` requests each record. Two exactly simultaneous identical requests may both record (no
lock). Other refusals (bad link, roster tab missing, not shared) are not audited.

### Subject monitoring

Read-only reporting of how each subject is going (decisions.md, Subject monitoring). Admin only
(401 without a session, 403 for students), never cached, not audited. Response types:
`packages/shared/src/monitoring.ts`. Every result is computed by the same code as the results
views (`apps/api/src/results/course-view.ts`); the level of a result comes from its band's
`level` (`levelFor`). Page 1 and page 2 count through one function
(`apps/api/src/monitoring/subject-students.service.ts`), so a subject's counts agree on both.

| Method | Path                                                       | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------ | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | /admin/monitoring/generations                              | `{ data: [{ id, code, name, status, terms: [{ id, number, name, subjects, releaseState, lastSyncedAt }] }] }`, newest first, archived generations included with `status` ARCHIVED. `subjects` counts ACTIVE subjects; `releaseState` RELEASED, HIDDEN, PARTLY_RELEASED or EMPTY; `lastSyncedAt` from the term's active sheet                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| GET    | /admin/monitoring/terms/:generationId/:termNumber/subjects | Page 1. `termNumber` 1–5. Query `includeArchived` (default false: ARCHIVED subjects hidden), `sort` `name` (default: title, then course code) or `fail` (most FAIL first, then name) → `{ generation, term { id, number, name, releaseState, programs }, gradeScale { usable, levels [{ level, letters }] }, lastSync, subjects: [{ subjectId, offeringId, courseCode, title, audience { kind, programs }, visibility, archived, archivedAt, configured, students, complete, needsReview, levels { VERY_GOOD, GOOD, FAIR, FAIL, INCOMPLETE }, passRate }] }`. Counts are for all programs. 404 `NOT_FOUND` for no such term                                                                                                                                                  |
| GET    | /admin/monitoring/subjects/summary                         | Page 2 header. Query `generationId`, `termNumber`, `subjectId` (the course id), `program?` (code), `className?`, `includeArchived?` → `{ generation, term, subject, filters { programFilter, programs, classes [{ id, name, programCode }] }, gradeScale, criteria [{ criterionId, key, name, order, maxMark, weight }], stats { students, complete, incomplete, needsReview, levels [{ level, count, percent }] \| null, averageTotal, highestTotal, lowestTotal, passRate }, notes { termUndeterminedProgram, pendingProgramSwitch, withdrawn, withdrawnByProgramSwitch, missingFromSheet }, lastSync }`                                                                                                                                                                   |
| GET    | /admin/monitoring/subjects/students                        | Page 2 table. The summary's query plus `level?` (VERY_GOOD, GOOD, FAIR, FAIL, INCOMPLETE), `search?` (student ID or name, case-insensitive, at most 100 characters), `sort` (`studentCode` default, `name`, `program`, `class`, `total`, `grade`, `level`, or `criterion:<criterionId>` of this subject's scheme), `order` `asc` (default) or `desc`, `page` (≥ 1), `pageSize` (default 25, at most 100) → `{ data: [{ studentId, studentCode, fullName, program, className, marks { criterionId: { status, mark } \| null }, status, finalScore, finalGrade, level, teacherComment, flags { withdrawn, withdrawnByProgramSwitch, presentInSource, needsReview } }], meta { page, pageSize, total }, criteria }`. Empty values sort last in either order; ties by student ID |

Errors of both page 2 routes: 400 `VALIDATION_FAILED` (ids not UUIDs, `termNumber` outside 1–5,
unknown `level`, `sort` or `order`, `pageSize` over 100, `search` over 100 characters or with a
NUL); 404 `NOT_FOUND` (no such term), `SUBJECT_NOT_IN_TERM` (the course is not offered in that
generation and term); 422 `PROGRAM_NOT_OFFERED` (the subject is not offered to `program`),
`CLASS_NOT_IN_TERM` (not in the term's class list), `CLASS_NOT_IN_PROGRAM` (the class belongs to
another program than `program`), `UNKNOWN_CRITERION` (a `criterion:` sort of another scheme).

Rules:

- **Who is counted.** `students`, `levels` and every statistic count ENROLLED enrollments only.
  Withdrawn ones (any reason) are listed in the table with `flags.withdrawn` (and
  `withdrawnByProgramSwitch` when `endedReason` is PROGRAM_SWITCH) and counted only in
  `notes.withdrawn` and `notes.withdrawnByProgramSwitch`. With a `level` filter the table leaves
  withdrawn rows out, so its `total` equals the summary's count for that level. An ENROLLED
  student no longer in the sheet is counted and flagged (`presentInSource` false,
  `notes.missingFromSheet`).
- **Levels.** COMPLETE results take their band's level. INCOMPLETE, NEEDS_REVIEW and
  NOT_CONFIGURED results are INCOMPLETE (never FAIL); NEEDS_REVIEW and NOT_CONFIGURED are also
  counted in `needsReview` and flagged `flags.needsReview`.
- **Statistics.** `averageTotal` (of exact final scores), `highestTotal`, `lowestTotal` (2
  decimals) and `passRate` (percent of COMPLETE results whose band `is_pass`, 1 decimal) use
  COMPLETE results only; null when there is none. `stats.levels[].percent` is of `students`, 1
  decimal.
- **No usable scale** (not confirmed, or bands not usable): `gradeScale.usable` false, `levels`
  empty, `finalGrade` and graded `level` null, graded level counts 0, `stats.levels` and
  `passRate` null. Totals are still shown.
- **Filters.** `program` and `className` use each student's program and class for that term
  (`student_terms`); without them every student of the subject is shown. `filters.programFilter`
  is false when the term has one program (Term 1). `filters.programs` lists the programs the
  subject is offered to (a shared subject: every program of the term); `filters.classes` is the
  term's class list, every class when no program is selected, else that program's.
- **Archived subjects.** Page 1 hides ARCHIVED subjects unless `includeArchived=true`. Page 2
  returns an archived subject's data, with `subject.archived` true, whatever `includeArchived` is.
- **Notes.** `termUndeterminedProgram`: distinct students (by student ID) with an open
  `student_term_issues` row of the term of kind UNDETERMINED_PROGRAM, UNKNOWN_CLASS,
  PROGRAM_CONFLICT or DUPLICATE_IN_ROSTER (term level, not per subject). `pendingProgramSwitch`: open PROGRAM_SWITCH issues of the students listed.
- **Last sync.** `lastSync` is the term's ACTIVE sheet: `lastSyncedAt` from the sheet, and
  `jobId`, `jobStatus`, `errorCount`, `warningCount` of its most recent sync job (which may be
  running or failed); null when the term has no active sheet.
- **Marks.** `marks` has a key for every criterion of the published scheme; null is not entered
  (an erased, CLEARED mark too), never zero. `teacherComment` is plain text.
- **Queries.** A fixed number per request, whatever the number of students: generations 1,
  page 1 4 (for every subject of the term together), summary 5, students 4.

## 5. Health

| Method | Path          | Description                                   |
| ------ | ------------- | --------------------------------------------- |
| GET    | /health       | liveness: `{ status: "ok" }`                  |
| GET    | /health/ready | PostgreSQL + Redis checks; 503 when any fails |
