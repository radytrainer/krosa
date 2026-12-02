# Plan: Export transcript (Word and PDF)

Status: **approved 2026-12-01**; all questions answered. Building (Team mode).
Mode: **Team** (migration, new data, worker job, API + UI, an official signed document).
`security-reviewer` runs beside `task-reviewer`.

The layout (§9) is measured from the sample transcript the user supplied (kept outside the repo).

---

## 1. What exists today (investigation)

| Need                    | Today                                                                                                                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First / last name       | `students.first_name`, `last_name` exist. They are **NULL for students from the v1 template**; term workbooks fill them from `ALL`. `full_name` is always set.                                                                       |
| Academic period         | `generations.start_date` (NOT NULL), `end_date` (nullable). Period = `YYYY(start) - YYYY(end)`.                                                                                                                                       |
| Batch                   | Not stored. New field.                                                                                                                                                                                                                 |
| Course title            | `course_offerings.title` (from the sheet tab; sync can rename it). Not an official title.                                                                                                                                             |
| Credits                 | `course_offerings.credits` DECIMAL(4,1) **NOT NULL DEFAULT 1**, CHECK > 0. Sync never writes it; no admin UI edits it; students already see it ("· 1 cr"). A default 1 is indistinguishable from a real 1.                           |
| Category                | Not stored. (`CriterionCategory` is for assessment criteria, unrelated.)                                                                                                                                                              |
| Score                   | `computeCourseResult` (`packages/shared/src/grading/grading.ts`): exact decimal sum, `finalScore` = 2 dp half-up, `finalScoreExact` kept. COMPLETE only when every criterion has a mark.                                              |
| Grade                   | `gradeFor` (`letters.ts`) compares the **2 dp** score with the generation's bands. Bands are used only when the scale is `confirmed` (`bandsOf` in `apps/api/src/results/course-view.ts`).                                           |
| Released                | Per offering: `visibility` VISIBLE/HIDDEN (term release sets it). Withdrawn subjects: `enrollments.status = WITHDRAWN` (program switch).                                                                                               |
| Student withdrew / left | **Not stored.** Only `users.status` (PENDING/ACTIVE/DISABLED), which is about login, not studies. `enrollments.status WITHDRAWN` is per subject (program switch). New field approved (§2.5).                                          |
| Generation year         | Not stored as a field. Taken from the generation code's digits (`GEN2027` → 2027), approved (Q14). A warning when the end date's year differs.                                                                                        |
| Audit                   | `audit_logs` (append-only) via `AuditService` / `AuditWriter`; metadata scrubbed.                                                                                                                                                     |
| Admin-only modules      | `@Roles('ADMIN')` on the controller (`apps/api/src/group-chat/group-chat.controller.ts`).                                                                                                                                             |
| Worker jobs             | BullMQ, `concurrency: 1`, DB row as the record of truth + sweep for orphans (`apps/worker/src/notify/notify.processor.ts`).                                                                                                           |
| Libraries               | None of docxtemplater, pizzip, jszip, archiver, sharp, pdfkit is installed yet.                                                                                                                                                       |

Local `ssrs` (read-only count, 2026-12-01): 1 generation (end date set), 7 offerings (all Term 1),
**all 7 at the default 1 credit, 0 with an official title, 0 with a category**, 0 students,
1 confirmed grade scale.

---

## 2. Data changes (one migration, applied to `ssrs_test` only)

Migration `2026120xxxxxxx_transcripts`:

1. `course_offerings`
   - `transcript_title text NULL`: the official course title. Blank = missing.
   - `transcript_category text NULL` + CHECK `IN ('IT_TRAINING','GENERAL_TRAINING','NONE')`. The list and
     its labels and order live in `packages/shared/src/transcript/config.ts` (one place).
   - `credits_confirmed_at timestamptz NULL`: set when an admin saves credits. Credits stay in the
     existing `credits` column, so students and the transcript show the same number (Q5).
2. `generations.batch_number smallint NULL` (CHECK > 0).
3. `transcript_settings`: one row (`id smallint PRIMARY KEY CHECK (id = 1)`): `signer_name`,
   `signer_title`, `place` (default `Phnom Penh`), `signature bytea NULL`, `signature_sha256`,
   `signature_width`, `signature_height`, `updated_by`, `updated_at`. The app role gets
   SELECT/INSERT/UPDATE only.
