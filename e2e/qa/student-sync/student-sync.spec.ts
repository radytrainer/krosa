import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ROOT } from '../../support/stack.js';
import {
  asAdmin,
  clearLimits,
  editSheet,
  ok,
  sql,
  studentRow,
  synced,
  type Scenario,
  type Session,
  type TestSheet,
} from '../manual/support.js';

/**
 * QA evidence for "Sync this student" (decisions.md SS1–SS9): the term card button (enabled,
 * disabled with a reason), the preview dialog (changes paged 5 a page, empty, refusal), the
 * sheet-changed message with "Run the preview again", a confirmed sync, the "Student <ID>" label
 * in the sheet history, and a student job page without Retry. Synthetic fixture, invented IDs.
 */
const OUT = path.join(ROOT, 'docs', 'qa', 'evidence', 'single-student-sync-2026-12');
const shot = (page: Page, name: string, fullPage = false) =>
  page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage });

type Cell = string | number | null;
const rowOf = (sheet: TestSheet, tab: string, code: string) =>
  (sheet.tabs[tab] as Cell[][]).find((r) => r[0] === code)!;

test.describe.configure({ mode: 'serial' });

let admin: Session;
let page: Page;
let s: Scenario;
let code: string;
let studentId: string;

const syncButton = (term: number) =>
  page.getByRole('button', { name: new RegExp(`Sync this student\\s+in Term ${term}$`) });
const dialog = () => page.getByRole('dialog');

async function openPreview() {
  clearLimits();
  const preview = page.waitForResponse((r) => r.url().includes('/sync-preview'));
  await syncButton(1).click();
  await preview;
  await expect(dialog().getByText('Reading the sheet…')).toHaveCount(0);
}

test.beforeAll(async ({ browser }) => {
  mkdirSync(OUT, { recursive: true });
  admin = await asAdmin(browser);
  page = admin.page;
  s = await synced(admin);
  code = s.students[0];
  studentId = (await studentRow(admin, code)).id;
});

test('term card: enabled for a term with an active sheet, disabled with a reason otherwise', async () => {
  await page.goto(`/admin/students/${studentId}`);
  await expect(syncButton(1)).toBeEnabled();
  await expect(syncButton(2)).toBeDisabled();
  await expect(page.getByText('This term has no active sheet.').first()).toBeVisible();
  // The reason is tied to the disabled button for screen readers.
  const describedBy = await syncButton(2).getAttribute('aria-describedby');
  expect(describedBy).toBeTruthy();
  await syncButton(1).scrollIntoViewIfNeeded();
  await shot(page, '01-term-card-enabled-and-disabled', true);
});

test('empty state: nothing to change, no confirm button; opens with the keyboard', async () => {
  await page.goto(`/admin/students/${studentId}`);
  clearLimits();
  await syncButton(1).focus();
  const preview = page.waitForResponse((r) => r.url().includes('/sync-preview'));
  await page.keyboard.press('Enter');
  await preview;
  await expect(dialog().getByText('Nothing to change: the sheet matches.')).toBeVisible();
  await expect(dialog().getByText(/Term 1 · Class A · /)).toBeVisible();
  await expect(dialog().getByRole('button', { name: /^Sync \d+ change/ })).toHaveCount(0);
  await shot(page, '03-preview-empty');
  await page.keyboard.press('Escape');
  await expect(dialog()).toHaveCount(0);
});

test('refusal: the student is not in ALL', async () => {
  editSheet(s.sheet, (x) => {
    x.tabs['ALL'] = (x.tabs['ALL'] as Cell[][]).filter((r) => r[0] !== code);
  });
  await page.goto(`/admin/students/${studentId}`);
  await openPreview();
  await expect(dialog().getByText('Nothing was changed')).toBeVisible();
  await expect(dialog().getByText(/not in the ALL tab/)).toBeVisible();
  await shot(page, '04-preview-refusal-not-in-sheet');
  await page.keyboard.press('Escape');
  // Back in ALL (same row as the ENG profile).
  editSheet(s.sheet, (x) => {
    const all = x.tabs['ALL'] as Cell[][];
    const eng = rowOf(x, 'ENG', code);
    all.push(eng.slice(0, 5));
  });
});

