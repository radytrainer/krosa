# Krosa (SSRS) ↔ Student Follow-up: integration contract (v1)

Status: draft v1, 2026-12-10. The Follow-up system is not built yet; this document is the contract
both sides build to. The machine-readable version is [follow-up-api.yaml](follow-up-api.yaml)
(OpenAPI 3.1). Decisions: `docs/decisions.md` FU1–FU20.

Two directions:

- **Part A — Follow-up calls SSRS.** A bot account signs in and reads students: search, one
  student with released marks, and a sync of students' basic information.
- **Part B — SSRS calls Follow-up.** When an admin releases a term's scores, SSRS posts every
  ACTIVE student who failed at least one subject of that term.

Both systems are reached only through their public HTTPS address. All examples use invented data.

---

## Part A — SSRS API for the Follow-up system

Base URL: `https://<ssrs-domain>/api/v1/integration`. JSON only, UTF-8. Times are ISO 8601 in UTC
with milliseconds (`2027-03-01T08:15:30.123Z`).

### A1. Bot account

An SSRS administrator creates the bot account on the server (`create-bot`) and hands its username
and password to the Follow-up team through a secure channel. The bot account:

- can call only the routes in this document;
- cannot sign in to the SSRS website (the normal login refuses it);
- has no password expiry and no forced password change. When SSRS rotates the password, every
  token is revoked and the Follow-up side must sign in with the new password.

### A2. Sign in and tokens

```
POST /api/v1/integration/auth/login
Content-Type: application/json

{ "username": "followup", "password": "<the bot password>" }
```

`200 OK`

```json
{
  "token": "ssrsb_3q2-7wEXAMPLEonlyNOTarealTOKEN0123456789ab",
  "tokenType": "Bearer",
  "expiresAt": "2027-06-01T08:15:30.123Z"
}
```

- The token lasts exactly **90 days** from sign-in. It is opaque: do not parse it. SSRS stores only
  a hash and cannot show it again, so keep it in your secret store.
- Send it on every call: `Authorization: Bearer <token>`. Cookies are ignored on these routes.
- **At most 2 valid tokens per bot.** Signing in again gives a new token and keeps the previous
  one; signing in a third time revokes the **oldest**. So a second instance or a re-login never
  breaks a running one, but do not sign in on every call.
- **When to sign in again:** before `expiresAt` (we suggest when less than 7 days remain), or when
  any call returns `401`. After a `401`, sign in once and retry the call once; if it fails again,
  stop and alert (the password was probably rotated or the bot disabled).

Errors: `400 VALIDATION_FAILED` (missing fields), `401 INVALID_CREDENTIALS` (wrong username or
password, disabled bot — always the same answer), `429 RATE_LIMITED` (see A8),
`503 SERVICE_UNAVAILABLE` with `Retry-After` (SSRS cannot check its sign-in limits right now; sign-in
is refused rather than left unprotected — wait and retry; tokens you already hold keep working).

### A3. The student object

Returned by search (A4) and get-one (A5):

```json
{
  "studentId": "PNC2027-014",
  "fullName": "Dara Sok",
  "firstName": "Dara",
  "lastName": "Sok",
  "gender": "FEMALE",
  "generationCode": "GEN2027",
  "currentTerm": { "number": 2 },
  "class": "WEB 2027 A",
  "program": { "code": "WEB", "name": "Web Development" }
}
```

- `studentId`: the business student ID, upper case. **The key to use on your side.**
- `firstName`, `lastName`: may be `null` (older imports have only the full name). Names may be
  Khmer script.
- `gender`: `FEMALE`, `MALE`, `OTHER` or `UNSPECIFIED`.
- `currentTerm`, `class`, `program`: the student's latest term enrollment; `null` when the
  student has none yet.

The sync object (A6, A7) adds:

```json
{ "studyStatus": "ACTIVE", "updatedAt": "2027-03-01T08:15:30.123Z" }
```

- `studyStatus`: `ACTIVE`, `WITHDRAWN` or `DROPPED_OUT`.
- `updatedAt`: changes whenever any returned field changes (name, gender, study status, current
  term, class, program). A change to a program's display name alone does not change it.

No route ever returns teacher comments. Only A5 returns marks, and only released ones.

### A4. Search students (for a dropdown)

```
GET /api/v1/integration/generations/{generationCode}/students?q=dara&limit=20
```

- `q` (required): 2–100 characters, part of a student ID or of the full name. Case-insensitive;
  Khmer works.
- `limit` (optional): 1–20, default 20.
- Only **ACTIVE** students of that generation. Ordered: exact student ID first, then by student ID.

