# SITS student sync: integration guide

How SITS copies student records from SSRS (the PNC Student Score Record System). This one file is
enough to build the SITS side. The same contract for tools (Postman, code generators, AI agents) is
in [sits-student-sync.yaml](sits-student-sync.yaml) (OpenAPI 3.1).

|              |                                                                                         |
| ------------ | --------------------------------------------------------------------------------------- |
| Status       | Built and tested in SSRS. Not on the beta server yet (2026-12-29)                       |
| Direction    | SITS asks, SSRS answers. SSRS never calls SITS and SITS cannot change anything in SSRS  |
| Data         | Student ID, names, gender, generation, current term, class, program, study status       |
| Not included | Marks, teacher comments, follow-up notes, passwords, email, phone, photo, date of birth |
| Transport    | HTTPS, JSON, UTF-8, `GET` only                                                          |
| Access       | One API key, server to server                                                           |

All names and IDs below are invented.

## 1. How it works

```mermaid
sequenceDiagram
    participant G as Google Sheets
    participant R as SSRS
    participant T as SITS (server)
    G->>R: Staff sync a term's sheet
    Note over R: SSRS holds the student list
    T->>R: GET one page of a generation (API key)
    R-->>T: up to 200 students + nextCursor
    T->>R: GET next page, until nextCursor is null
    Note over T: Save all pages in one transaction
```

SSRS holds the official list, and SITS keeps a copy. To correct a student's details, change them in
the Google Sheet or SSRS, never in the copy.

## 2. Set up

**The SSRS side** (server administrator)

1. Create the key: `pnpm --filter @ssrs/api integration:new-key`. It prints the key and its hash once.
2. Put the **hash** in `INTEGRATION_API_KEY_HASHES` and restart the API
   ([runbook, "Integration API key"](../runbook.md#integration-api-key)).
3. Give the SITS team the **key** through a secure channel, the SSRS address, and the generation codes
   to sync (for example `GEN2027`). No call lists the codes.

**The SITS side**

1. Store three settings on the server: `SSRS_BASE_URL`, `SSRS_API_KEY`, `SSRS_GENERATIONS`.
2. Test the key:

   ```bash
   curl -H "Authorization: Bearer $SSRS_API_KEY" \
     "$SSRS_BASE_URL/api/v1/integration/generations/GEN2027/students/sync?limit=1"
   ```

   One student in the answer: it works. `401`: wrong key. `404 NOT_FOUND`: the integration is off in
   SSRS. `404 GENERATION_NOT_FOUND`: wrong generation code.

3. Build the sync (section 6) and run it on a schedule, for example once a night.

**Keep the key safe.** Use it only from the SITS server. Never put it in a browser, a mobile app, a
URL, Git or a log. It does not expire. If it leaks, tell the SSRS administrator at once.

## 3. The two calls

Base address: `https://<ssrs-domain>/api/v1/integration`. Send `Authorization: Bearer <key>` every time.

| Need                         | Call                                                                 |
| ---------------------------- | -------------------------------------------------------------------- |
| All students of a generation | `GET /generations/{generationCode}/students/sync?limit=200&cursor=…` |
| One student, now             | `GET /students/{studentId}/sync`                                     |

### All students of a generation

- `generationCode`: the code from the SSRS administrator. Capital or small letters both work.
- `limit`: 1 to 200, default 200.
- `cursor`: leave out on the first call, then send the last `nextCursor`. Do not read or build it.
- Returns every student, whatever their study status, ordered by student ID.
- The last page has `"nextCursor": null`.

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
      "studyStatus": "ACTIVE"
    }
  ],
  "nextCursor": "UE5DMjAyNy0wMTQ"
}
```

### One student

Returns one student object as above, without the `students` list. Use it when one record is needed
before the next full sync. An unknown ID answers `404 STUDENT_NOT_FOUND`.

## 4. Fields

| Field            | Type           | Can be null | Meaning                                                   |
| ---------------- | -------------- | ----------- | --------------------------------------------------------- |
| `studentId`      | text, up to 32 | no          | The PNC student ID, upper case. **The key to match on**   |
| `fullName`       | text           | no          | Name as stored in SSRS. May be in Khmer script            |
| `firstName`      | text           | yes         | Null when SSRS only has the full name                     |
| `lastName`       | text           | yes         | Same                                                      |
| `gender`         | text           | no          | `FEMALE`, `MALE`, `OTHER` or `UNSPECIFIED`                |
| `generationCode` | text           | no          | The student's generation                                  |
| `currentTerm`    | object         | yes         | `{ "number": 1 to 5 }`, the student's latest term in SSRS |
| `class`          | text           | yes         | Class in that term                                        |
| `program`        | object         | yes         | `{ "code", "name" }` in that term                         |
| `studyStatus`    | text           | no          | `ACTIVE`, `WITHDRAWN` or `DROPPED_OUT`                    |

`currentTerm`, `class` and `program` are null for a student who has no term yet. Never match students
by name: two students can share one, and names get corrected. Ignore fields you do not know, because
SSRS may add some later.

## 5. Rules for the SITS copy

| What SITS sees                                    | What to do                                                                                    |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| A `studentId` it does not have                    | Create the student                                                                            |
| A known `studentId` with different details        | Update them: name, class, program and term can all change                                     |
| `studyStatus` is `WITHDRAWN` or `DROPPED_OUT`     | Mark the student inactive. Keep the record                                                    |
| `studyStatus` is `ACTIVE` again                   | Mark the student active again                                                                 |
| A student in SITS is missing from a **full** sync | Mark for a person to check. Do not delete automatically                                       |
| Any page fails                                    | Save nothing from this run. Keep the old copy and try again later                             |
| Far fewer students than last time                 | Stop and alert a person before saving                                                         |
| `404 GENERATION_NOT_FOUND` for a code that worked | The code was changed or the generation deleted. Change nothing and ask the SSRS administrator |

- **Every sync is a full list.** There is no "changed since" option. A generation is a few hundred
  students, so a full sync is only a few calls.
- **SITS accounts are separate.** SSRS sends no password or email. How a synced student signs in to
  SITS is decided in SITS.
- **Protect the copy.** These are real students' details: limit who can see them, and log IDs and
  counts, not names.

## 6. Sample code

Node.js 22, no packages needed. Replace `saveAll` with your own database code.

```js
// sits-sync.mjs: run with  node sits-sync.mjs
const BASE = process.env.SSRS_BASE_URL; // https://<ssrs-domain>
const KEY = process.env.SSRS_API_KEY;
const GENERATIONS = (process.env.SSRS_GENERATIONS ?? '').split(',').filter(Boolean);