test('changes paged 5 a page, comments as plain text; sheet changed; then a real sync', async () => {
  // 8 ENG marks changed, one PL mark erased, the Logic comment changed (with markup and a newline).
  editSheet(s.sheet, (x) => {
    const eng = rowOf(x, 'ENG', code);
    for (let c = 5; c < 13; c++) eng[c] = 61;
    rowOf(x, 'PL', code)[5] = null;
    rowOf(x, 'Logic', code)[12] = '<i>Plain</i> text\nsecond line';
  });
  await page.goto(`/admin/students/${studentId}`);
  await openPreview();
  const changes = dialog().getByRole('table', { name: 'Changes' });
  await expect(changes).toBeVisible();
  await expect(changes.locator('tbody tr')).toHaveCount(5);
  await expect(dialog().getByRole('navigation', { name: 'Pagination' })).toBeVisible();
  const confirm = dialog().getByRole('button', { name: 'Sync 10 changes' });
  await expect(confirm).toBeVisible();
  // Never HTML: the markup shows as text, no <i> element inside the dialog.
  await expect(dialog().locator('i')).toHaveCount(0);
  await shot(page, '02-preview-changes-page-1');
  await dialog().getByRole('button', { name: 'Next page' }).click();
  await expect(changes.locator('tbody tr')).toHaveCount(5);
  await shot(page, '02b-preview-changes-page-2');

  // The sheet changes before the confirm: refused, nothing written.
  editSheet(s.sheet, (x) => {
    rowOf(x, 'ENG', code)[13] = 62;
  });
  const before = sql(
    `SELECT count(*) FROM assessment_score_revisions r JOIN assessment_scores sc ON sc.id = r.score_id JOIN enrollments e ON e.id = sc.enrollment_id JOIN students st ON st.id = e.student_id WHERE st.student_code = '${code}'`,
  );
  clearLimits();
  await confirm.click();
  await expect(dialog().getByText('The sheet changed', { exact: true })).toBeVisible();
  const again = dialog().getByRole('button', { name: 'Run the preview again' });
  await expect(again).toBeVisible();
  await shot(page, '05-sheet-changed-run-preview-again');
  expect(
    sql(
      `SELECT count(*) FROM assessment_score_revisions r JOIN assessment_scores sc ON sc.id = r.score_id JOIN enrollments e ON e.id = sc.enrollment_id JOIN students st ON st.id = e.student_id WHERE st.student_code = '${code}'`,
    ),
  ).toBe(before);

  // Preview again: now 11 changes; confirm and follow the job to the end.
  clearLimits();
  await again.click();
  const confirm2 = dialog().getByRole('button', { name: 'Sync 11 changes' });
  await expect(confirm2).toBeVisible();
  clearLimits();
  await confirm2.click();
  await expect(page.getByText(`Student ${code} synced in Term 1.`)).toBeVisible({
    timeout: 60_000,
  });
  await expect(dialog()).toHaveCount(0);
  await shot(page, '05b-synced-toast');
  // Stored: the comment as typed, a cleared PL mark.
  const comment = sql(
    `SELECT e.teacher_comment FROM enrollments e JOIN students st ON st.id = e.student_id JOIN course_offerings o ON o.id = e.offering_id WHERE st.student_code = '${code}' AND o.sheet_tab = 'Logic'`,
  );
  expect(comment).toBe('<i>Plain</i> text\nsecond line');
  const statuses = sql(
    `SELECT string_agg(sc.status::text, ',' ORDER BY sc.status) FROM assessment_scores sc JOIN enrollments e ON e.id = sc.enrollment_id JOIN students st ON st.id = e.student_id JOIN course_offerings o ON o.id = e.offering_id WHERE st.student_code = '${code}' AND o.sheet_tab = 'PL'`,
  );
  expect(statuses).toContain('CLEARED');
  // Re-opening shows the empty state again.
  await openPreview();
  await expect(dialog().getByText('Nothing to change: the sheet matches.')).toBeVisible();
  await page.keyboard.press('Escape');
});

test('sheet history labels the job "Student <ID>"', async () => {
  await page.goto(`/admin/sources/${s.sourceId}`);
  await expect(page.getByText(`Student ${code}`).first()).toBeVisible();
  await page.getByText(`Student ${code}`).first().scrollIntoViewIfNeeded();
  await shot(page, '06-sheet-history-student-label', true);
});

test('a failed student job: no Retry, "Run the preview again" leads to the student', async () => {
  const jobId = sql(
    `SELECT id FROM sync_jobs WHERE student_id = '${studentId}' AND status = 'SUCCEEDED' ORDER BY queued_at DESC LIMIT 1`,
  );
  expect(jobId).toMatch(/^[0-9a-f-]{36}$/);
  // A failed student job of the same student (as after STUDENT_SHEET_CHANGED in the worker).
  const failed = sql(
    `INSERT INTO sync_jobs (id, scope, source_id, term_id, requested_by, student_id, student_change_hash, status, failure_code, failure_message, queued_at, started_at, finished_at)
     SELECT gen_random_uuid(), scope, source_id, term_id, requested_by, student_id, repeat('b', 64), 'FAILED', 'STUDENT_SHEET_CHANGED', 'The sheet changed since the preview. Nothing was changed. Run the preview again.', now(), now(), now()
       FROM sync_jobs WHERE id = '${jobId}' RETURNING id`,
  ).split('\n')[0]!;
  await page.goto(`/admin/sync/${failed}`);
  await expect(page.getByText('Student sheet changed').first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Retry/ })).toHaveCount(0);
  const link = page.getByRole('link', { name: /Run the preview again/ });
  await expect(link).toBeVisible();
  await shot(page, '07-student-job-page-no-retry', true);
  // The API refuses the retry too.
  clearLimits();
  const { call } = await import('../manual/support.js');
  const res = await call(admin, 'POST', `/admin/sync/${failed}/retry`);
  expect(res.status()).toBe(409);
  expect((await res.json()).error.code).toBe('STUDENT_SYNC_RETRY');
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/admin/students/${studentId}$`));
  // The successful job's page has no Retry either.
  await page.goto(`/admin/sync/${jobId}`);
  await expect(page.getByRole('button', { name: /^Retry/ })).toHaveCount(0);
});

test('graduated generation: the button is disabled with its reason', async () => {
  await sql(
    `UPDATE generations SET end_date = '2020-01-01', start_date = '2019-01-01' WHERE id = '${s.generationId}'`,
  );
  await page.goto(`/admin/students/${studentId}`);
  await expect(syncButton(1)).toBeDisabled();
  await expect(
    page.getByText('The generation has graduated and is read-only.').first(),
  ).toBeVisible();
  await syncButton(1).scrollIntoViewIfNeeded();
  await shot(page, '01b-term-card-disabled-graduated', true);
  // The API agrees.
  clearLimits();
  const { call } = await import('../manual/support.js');
  const res = await call(
    admin,
    'POST',
    `/admin/students/${studentId}/terms/${s.termId}/sync-preview`,
  );
  expect(res.status()).toBe(409);
  expect((await res.json()).error.code).toBe('GENERATION_GRADUATED');
  await ok(admin, 'GET', `/admin/students/${studentId}`);
});