`200 OK`

```json
{ "students": [{ "studentId": "PNC2027-014", "fullName": "Dara Sok", "...": "the A3 fields" }] }
```

Errors: `400 VALIDATION_FAILED` (`q` shorter than 2, `limit` out of range), `401`,
`404 GENERATION_NOT_FOUND`, `429`.

### A5. Get one student with released marks (adding a student by hand)

```
GET /api/v1/integration/students/{studentId}
```

`200 OK`: the A3 fields plus `terms`:

```json
{
  "studentId": "PNC2027-014",
  "fullName": "Dara Sok",
  "firstName": "Dara",
  "lastName": "Sok",
  "gender": "FEMALE",
  "generationCode": "GEN2027",
  "currentTerm": { "number": 2 },
  "class": "WEB 2027 A",
  "program": { "code": "WEB", "name": "Web Development" },
  "terms": [
    {
      "termNumber": 1,
      "subjects": [
        {
          "subjectCode": "ENG1",
          "subjectName": "English 1",
          "status": "COMPLETE",
          "finalScore": "72.50",
          "grade": "B"
        },
        {
          "subjectCode": "ALG1",
          "subjectName": "Algorithms 1",
          "status": "COMPLETE",
          "finalScore": "41.00",
          "grade": "E"
        },
        {
          "subjectCode": "PRJ1",
          "subjectName": "Project 1",
          "status": "INCOMPLETE",
          "finalScore": null,
          "grade": null
        }
      ]
    }
  ]
}
```

- Only **released** subjects (the same marks the student sees in SSRS). Subjects not yet
  released, and subjects the student no longer takes, are not listed. A term with nothing released
  is not listed.
- `status`: `COMPLETE` (every mark entered) or `INCOMPLETE`. `finalScore` (a decimal as a string,
  2 places) and `grade` are `null` unless `COMPLETE`. `grade` is `null` when the generation has no
  grade scale. Grade `E` is a fail.
- Only **ACTIVE** students; any other status, or an unknown ID, returns `404 STUDENT_NOT_FOUND`.

### A6. Sync a generation's students (basic information, no marks)

```
GET /api/v1/integration/generations/{generationCode}/students/sync?updatedSince=&cursor=&limit=200
```

- `updatedSince` (optional): an ISO time. Without it: the whole generation. With it: only students
  whose `updatedAt` is later.
- `cursor` (optional): `nextCursor` from the previous page. Keep the same `updatedSince` while
  paging; a cursor from another generation or another `updatedSince` returns `400 INVALID_CURSOR`.
- `limit` (optional): 1–200, default 200.
- **All study statuses**, so you see students who left.

`200 OK`

```json
{
  "students": [
    {
      "studentId": "PNC2027-014",
      "fullName": "Dara Sok",
      "firstName": "Dara",
      "lastName": "Sok",
      "gender": "FEMALE",
      "generationCode": "GEN2027",
      "currentTerm": { "number": 2 },
      "class": "WEB 2027 A",
      "program": { "code": "WEB", "name": "Web Development" },
      "studyStatus": "WITHDRAWN",
      "updatedAt": "2027-03-01T08:15:30.123Z"
    }
  ],
  "deleted": [{ "studentId": "PNC2027-099", "deletedAt": "2027-02-20T03:00:00.000Z" }],
  "nextCursor": "eyJ2IjoxLCJ0IjoiMjAyNy0wMy0wMVQwODoxNTozMC4xMjNaIn0.EXAMPLE",
  "syncedAt": "2027-03-01T08:00:00.000Z"
}
```

- Ordered by `updatedAt`, then an internal id. Page with `nextCursor` until it is `null`.
- `deleted`: student accounts deleted after `updatedSince` — or in the last year when there is no
  `updatedSince` — by an admin (created by mistake) or by a sheet replacement. A student who exists
  again is not listed. Returned **on the first page only**; later pages
  return `[]`. Remove these students on your side.
- `syncedAt`: when the last page is reached, store it and send it as `updatedSince` next time. It
  is set a little **before** the moment of the read (15 minutes) so no change can slip between two
  syncs.
- **Generation code changed:** the old code returns `404 GENERATION_NOT_FOUND`; run a full sync
  (no `updatedSince`) under the new code and replace the stored code on your side.

> **Your side must upsert by `studentId`, never insert.** Incremental syncs overlap on purpose,
> and a student changed while you are paging comes again on a later page with the newer data. So
> the same student can arrive more than once. Insert-or-update by `studentId`; when the same
> student arrives twice, keep the one with the later `updatedAt`. If a `studentId` is both in
> `deleted` and in `students`, the account was re-created: keep it if its `updatedAt` is later
> than `deletedAt`.

