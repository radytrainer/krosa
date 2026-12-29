# Krosa (SSRS) ↔ Student Follow-up: integration contract (v1)

> **Archived 2026-12-29.** Follow-up is now part of SSRS, so no outside system uses this contract. SITS
> uses [../integration/sits-student-sync.md](../integration/sits-student-sync.md). Kept because the code of
> Part B and of A4 still exists, switched off, and its comments point here.

Status: draft v1, revised 2026-12-11. The Follow-up system is not built yet; this document is the
contract both sides build to. The machine-readable version is [follow-up-api.yaml](follow-up-api.yaml)
(OpenAPI 3.1). Decisions: [decisions.md](../decisions.md) FU1–FU14.

Two directions:

- **Part A — Follow-up calls SSRS.** With an API key, it reads students: search, one student with
  released marks, and the list of a generation's students.
- **Part B — SSRS calls Follow-up.** When an admin releases a term's scores, SSRS posts every
  ACTIVE student who failed at least one subject of that term.

SSRS's job is to provide student records and to say who failed. **What to do with them is the
Follow-up system's decision**: whether a student is new or already known, whether a post is a
repeat, and how to store them. SSRS keeps no record of what the Follow-up system has.

Both systems are reached only through their public HTTPS address. All examples use invented data.

---

## Part A — SSRS API for the Follow-up system

Base URL: `https://<ssrs-domain>/api/v1/integration`. JSON only, UTF-8. Every route is `GET`.

### A1. API key

An SSRS administrator generates the key on the server (`integration:new-key`) and gives it to the
Follow-up team through a secure channel. SSRS keeps only its SHA-256 hash, in its configuration.

- Send it on every call: `Authorization: Bearer <key>`. Cookies are ignored on these routes.
- The key works only on the routes in this document, and no SSRS website session works on them.
- The key does not expire. **Rotation:** SSRS can accept two keys at once. SSRS adds the new key,
  you switch to it, then SSRS removes the old one; a removed key returns `401`.
- Keep it in your secret store; never put it in a browser or a URL.

### A2. The student object

Returned by every route:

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

- `studentId`: the business student ID, upper case. The key to use on your side.
- `firstName`, `lastName`: may be `null` (older imports have only the full name). Names may be
  Khmer script.
- `gender`: `FEMALE`, `MALE`, `OTHER` or `UNSPECIFIED`.
- `currentTerm`, `class`, `program`: the student's latest term enrollment; `null` when the
  student has none yet.

The sync routes (A5, A6) add `"studyStatus"`: `ACTIVE`, `WITHDRAWN` or `DROPPED_OUT`.

No route ever returns teacher comments. Only A4 returns marks, and only released ones.

### A3. Search students (for a dropdown)

```
GET /api/v1/integration/generations/{generationCode}/students?q=dara&limit=20
```

- `q` (required): 2–100 characters, part of a student ID or of the full name. Case-insensitive;
  Khmer works.
- `limit` (optional): 1–20, default 20.
- Only **ACTIVE** students of that generation. Ordered: exact student ID first, then by student ID.

`200 OK`

```json
{ "students": [{ "studentId": "PNC2027-014", "fullName": "Dara Sok", "...": "the A2 fields" }] }
```

Errors: `400 VALIDATION_FAILED` (`q` shorter than 2, `limit` out of range), `401`,
`404 GENERATION_NOT_FOUND`, `429`.

### A4. Get one student with released marks

> **Off by default** since 2026-12-23. Unless SSRS switches it on
> (`INTEGRATION_STUDENT_RESULTS_ENABLED`), this route answers `404 NOT_FOUND`, whoever the student is.

```
GET /api/v1/integration/students/{studentId}
```

`200 OK`: the A2 fields plus `terms`:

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

### A5. List a generation's students (sync, no marks)

```
GET /api/v1/integration/generations/{generationCode}/students/sync?cursor=&limit=200
```