const wait = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));

async function call(path, attempt = 1) {
  let res;
  try {
    res = await fetch(`${BASE}/api/v1/integration${path}`, {
      headers: { Authorization: `Bearer ${KEY}` },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (attempt >= 5) throw error;
    await wait(2 ** attempt);
    return call(path, attempt + 1);
  }
  if (res.ok) return res.json();

  if ((res.status === 429 || res.status >= 500) && attempt < 5) {
    await wait(Number(res.headers.get('retry-after')) || 2 ** attempt);
    return call(path, attempt + 1);
  }
  const { error } = await res.json().catch(() => ({ error: {} }));
  throw new Error(`SSRS ${res.status} ${error?.code ?? ''} requestId=${error?.requestId ?? '-'}`);
}

// Reads every page before anything is saved.
async function fetchGeneration(code) {
  const students = [];
  let cursor = null;
  do {
    const query = new URLSearchParams({ limit: '200' });
    if (cursor) query.set('cursor', cursor);
    const page = await call(`/generations/${encodeURIComponent(code)}/students/sync?${query}`);
    students.push(...page.students);
    cursor = page.nextCursor;
  } while (cursor);
  return students;
}

// Yours to write: ONE database transaction that follows the rules in section 5.
async function saveAll(code, students) {
  console.log(`${code}: ${students.length} students received`);
}

for (const code of GENERATIONS) {
  try {
    await saveAll(code, await fetchGeneration(code));
  } catch (error) {
    console.error(`${code}: not synced, the old copy is kept. ${error.message}`);
    process.exitCode = 1;
  }
}
```

## 7. Errors and limits

Every error has the same shape:

```json
{ "error": { "code": "STUDENT_NOT_FOUND", "message": "Student not found.", "requestId": "4f1c…" } }
```

| Status | Code                   | Meaning                               | What to do                                   |
| ------ | ---------------------- | ------------------------------------- | -------------------------------------------- |
| 400    | `VALIDATION_FAILED`    | Bad `limit` or `cursor`               | Fix it, or start again without a cursor      |
| 401    | `UNAUTHENTICATED`      | Key missing, wrong or removed         | Stop and alert. Do not retry                 |
| 404    | `GENERATION_NOT_FOUND` | No generation with this code          | Check the code with the SSRS administrator   |
| 404    | `STUDENT_NOT_FOUND`    | No student with this ID               | Check the ID                                 |
| 404    | `NOT_FOUND`            | The integration is turned off in SSRS | Ask the SSRS administrator                   |
| 429    | `RATE_LIMITED`         | Too many calls                        | Wait the seconds in the `Retry-After` header |
| 5xx    | any                    | SSRS is down or restarting            | Retry with growing waits, then alert         |

Limits: 120 calls a minute for the key, and 10 a minute per address with a missing or wrong key. Give
the `requestId` when you report a problem: SSRS can find the call in its log.

## 8. Test before going live

Use a test SSRS with invented students first, never real student data. For a local SSRS, set
`INTEGRATION_API_KEY_HASHES` in its `.env` and call `http://localhost:4000`.

- [ ] First sync creates every student, and the count matches SSRS
- [ ] Second sync changes nothing and creates no duplicate
- [ ] More than one page works (try `limit=2`)
- [ ] A changed name, class or program is updated
- [ ] A withdrawn student becomes inactive, and is not deleted
- [ ] A null `firstName`, `currentTerm`, `class` or `program` does not break the sync
- [ ] Khmer names are stored and shown correctly
- [ ] A wrong key stops the sync, sends an alert and leaves the old copy unchanged
- [ ] SSRS stopped halfway through leaves the old copy unchanged
- [ ] The key appears in no log, page or Git commit

## 9. Before the first real sync

- [ ] SITS has confirmed the fields in section 4 are enough. A new field needs a change in SSRS
- [ ] The SSRS version with this integration is on the server SITS will call
- [ ] A contact person is named on both sides, for errors and key changes
- [ ] PNC agrees that these student details may be copied to SITS

**One key only, for now.** SSRS accepts two keys at a time so that a key can be replaced without
downtime, but it treats them as the same caller. If another system connects too, SSRS needs a small
change first, so that each system has its own key ([backlog](../backlog.md)).

SSRS code: `apps/api/src/integration/`. Decisions: [decisions.md](../decisions.md) FU3, FU4, FU7–FU10, FU16.