**A deleted generation returns `410 Gone`.** When an admin deleted the whole (archived) generation
in the last year:

```json
{
  "error": {
    "code": "GENERATION_DELETED",
    "message": "This generation was deleted.",
    "generationCode": "GEN2024",
    "deletedAt": "2027-01-15T02:00:00.000Z"
  }
}
```

Remove every student of that generation on your side and stop syncing it. A code that never
existed, whose deletion is more than a year old, or a generation deleted while it had no students,
returns `404 GENERATION_NOT_FOUND`.

Errors: `400 VALIDATION_FAILED` / `INVALID_CURSOR`, `401`, `404 GENERATION_NOT_FOUND`,
`410 GENERATION_DELETED`, `429`.

### A7. Sync one student (basic information, no marks)

```
GET /api/v1/integration/students/{studentId}/sync
```

`200 OK`: one sync object (A6 fields), **any** study status.

A student whose account was deleted in the last year (by an admin or a sheet replacement) returns
`410 Gone`:

```json
{
  "error": {
    "code": "STUDENT_DELETED",
    "message": "This student was deleted.",
    "studentId": "PNC2027-099",
    "deletedAt": "2027-02-20T03:00:00.000Z"
  }
}
```

An ID that never existed, or deleted more than a year ago: `404 STUDENT_NOT_FOUND`.

### A8. Limits

| What                                    | Limit                                                                                | On excess                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------- |
| Calls per bot (all routes except login) | 120 per minute                                                                       | `429 RATE_LIMITED` + `Retry-After` (seconds) |
| Bot sign-in, per address                | 10 per minute                                                                        | `429` + `Retry-After`                        |
| Bot sign-in, per username and address   | 5 per minute                                                                         | `429` + `Retry-After`                        |
| Wrong passwords from one address        | 5 in a row lock that username from that address for 1 minute, doubling to at most 15 | `429` + `Retry-After`                        |
| Search results                          | 20                                                                                   | —                                            |
| Sync page                               | 200                                                                                  | —                                            |

On `429`, wait `Retry-After` seconds before calling again.

### A9. Errors

Every error uses the SSRS envelope:

```json
{ "error": { "code": "STUDENT_NOT_FOUND", "message": "Student not found.", "requestId": "4f1c…" } }
```

| Status | Codes                                                     | What to do                                                             |
| ------ | --------------------------------------------------------- | ---------------------------------------------------------------------- |
| 400    | `VALIDATION_FAILED`, `INVALID_CURSOR`                     | Fix the request (restart paging without a cursor for `INVALID_CURSOR`) |
| 401    | `UNAUTHENTICATED`, `TOKEN_EXPIRED`, `INVALID_CREDENTIALS` | Sign in again once, retry once; then alert                             |
| 404    | `GENERATION_NOT_FOUND`, `STUDENT_NOT_FOUND`               | Not there (or not ACTIVE, for A4/A5)                                   |
| 410    | `GENERATION_DELETED`, `STUDENT_DELETED`                   | Remove it on your side                                                 |
| 429    | `RATE_LIMITED`                                            | Wait `Retry-After` seconds                                             |
| 503    | `SERVICE_UNAVAILABLE` (sign-in only)                      | Wait `Retry-After` seconds, then sign in again                         |
| 5xx    | —                                                         | Retry later with backoff                                               |

Quote `requestId` when reporting a problem.

### A10. How to sync

1. **First time:** call A6 for the generation with no `updatedSince`, following `nextCursor` until
   it is `null`. Upsert every student by `studentId`; remove those in `deleted`. Store `syncedAt`.
2. **Then, on a schedule** (for example every hour): call A6 with `updatedSince` = the stored
   `syncedAt`, page to the end, upsert, remove the deleted, store the new `syncedAt`.
3. **Sync one (A7)** when you need one student now — a counsellor opens a record, or you receive a
   Part B post for a student you do not have yet. It does not replace the scheduled sync.
4. **Search (A4) and get-one (A5)** are for people using your screens, not for syncing.
5. On `410 GENERATION_DELETED`, remove the generation's students and stop syncing it.

---

## Part B — what the Follow-up system must provide

SSRS's worker (never a browser) calls two endpoints on the Follow-up system. SSRS is configured
with `FOLLOWUP_BASE_URL` (HTTPS), `FOLLOWUP_USERNAME` and `FOLLOWUP_PASSWORD`; the Follow-up team
creates that account on their side and gives the values to the SSRS administrator through a secure
channel.