- Returns **every** student of the generation, all study statuses, ordered by `studentId`.
- `limit` (optional): 1–200, default 200.
- `cursor` (optional): `nextCursor` from the previous page. Page until `nextCursor` is `null`. An
  invalid cursor returns `400 VALIDATION_FAILED`; start again without one.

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
      "studyStatus": "WITHDRAWN"
    }
  ],
  "nextCursor": "UE5DMjAyNy0wMTQ"
}
```

- There is no "changed since" option: each sync returns the whole generation (one generation is a
  few hundred students, so a few pages). It is a snapshot; what you do with it is up to you.
- A student who is in your copy but not in a complete sync is no longer in that generation in
  SSRS (the account was removed, which happens only for accounts created by mistake).
- **Generation code changed:** the old code returns `404 GENERATION_NOT_FOUND`; sync under the
  new code. A deleted generation also returns `404`.

Errors: `400 VALIDATION_FAILED`, `401`, `404 GENERATION_NOT_FOUND`, `429`.

### A6. Sync one student (no marks)

```
GET /api/v1/integration/students/{studentId}/sync
```

`200 OK`: one A5 student object, **any** study status. Unknown ID: `404 STUDENT_NOT_FOUND`.

### A7. Limits

| What                              | Limit                     | On excess                                    |
| --------------------------------- | ------------------------- | -------------------------------------------- |
| Calls per API key                 | 120 per minute            | `429 RATE_LIMITED` + `Retry-After` (seconds) |
| Calls with a missing or wrong key | 10 per minute per address | `429` + `Retry-After`                        |
| Search results                    | 20                        | —                                            |
| Sync page                         | 200                       | —                                            |

On `429`, wait `Retry-After` seconds before calling again.

### A8. Errors

Every error uses the SSRS envelope:

```json
{ "error": { "code": "STUDENT_NOT_FOUND", "message": "Student not found.", "requestId": "4f1c…" } }
```

| Status | Codes                                                    | What to do                                                                                                                             |
| ------ | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `VALIDATION_FAILED`                                      | Fix the request (restart paging without a cursor)                                                                                      |
| 401    | `UNAUTHENTICATED`                                        | The key is missing, wrong or removed: alert                                                                                            |
| 404    | `GENERATION_NOT_FOUND`, `STUDENT_NOT_FOUND`, `NOT_FOUND` | Not there (or not ACTIVE, for A3/A4). `NOT_FOUND` on A4 only: that route is off; on every route: the integration is turned off in SSRS |
| 429    | `RATE_LIMITED`                                           | Wait `Retry-After` seconds                                                                                                             |
| 5xx    | —                                                        | Retry later with backoff                                                                                                               |

Quote `requestId` when reporting a problem.

### A9. Suggested use

1. **Sync (A5)** each generation you follow, on a schedule that suits you (for example daily),
   paging to the end.
2. **Sync one (A6)** when you need one student now, for example when a Part B post names a
   student you do not have yet.
3. **Search (A3) and get-one (A4)** are for people using your screens.

---

## Part B — what the Follow-up system must provide

> **Off by default** since 2026-12-23. SSRS sends nothing unless `FOLLOWUP_POSTS_ENABLED` is on.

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
- `expiresAt` (recommended, ISO time): SSRS keeps the token until 60 seconds before it. Without
  `expiresAt`, SSRS keeps it for 10 minutes.
- Wrong credentials: `401`. The post is retried later (B4).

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
  subject with a complete score and a failing grade (`E`). One post per student, listing **all**
  their failed subjects in that term.
- **Repeats are yours to handle.** Releasing the same term again posts again, with a new key. A
  student you already have may be posted again. SSRS does not track what you received.
- **`idempotencyKey`** (also in the header, at most 128 characters): the same on every retry of
  one post, different for each release action. Use it if you want to drop retries you already
  processed; SSRS does not depend on it.
- `student` and `failedSubjects` are read again when the post is sent, so a mark corrected after
  the release is sent with its new score.
- **Checked again before sending:** a subject hidden again, or no longer failed after a
  correction, is left out; the post is not sent when no failed subject is left or the student is
  no longer ACTIVE. So a release undone quickly sends nothing.

### B3. Responses SSRS expects

| Their response                                                   | SSRS treats it as | SSRS does                                                |
| ---------------------------------------------------------------- | ----------------- | -------------------------------------------------------- |
| Any `2xx`                                                        | Success           | Done                                                     |
| `409` (key already received)                                     | Success           | Done                                                     |
| `401`                                                            | Token not valid   | Signs in again (B1) once, then retries the post          |
| `408`, `425`, `429`, any `5xx`, timeout (10 s), connection error | Try again later   | Retries with backoff; honours `Retry-After` up to 1 hour |
| Any other `4xx` (`400`, `403`, `404`, `413`, `422`, …)           | Permanent failure | Stops retrying that post and records the failure         |

The response body is not read (keep it small). Do not redirect: SSRS does not follow redirects.

### B4. Retries and failures

- Up to 8 attempts per post, about 1, 2, 5, 15, 30 minutes and 1, 2 hours apart (about 4 hours in
  all). After that the post is dropped and the failure recorded in SSRS's audit log (student ID,
  term and status code; never names).
- Your system being down never affects SSRS: releases always succeed; posts wait in SSRS's queue.
- If a post could not be sent, the SSRS administrator can send the term again
  (`followup:resend`). You will then receive posts with new keys.

### B5. Security

- HTTPS only; SSRS refuses a non-HTTPS `FOLLOWUP_BASE_URL` outside development and test.
- SSRS never logs the password, your token, its API key or student names.
- Keep tokens short-lived on your side (hours, not months); SSRS signs in again when needed.

---

## Operating Part B (from the runbook)

When an admin releases a term, the worker posts each ACTIVE student who failed a subject to the
Follow-up system (Part B above, decisions.md FU11–FU14). Settings in
`/etc/ssrs/app.env`: `FOLLOWUP_POSTS_ENABLED` (**off unless `true`**, FU15), `FOLLOWUP_BASE_URL` (https), `FOLLOWUP_USERNAME`, `FOLLOWUP_PASSWORD`. Nothing
is stored in the database; posts are jobs in Redis (queue `followup`).

- **Turn off:** set `FOLLOWUP_POSTS_ENABLED=false` (or remove it), then
  `sudo systemctl restart ssrs-api ssrs-worker`. Each logs one line, for example "Follow-up posts
  are off: FOLLOWUP_POSTS_ENABLED is not true". Releases work as before and queue nothing.
- **Queued posts stay.** Posts waiting or being retried when it is turned off are kept in Redis and
  sent when it is turned on again (still-failing students only, with the scores of that moment).
- **Turn on:** set `FOLLOWUP_POSTS_ENABLED=true` and the other three (https URL), then `sudo systemctl restart ssrs-api ssrs-worker`.
  Releases made while it was off are not sent; resend them if needed (below).
- **Resend a term** (it was released while Part B was off, a release could not be queued, or posts
  failed): `pnpm --filter @ssrs/api followup:resend -- --generation GEN2027 --term 2`. It
  refuses unless Part B is on and the term has released subjects, prints the target database host
  and name, queues the term once and writes one audit entry (`followup.resend`) to that database.
  Run it with the server's settings loaded, as for `admin:create`. The worker posts every currently
  failing ACTIVE student with new keys; the Follow-up side decides what to do with repeats.
- **Where to look:** the worker log (counts per release, one line per post, ids only); audit
  actions `followup.release.not_queued` (a release could not be queued: resend it),
  `followup.release.failed` (the worker could not work out the term's failing students, for
  example the database was down: resend it) and `followup.post.failed` (a post that failed for
  good: student ID, term, status code). Their token
  is cached in Redis key `ssrs:v1:followup:token`; deleting the key forces a fresh sign-in.
- **Wrong password on their side:** posts retry with backoff for about 4 hours, then fail with an
  audit entry each. Fix the setting, restart, and resend the term.