4. `transcript_exports` (generation jobs): `id`, `generation_id`, `format` (DOCX/PDF),
   `issue_date date`, `status` (QUEUED/RUNNING/SUCCEEDED/FAILED/EXPIRED), `progress_current`,
   `progress_total`, `skipped jsonb` (`[{studentCode, reason}]`, IDs only), `zip bytea NULL`,
   `zip_size`, `requested_by`, `queued_at`, `finished_at`, `expires_at`. After 1 hour the worker
   sweep sets `zip = NULL` and `status = EXPIRED` (the row stays as a record, without the file).
   Storing it on disk instead is Q9.
5. Student status (**approved**, Q2): `students.study_status` enum
   `ACTIVE | WITHDRAWN | DROPPED_OUT` default ACTIVE, `study_status_date date NULL`,
   `study_status_reason text NULL` (short, at most 200 characters). CHECK: date and reason are
   set exactly when the status is not ACTIVE. An admin sets it on the student page; every change is
   audited (`student.study_status_changed`: student id, old and new status, date; not the reason
   text). Sync never reads or writes it. Transcripts skip every student who is not ACTIVE; the ZIP
   `README.txt` lists them by student ID and status. A DISABLED account alone does not skip anyone.

Report to give the user after the migration: offerings missing title / credits / category, per
generation and term (on `ssrs` today: 7 of 7 for each).

---

## 3. The transcript model (one place for the rules)

`packages/shared/src/transcript/`