### B1. Their sign-in endpoint

```
POST {FOLLOWUP_BASE_URL}/api/ssrs/auth/login
Content-Type: application/json

{ "username": "ssrs", "password": "<password>" }
```

Expected `200 OK`:

```json
{ "token": "<opaque token>", "expiresAt": "2027-03-01T09:15:30.000Z" }
```

- `token` (required): sent back as `Authorization: Bearer <token>`.
- `expiresAt` (strongly recommended, ISO time): SSRS keeps the token until 60 seconds before it. Without
  `expiresAt`, SSRS keeps it for 10 minutes.
- Wrong credentials: `401`. SSRS then stops sending and marks the posts failed until the
  configuration is fixed (it retries later; see B4).

### B2. Their post endpoint

```
POST {FOLLOWUP_BASE_URL}/api/ssrs/failing-students
Authorization: Bearer <token>
Idempotency-Key: 0193f6c2-7d4e-7b1a-9c3e-1f2a3b4c5d6e.PNC2027-014
Content-Type: application/json
```

```json
{
  "idempotencyKey": "0193f6c2-7d4e-7b1a-9c3e-1f2a3b4c5d6e.PNC2027-014",
  "event": "term.released.failures",
  "releasedAt": "2027-03-05T02:30:00.000Z",
  "sentAt": "2027-03-05T02:30:04.512Z",
  "generationCode": "GEN2027",
  "termNumber": 1,
  "student": {
    "studentId": "PNC2027-014",
    "fullName": "Dara Sok",
    "firstName": "Dara",
    "lastName": "Sok",
    "gender": "FEMALE",
    "generationCode": "GEN2027",
    "currentTerm": { "number": 2 },
    "class": "WEB 2027 A",
    "program": { "code": "WEB", "name": "Web Development" }
  },
  "failedSubjects": [
    { "subjectCode": "ALG1", "subjectName": "Algorithms 1", "finalScore": "41.00", "grade": "E" },
    { "subjectCode": "MTH1", "subjectName": "Mathematics 1", "finalScore": "38.25", "grade": "E" }
  ]
}
```

- **When:** each time an SSRS admin releases a term's scores — the term button, the per-sheet
  release, or "release after sync". Not on sync, not when scores are hidden, not when a mark is
  corrected later.
- **Who:** every **ACTIVE** student with at least one failed subject in that term: a released
  subject with a complete score and grade `E`. One post per student, listing **all** their failed
  subjects in that term.
- **Again and again:** releasing the same term again posts again (with a new key). Deciding what to
  do with a student you already have is your side's job.
- **`idempotencyKey`** (also in the header, at most 128 characters): unique per (release action,
  student). SSRS reuses it on every retry of the same post. **Store it and treat a repeated key as
  already received**, so a retry is never counted twice.
- `student` has the A3 fields, as they are when the post is sent. `failedSubjects` are the scores
  as they were at release.
- **Checked again before sending:** a subject hidden again (or no longer taken) before the post is
  sent is left out, and the post is not sent at all when no failed subject is still released or the
  student is no longer ACTIVE. So a release undone quickly sends nothing.

### B3. Responses SSRS expects

| Their response                                                   | SSRS treats it as | SSRS does                                                |
| ---------------------------------------------------------------- | ----------------- | -------------------------------------------------------- |
| Any `2xx`                                                        | Success           | Marks the post sent                                      |
| `409` (key already received)                                     | Success           | Marks the post sent                                      |
| `401`                                                            | Token not valid   | Signs in again (B1) once, then retries the post once     |
| `408`, `425`, `429`, any `5xx`, timeout (10 s), connection error | Try again later   | Retries with backoff; honours `Retry-After` up to 1 hour |
| Any other `4xx` (`400`, `403`, `404`, `413`, `422`, …)           | Permanent failure | Stops retrying that post and records it                  |

The response body is not read (keep it small). Do not redirect: SSRS does not follow redirects.

### B4. Retries and failures

- Up to 8 attempts per post, about 1, 2, 5, 15, 30 minutes and 1, 2 hours apart (about 4 hours in
  all). After the last attempt the post is dead-lettered: kept in SSRS with its error, not retried.
- Your system being down never affects SSRS: releases always succeed, posts wait in SSRS's queue.
- SSRS records, per release, how many posts were sent, failed and dead-lettered — never names.

### B5. Security

- HTTPS only; SSRS refuses a non-HTTPS `FOLLOWUP_BASE_URL` outside development.
- SSRS never logs the password, your token or student names.
- Keep tokens short-lived on your side (hours, not months); SSRS signs in again when needed.