- `config.ts`: **the rules, with a comment on how to change them**:
  - `TRANSCRIPT_SCORE_ROUNDING = 'HALF_UP'` and `TRANSCRIPT_SCORE_DP = 0`.
  - `TRANSCRIPT_GRADE_FROM: 'ROUNDED' | 'EXACT' = 'ROUNDED'` (Q4).
  - `TRANSCRIPT_CATEGORIES` = `[{ code: 'IT_TRAINING', label: 'IT Training' }, { code: 'GENERAL_TRAINING', label: 'General Training' }, { code: 'NONE', label: '' }]`, in page order. `NONE` is a deliberate empty category cell (the sample's Internship), so it differs from "not set yet" (Q13).
  - `TRANSCRIPT_DATE_FORMAT = 'dd MMMM yyyy'` (English month names), `TRANSCRIPT_PAGE_BREAK_BEFORE_TERM = 4`.
  - `generationYearOf(code)`: the 4-digit year in the generation code (`GEN2027` → 2027); none or
    several → a warning and a blank year.
  - `TRANSCRIPT_TERMS = 5` (from `TERMS_PER_GENERATION`).
- `score.ts`: `transcriptScore(finalScoreExact)`: integer, half-up, rounded **once from the exact
  score** (never 2 dp then 0 dp: that would turn an exact 84.495 into 84.50 and then 85).
  `transcriptGrade(bands, exact)` follows `TRANSCRIPT_GRADE_FROM`.
- `build.ts`: `buildTranscript(input) → TranscriptModel`: all 5 terms in order; per term, rows
  grouped by category in the configured order, then by course title; a row is
  `{ title, credits, score|null, grade|null }`; `total` = sum of the credits of the listed rows
  (null for an empty term); a course that is not COMPLETE, or not VISIBLE, gets a blank score and
  grade but keeps its credits; a missing category goes in a final group with no label (and a
  warning).
- `warnings.ts`: what is missing for one student or a generation (title, credits, category,
  batch, end date, grade scale not confirmed, no signer or signature, name not split, no year in
  the generation code, end-date year ≠ generation year). A `NONE` category is not a warning.

Which courses are listed: the student's ENROLLED enrollments in ACTIVE (not archived) offerings.
Subjects withdrawn by a program switch are not listed.

Unit tests: rounding and grade edges (84.5 → 85 A, 84.49 → 84 B+, 49.5 → 50 D, 49.49 → 49 E,
84.495 → 84), term ordering, empty terms, blank scores, hidden courses, totals with 0.5 credits.

---

## 4. Rendering: `packages/transcript` (new, used by the API and the worker)

- `template/transcript.docx`: an anonymized copy of the sample with placeholders. The logo and
  watermark stay in it as they are. **No names, marks or signature** (Q8).
- **Build decision (2026-12-01):** no docxtemplater. The committed template's placeholders are each
  one whole `<w:t>`, so the renderer fills the XML itself with `jszip` (which also builds the ZIP).
  This gives direct control of the merged cells, and one escape function handles every value.
  The rest of this bullet is the original idea, kept for the record.
- `render-docx.ts`: fills the template with **docxtemplater** (MIT core only, no paid modules).
  It escapes XML by default and copes with placeholders split across Word runs. Repeated rows use
  table-row loops. Vertically merged cells (the "TERM n" and category columns) use two row
  prototypes: the first row of a group (`vMerge restart`, carries the label) and the next rows
  (`vMerge continue`). This is the main layout risk, so it is built first as a spike against the
  sample.
- Signature: the template has a placeholder picture named `SIGNATURE`. The renderer replaces its
  bytes in `word/media` and resizes its `wp:extent` to fit the box, keeping the aspect ratio. With
  no signature the picture is removed.
- `to-pdf.ts`: converts the filled `.docx` (see §5). The PDF is made from the same Word file, so the
  two match by construction, apart from font metrics.
- `filename.ts`: `<STUDENT_ID>_<LAST>_<FIRST>.<ext>`. Upper-case ID; names keep letters
  (Latin and Khmer), digits and `-`, other characters become `-`, 60 characters at most. Never
  `..`, `/` or `\`.
- `zip.ts`: builds the ZIP one entry at a time, plus `README.txt` (skipped students: ID and reason
  only).

Escaping test: a course title and a name with `& < > " '` survive the round trip and do not break
the XML.

---

## 5. PDF: options, sizes and memory (chosen: A, LibreOffice)

The beta server: Ubuntu 26.04, 1.9 GB RAM + 1 GB swap, **about 760 MB free disk**.

**Measured 2026-12-01** in a clean `ubuntu:26.04` Docker container on this laptop (the beta
server was not touched), with Node 22. The input was the base template filled with invented data
(2 pages, 17 courses). Memory is the peak resident memory of the conversion process(es).

| Option                                                                      | Download | Disk added                                                | Peak memory                                                      | Time per transcript        | Output                     | Match with the Word file                                                                                                                                                                                                 |
| --------------------------------------------------------------------------- | -------- | --------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A. LibreOffice headless** (`libreoffice-writer-nogui` + Carlito) converts the filled .docx | 123 MB   | **391 MB** (131 packages; 237 MB of it is LibreOffice)    | **212 MB**, a separate `soffice` process, released after each run | **≈ 1.0–1.2 s** (cold 1.2 s) | 159 KB PDF                 | **Same file, measured identical**: header, both terms tables, grade table and date line within 0.3 pt of Word's own render; same line breaks. Calibri → Carlito is automatic (`fc-match Calibri` = Carlito). |
| B. Headless Chromium (Playwright `chromium-headless-shell`) prints an HTML copy | —        | **≈ 608 MB** (307 MB system packages + 287 MB browser + 14 MB) | **≈ 550 MB** across node + browser processes                      | ≈ 1 s                      | 18 KB (simple test page)   | Low: the layout must be rebuilt in HTML and CSS, so there are two layouts to keep in step. Does not fit the free disk.                                                                                                  |
| C. Draw the PDF in code (pdfkit)                                            | —        | **20 MB** (`node_modules`)                                | **80 MB** for the whole Node process (≈ 40 MB of that is Node itself) | 0.2 s                      | 2 KB (simple test page)    | Medium at best: a hand-made copy of the layout (vertical text, merged cells, watermark, header). Every change to the Word template must be redone in code, and the two drift.                                       |
| D. A conversion service outside the server                                  | 0        | 0                                                         | 0                                                                | —                          | —                          | Good, but it sends student marks to a third party. Not recommended.                                                                                                                                                      |

**Recommendation: A.** It is the only option where the PDF is made from the same file as the Word
export, and the measurement shows the result matches Word's to the point.

- **Disk:** 391 MB of 760 MB free leaves ≈ 370 MB, too little for the next `pnpm install` + build.
  **Grow the EBS volume by 2–4 GB first** (gp3 costs about US$0.08 per GB-month, so $0.16–0.32 a
  month).
- **Memory:** 212 MB while a conversion runs, then freed. Only one conversion at a time on the
  server: a lock in the API (individual exports) shared with the worker's `concurrency: 1` through
  a Redis lock. Each run gets its own profile directory, a 60 s timeout, and is killed on timeout.
- **A generation of 100:** ≈ 100 × 1.1 s ≈ 2 minutes, one student at a time; the worker's own
  memory stays flat because `soffice` runs outside Node. The ZIP is ≈ 100 × 160 KB ≈ 16 MB.
- If the disk cannot grow, **C** is the fallback, at the cost of a second copy of the layout.

**Fonts:** Calibri only (see §9). The server uses Carlito (in the 391 MB above). Image:
`report/calibri-vs-carlito-closeup.png` (see §13): the two are practically indistinguishable at
normal size. No Khmer text in the sample; if Khmer names are ever printed, add `fonts-khmeros`
(≈ 3 MB).

---

## 6. API (`apps/api/src/transcripts/`, every route `@Roles('ADMIN')`)

| Route                                                         | What                                                                                                                                                                 |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET/PUT /admin/transcript-settings`                          | Signer name, signer title, place. Returns `hasSignature`, never the bytes.                                                                                          |
| `PUT /admin/transcript-settings/signature` (multipart)        | Max 1 MB (limit on the upload itself). Type checked by magic bytes (PNG/JPEG); width × height checked from the header before decoding (max 3000 × 3000). Re-encoded to PNG on the server (`pngjs` + `jpeg-js`, pure JS, no native code), which drops metadata. |
| `GET /admin/transcript-settings/signature`                    | Preview for admins only, `Cache-Control: no-store`. No public URL.                                                                                                  |
| `DELETE /admin/transcript-settings/signature`                 | Removes it.                                                                                                                                                         |
| `GET /admin/terms/:id/transcript-subjects`                    | Offerings with official title, credits, category, missing flags, and a suggestion from the previous term where the subject matches (Q6).                            |
| `PATCH /admin/offerings/:id/transcript`                       | `{ transcriptTitle?, credits?, category? }`. Sets `credits_confirmed_at`.                                                                                           |
| `POST /admin/terms/:id/transcript-subjects/copy-previous`     | Fills blanks only, never overwrites. Returns counts.                                                                                                                |
| `PATCH /admin/generations/:id`                                | Existing route plus `batchNumber`.                                                                                                                                  |
| `GET /admin/students/:id/transcript/check`                    | Warnings for the dialog.                                                                                                                                            |
| `POST /admin/students/:id/transcript` `{ format, issueDate }` | Streams the file (`Content-Disposition` with the safe file name). 409 `STUDENT_NOT_EXPORTABLE` (with the status) for a student who is not ACTIVE.                    |
| `GET /admin/generations/:id/transcript/check`                 | Counts: exportable, skipped by reason, missing data.                                                                                                                |
| `POST /admin/generations/:id/transcript-exports`              | Queues a job → 202 `{ id }`. One running export per generation (409).                                                                                              |
| `GET /admin/transcript-exports/:id`                           | Status, progress, skipped count, `expiresAt`.                                                                                                                       |
| `GET /admin/transcript-exports/:id/download`                  | The ZIP, bearer token required, `no-store`. 410 `EXPORT_EXPIRED` after an hour.                                                                                     |
| `PATCH /admin/students/:id/study-status`                      | `{ status, date, reason }`: date and reason required unless ACTIVE. Audited.                                                                                       |

Audit actions (metadata: IDs, format, counts; no marks, no names):
`transcript.settings_changed` (`fields: [...]`), `transcript.signature_set` (size, sha256 prefix),
`transcript.signature_removed`, `offering.transcript_changed` (fields), `transcript.copy_previous`
(counts), `transcript.exported` (`studentId` or `generationId`, `format`, `count`, `skipped`),
`transcript.export_downloaded`, `student.study_status_changed`.

## 7. Worker (`apps/worker/src/transcripts/`)

The queue `transcripts` follows the pattern of `notify.processor.ts`: the DB row is the record, a
lease, a sweep for orphaned rows, `concurrency: 1`. For each student, one at a time: load, build,
render the docx, convert to PDF if asked, append to the ZIP, update progress. Skipped students go
to `skipped` and the README. At the end it stores the ZIP and sets `expires_at = now + 1 h`. A
repeatable job every 10 minutes expires old ZIPs. Logs: job id, counts, student IDs only.

## 8. Web

- **Admin student page**: "Export transcript" button → dialog: Word / PDF, date (default today),
  warnings (paged component when more than 5), Export. Loading, error and disabled states.
- **Subject monitoring page 1** (selected generation): "Export transcripts" → dialog: format, date,
  counts (students, skipped by reason, missing data) → progress with the existing `StatusPill` and
  loading components → Download until it expires (time shown).
- **Term page**: a "Transcript details" section: subject | official title | credits | category,
  edited inline, plus "Copy from previous term" with a confirmation listing the counts.
- **Generation page**: Batch field in the edit dialog; the academic period is shown, or a note
  when the end date is missing.
- **New page "Transcript settings"** (admin nav): signer name, title, place, signature upload with
  preview, replace, remove.
- Students never see any of it (no student route, no nav item).

---

## 9. Layout (measured from the sample, 2026-12-01)

The sample was read from the user's Downloads folder and inspected in the session scratchpad only.
It is not in the repo. It holds a real student's name, real marks, a staff member's name and a real
signature, so none of them are quoted here. The reference renders were made by Word 16 on this
laptop.

**Page**: US Letter (12240 × 15840 twips), margins 0.5″ (720) on all sides, header and footer
distance 0.5″. Word compatibility mode 15. Two pages: Terms 1–3 on page 1; Terms 4–5, the place
and date, the grade scale and the signature on page 2.

**Fonts**: one family only: **Calibri**, through the theme (minor font; the major font is Calibri
Light, unused). `Segoe UI` appears only in the unused "Balloon Text" style. No Khmer text.

| Element                                        | Size              | Style                                   |
| ---------------------------------------------- | ----------------- | --------------------------------------- |
| "ACADEMIC TRANSCRIPT" (page header)            | 20 pt             | bold, centred                           |
| Name block labels / values                     | 12 pt             | label regular, value **bold**           |
| "TERM n" (vertical, bottom to top, `btLr`)     | 12 pt             | bold                                    |
| Category ("IT Training", "General Training")   | 12 pt             | regular, centred, merged down the group |
| Column header row: Course Title, Credits, Score, Grade | 12 pt     | bold                                    |
| Course rows                                    | 12 pt             | title left, numbers centred             |
| TOTAL row                                      | 12 pt             | bold label                              |
| "In Phnom Penh, 08 July 2026"                  | 12 pt (11 default)| right-aligned; date as `dd MMMM yyyy`   |
| Signer name / title                            | 12 pt             | name bold, title regular, right-aligned |
| Grade scale table                              | 8 pt              | centred, single borders                 |

**Colours**: TOTAL label cell fill `#00B0F0` (spans the category and title columns). TOTAL credits
cell and the Score+Grade cell merged next to it: fill `#DEEAF6`. In the sample, Term 4's total uses
`#D5DCE4` instead; this looks like an accident (Q12). Text is black (auto) throughout. Borders are
single black lines.

**Images (all from the template)**

| Image                                           | Pixels      | Where                                                                                                                             |
| ----------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------- |
| PN logo (`image3.png`, 101 KB)                  | 1650 × 697  | page header, left, 1.32″ × 0.56″                                                                                                  |
| Ornament line (`image4.png`, 3 KB)              | 444 × 250   | page header, under the title, 1.92″ × 1.08″                                                                                       |
| Watermark (`image2.png`, 91 KB): grey circle "PN PASSERELLES NUMÉRIQUES" | 742 × 743 | page header, VML watermark shape 356 × 357 pt, centred on the margin box, behind the text, every page |
| **Signature (`image1.png`, 12 KB) — real, must be removed** | 284 × 213 | body, a floating picture behind the text, 1.23″ × 0.92″, right, under the signer's title                              |

**Tables**

1. Name block: 2 columns (5574 + 5574 twips), no borders: `FIRST NAME: <b>X</b>` |
   `LAST NAME: <b>Y</b>`, then `ACADEMIC PERIOD: <b>2024 - 2026</b>` |
   `Batch: <b>19</b> / Generation: <b>2026</b>`.
2. Terms table: 6 columns, widths 531 · 2035 · 5024 · 1000 · 1110 · 1088 twips: TERM (vertical,
   merged down the term) · Category (merged down the group) · Course Title · Credits · Score ·
   Grade. The column header row is the **first row of the first term in each table** (TERM 1 on
   page 1, TERM 4 on page 2), not a separate row above it. A term ends with
   `TOTAL` (spans Category + Title) · credits sum · an empty cell spanning Score + Grade.
   A row with no category (the sample's Term 5 internship) leaves the category cell empty.
   Unscored courses show credits with blank Score and Grade (the sample's Term 4).
3. Grade scale: 2 columns (1426 + 1883 twips), header `Score | Grade`, one row per band, highest
   first: `100 - 85`, `85 - 80`, … and `< 50` for the lowest. Generated from the bands; the
   generation in `ssrs` gives exactly the sample's text. Placed left, beside the date and signer
   block.

**What the template changes from the sample (the look stays the same)**

- The two terms tables are **pinned at fixed positions on the page** (`tblpPr`,
  `vertAnchor="page"`), and page 2 starts only because page 1 is full. A student with a few more
  courses would push Term 3 into page 2's table. The template makes them ordinary tables in the
  text flow, with a page break before Term 4 (Q11, approved). Three spacer paragraphs of exact
  height (788, 940 and 20 twips) put everything where the sample has it. **Measured on Word renders
  of the base template filled with invented data: the header and both terms tables start at the
  same point as in the sample (0.0–0.3 pt), and the grade-scale table is 1.3 pt lower.**
- **Page 1 holds 21 one-line course rows in Terms 1–3** (the sample has 17); course titles that
  wrap take more. At 22, Term 3's TOTAL row alone moves to page 2. So the renderer marks each
  term's rows "keep with next" and "can't split": a term that does not fit moves to the next page
  as a whole, never as a lone TOTAL row, and text is never shrunk (Q11). Terms 4–5 then start on
  the page after it.
- The Term 4 total fill is made `#DEEAF6` like the others (Q12, approved). It also carried a theme
  colour (`text2`, which Word applies before the plain fill), now `accent1` like the other totals.
- **Header title**: in the sample, "ACADEMIC TRANSCRIPT" sits after 12 spaces and is pushed right
  by text wrapping around the logo. LibreOffice wraps differently and drew the title over the
  logo. The template gives the logo no text wrap and the title a fixed left indent (3254 twips),
  which is where Word drew it: now 199.3 pt from the page edge in both Word and LibreOffice (the
  sample: 198.7 pt).
- Category text goes in the run that held the visible label. The first run in those cells holds a
  zero-width space with Khmer script settings, and text put there shows in a serif font.
- Removed: the student's name, all marks, the signer's name and title (they become placeholders),
  the signature picture (replaced by an empty placeholder picture named `SIGNATURE`), the picture
  descriptions that hold a staff member's Windows path, and the author fields in `docProps`.
- The 7 hard-coded grade rows become one repeated row.

**Fonts on the server**: Calibri is not free to install on Linux. The PDF would use **Carlito**
(`fonts-crosextra-carlito`, ~2 MB, metric-compatible: same widths, so the same line breaks). It
looks very close; the differences are small letter shapes. A `fontconfig` alias maps Calibri →
Carlito on the server (`fc-match Calibri` → Carlito out of the box on Ubuntu), so the template
itself keeps Calibri.

**Rendering for the visual check (laptop)**: Word 16 is installed. "Word output" images = the
filled .docx exported to PDF by Word (COM), then pages to PNG with the built-in Windows PDF API
(`Windows.Data.Pdf`, no extra software). "PDF output" images = LibreOffice's PDF, same rasterizer.
All images stay in `.claude/scratch/visual/`, never committed, invented student only.

---

## 10. Files per agent

**backend-dev**

- `packages/database/prisma/schema.prisma`, migration `2026120xxxxxxx_transcripts`, app-role grants.
- `packages/shared/src/transcript/{config,score,build,warnings,index}.ts` + specs.
- `packages/transcript/` (new): template, `render-docx.ts`, `to-pdf.ts`, `filename.ts`, `zip.ts`,
  `load.ts` (Prisma queries for one student), specs.
- `apps/api/src/transcripts/` (module, controller, service, dto, signature.ts), the generation DTO,
  study status (if approved).
- `apps/worker/src/transcripts/transcripts.processor.ts`, registration in `worker.module.ts`.
- Docs: `api-specification.md`, `database-design.md`, `decisions.md` (new section), `deployment.md`
  (LibreOffice + fonts).

**frontend-dev**

- `apps/web/src/app/admin/transcript-settings/page.tsx`, nav entry in `admin/layout.tsx`.
- `apps/web/src/components/admin/export-transcript-dialog.tsx`, `generation-export-dialog.tsx`,
  `transcript-subjects.tsx`.
- Edits: `admin/students/[id]/page.tsx`, `admin/monitoring/page.tsx`, `admin/terms/[id]/page.tsx`,
  `admin/generations/[id]/page.tsx`, `lib/types.ts`, `lib/api.ts`.

**qa-tester**

- `apps/api/test/transcripts.integration-spec.ts`: admin only (401 / 403 on every route), skipped
  students, missing-data warning, audit entries, ZIP contents and names, README, expiry (410).
- Visual: render one invented student with 5 terms to DOCX and PDF, page images side by side with
  the sample (kept out of git: `.claude/scratch/visual/`).
- Full suites once at the end.

---

## 11. Risks

1. **Vertical merges in repeated rows** (TERM n and category columns). Spike first, against the
   sample.
2. **LibreOffice vs Word layout**: text boxes, vertical text and the watermark can shift. Mitigation:
   keep the template simple (tables, not floating text boxes, where the sample allows it) and
   compare images.
3. **Disk on the beta server** (760 MB). Grow the volume first.
4. **Grade from the rounded score**: an exact 49.5 becomes 50 = D (pass) on the transcript while
   the student's page shows 49.50 E. Same for 84.5 (A vs B+). Q4.
5. **Credits defaulting to 1**: every existing offering looks like it has 1 credit. Handled with
   `credits_confirmed_at`.
6. **Names not split** for v1 students. Q7.
7. **A signature in the database**: it is included in `pg_dump` backups. Acceptable (backups are
   private), stated in `security.md`.
8. Real names in ZIP file names (asked for): they appear only inside the admin download, never in
   logs, audit or the README.
9. The sample's own metadata leaks a staff member's Windows path (picture descriptions) and
   author fields. They are stripped from the template, and a unit test checks that the committed
   template has no `descr` path, no author and no picture bytes in the signature slot.

---

## 12. Questions

Answered 2026-12-01:

- 1 (sample): received, measured (§9), all copies deleted from the session's temporary folder.
- 2 (student status): approved as `study_status` ACTIVE / WITHDRAWN / DROPPED_OUT with date and
  short reason, admin-only, audited, never touched by sync; transcripts skip anyone not ACTIVE
  (§2.5).
- 3 (PDF engine): **LibreOffice headless**, chosen 2026-12-01, with the server disk grown by
  2–4 GB before it is installed there. The disk growth and the install on the beta server are
  done by the user (or with their go-ahead in that session); this work does not touch the server.
- 10 (local tools): LibreOffice and Carlito approved as local tools only, nothing in the repo or
  the deploy images.
- 11 (pages): page break before Term 4; Terms 1–3 may continue onto the next page; text is never
  shrunk. Page 1 holds 21 one-line course rows (§9).
- 12: `#DEEAF6` for every term's total.
- 13: a "None" category, a blank cell, not reported as missing.
- 14: the generation's own year from its code (`GEN2027` → 2027), with a warning when the end
  date's year differs.

- 4–9 (2026-12-01, the recommendations): 4 grade from the rounded whole score; 5 keep `credits`
  plus `credits_confirmed_at`; 6 copy from the same catalog course in the same term number of the
  previous generation; 7 skip with `NAME_NOT_SPLIT` until an admin fixes the name; 8 the
  anonymized template is committed (`packages/transcript/template/transcript.base.docx`);
  9 the generation ZIP is kept in the database for one hour.

**Plan approved 2026-12-01.**

---

## 13. Evidence (session temporary folder, not in the repo; invented data only)

Folder:
`C:\Users\theng\AppData\Local\Temp\claude\5e33e72ddaab58f7\329a2640-1918-4afc-bfca-842d506032b0\scratchpad\`

- `template-base.docx`: the anonymized base template (placeholders, signature slot empty).
- `report\word-vs-libreoffice-p1.png`, `report\word-vs-libreoffice-p2.png`: the template filled
  with an invented student, Word (left) vs LibreOffice on Ubuntu with Carlito (right).
- `report\calibri-vs-carlito-closeup.png`: close-up of the header and name block.
- `tools\`: the scripts used (Word export, Windows PDF rasterizer, position measurement, the
  Ubuntu measurement scripts). The template build script was deleted with the sample, because it
  held the names it replaced.

How the template compares with the sample (Word renders, measured before the sample was deleted):
header, logo and ornament identical; title 0.6 pt to the right; both terms tables within 0.3 pt;
grade table 1.3 pt lower.
