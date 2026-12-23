import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, request as pwRequest, test, type Page } from '@playwright/test';
import { API_URL, ROOT, WEB_URL } from '../../support/stack.js';
import {
  activate,
  asAdmin,
  call,
  clearLimits,
  editSheet,
  ok,
  sheetId,
  sql,
  studentRow,
  synced,
  unique,
  workbook,
  writeSheet,
  connect,
  NEW_PASSWORD,
  type Session,
} from '../manual/support.js';
import { E2E } from '../../support/stack.js';

/**
 * QA evidence for the generation lifecycle: screenshots of each state and dialog, reachable
 * loading/error/disabled states, student pages at phone width, and the deletion timing on a
 * GEN2027-sized made-up generation. Invented IDs and names only.
 */
const OUT = path.join(ROOT, 'docs', 'qa', 'evidence', 'generation-lifecycle-2026-12');
const shot = (page: Page, name: string, fullPage = true) =>
  page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage });
const pnDay = (offsetDays: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Phnom_Penh' }).format(
    new Date(Date.now() + offsetDays * 86_400_000),
  );
const timing: Record<string, unknown> = {};

test.describe.configure({ mode: 'serial' });

let admin: Session;
let page: Page;

test.beforeAll(async ({ browser }) => {
  mkdirSync(OUT, { recursive: true });
  admin = await asAdmin(browser);
  page = admin.page;
});

test('generation page: Active, change-code dialog, Graduated, Archived, delete dialog', async () => {
  const s = await synced(admin);
  // Term 2 sheet whose _meta will name the new code; Term 3 sheet that cannot be read.
  const t2 = sheetId(`T2${s.prefix}`);
  writeSheet(t2, workbook(s.prefix, undefined, 2));
  await connect(admin, s.terms[1]!.id, t2, 'Term 2 scores');
  const t3 = sheetId(`T3${s.prefix}`);
  writeSheet(t3, workbook(s.prefix, undefined, 3));
  await connect(admin, s.terms[2]!.id, t3, 'Term 3 scores');
  const newCode = `${s.prefix}B`;
  editSheet(t2, (x) => {
    x.tabs['_meta'] = workbook(newCode, undefined, 2).tabs['_meta']!;
  });
  rmSync(path.join(ROOT, 'e2e', 'test-results', 'sheets', `${t3}.json`));
  await sql(`UPDATE generations SET end_date = '${pnDay(30)}' WHERE id = '${s.generationId}'`);

  const url = `/admin/generations/${s.generationId}`;
  await page.goto(url);
  await expect(page.getByRole('heading', { name: 'Danger zone' })).toBeVisible();
  await expect(page.getByText('Archive the generation first.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete generation' })).toBeDisabled();
  await shot(page, '01-generation-active');

  // Change code: live check with counts.
  await page.getByRole('button', { name: 'Change code' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[name=code]').fill(newCode);
  await expect(dialog.getByText(/_meta/).first()).toBeVisible();
  await page.waitForResponse((r) => r.url().includes('/code-change?code=') && r.status() === 200);
  await page.waitForTimeout(500);
  await shot(page, '02-change-code-dialog-counts', false);
  const check = await ok(admin, 'GET', `/admin/generations/${s.generationId}/code-change?code=${newCode}`);
  timing['codeChangeCheck'] = check;
  // Invalid code: validation state.
  await dialog.locator('input[name=code]').fill('a b');
  await page.waitForTimeout(800);
  await shot(page, '03-change-code-dialog-invalid', false);
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // Graduated: end date yesterday (Phnom Penh).
  await sql(`UPDATE generations SET end_date = '${pnDay(-1)}' WHERE id = '${s.generationId}'`);
  await page.goto(url);
  await expect(page.getByText(/Graduated/).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Change code' })).toBeDisabled();
  await shot(page, '04-generation-graduated');

  // Archived: danger zone enabled.
  await ok(admin, 'POST', `/admin/generations/${s.generationId}/archive`);
  await page.goto(url);
  const del = page.getByRole('button', { name: 'Delete generation' });
  await expect(del).toBeEnabled();
  await del.scrollIntoViewIfNeeded();
  await shot(page, '05-generation-archived-danger-zone');

  // Loading state of the deletion preview (delayed on purpose).
  await page.route('**/deletion-preview', async (route) => {
    await new Promise((r) => setTimeout(r, 2500));
    await route.continue().catch(() => undefined);
  });
  await del.click();
  await page.waitForTimeout(400);
  await shot(page, '06-delete-generation-dialog-loading', false);
  await expect(page.getByRole('dialog').getByText(/Permanent/i).first()).toBeVisible();
  await page.unroute('**/deletion-preview');
  await page.waitForTimeout(500);
  await shot(page, '07-delete-generation-dialog-counts', false);
  const d = page.getByRole('dialog');
  await expect(d.getByRole('button', { name: 'Delete permanently' })).toBeDisabled();
  await d.locator('input[name=confirmCode]').fill(s.code);
  await d.locator('input[name=password]').fill('not-the-admin-password');
  await d.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(d.getByText(/password/i).nth(1)).toBeVisible();
  await page.waitForTimeout(500);
  await shot(page, '08-delete-generation-wrong-password', false);
  await expect(page).toHaveURL(new RegExp(url)); // not signed out
  await d.getByRole('button', { name: 'Cancel' }).click();
  clearLimits();
  await sql(`UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE username = 'admin'`);

  // Error state of the deletion preview.
  await page.route('**/deletion-preview', (route) =>
    route.fulfill({ status: 500, body: '{"error":{"code":"INTERNAL","message":"x"}}' }),
  );
  await page.reload();
  await page.getByRole('button', { name: 'Delete generation' }).click();
  await expect(page.getByText('Could not count what would be deleted')).toBeVisible({
    timeout: 60_000,
  });
  await shot(page, '09-delete-generation-dialog-error', false);
  await page.unroute('**/deletion-preview');
  await page.keyboard.press('Escape');
  await page.reload();

  // Delete it through the UI: lands on the list.
  await page.getByRole('button', { name: 'Delete generation' }).click();
  const d2 = page.getByRole('dialog');
  await d2.locator('input[name=confirmCode]').fill(s.code);
  await d2.locator('input[name=password]').fill(E2E.managerPassword);
  await d2.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(page).toHaveURL(/\/admin\/generations$/);
  await page.waitForTimeout(500);
  await shot(page, '10-after-delete-generations-list', false);
});

test('student danger zone: disabled with reason, allowed, dialog, error; student phone pages', async ({
  browser,
}) => {
  const s = await synced(admin);
  const listed = await studentRow(admin, s.students[0]);
  await page.goto(`/admin/students/${listed.id}`);
  await expect(page.getByRole('heading', { name: 'Danger zone' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete student' })).toBeDisabled();
  await page.getByRole('heading', { name: 'Danger zone' }).scrollIntoViewIfNeeded();
  await shot(page, '11-student-danger-disabled-listed-in-roster');

  // Student 003 removed from every tab, then synced: not listed, never used -> deletable.
  const dropped = s.students[2];
  editSheet(s.sheet, (x) => {
    for (const [name, grid] of Object.entries(x.tabs)) {
      if (name === '_meta') continue;
      x.tabs[name] = grid.filter((row) => row[0] !== dropped);
    }
  });
  clearLimits();
  const { jobId } = await ok(admin, 'POST', '/admin/sync', { scope: 'SOURCE', sourceId: s.sourceId });
  for (let i = 0; i < 200; i++) {
    const job = await ok(admin, 'GET', `/admin/sync/${jobId}`);
    if (!['QUEUED', 'RUNNING'].includes(job.status)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const row = await studentRow(admin, dropped);
  await page.goto(`/admin/students/${row.id}`);
  const delBtn = page.getByRole('button', { name: 'Delete student' });
  await expect(delBtn).toBeEnabled();
  await page.getByRole('heading', { name: 'Danger zone' }).scrollIntoViewIfNeeded();
  await shot(page, '12-student-danger-allowed');
  await delBtn.click();
  const d = page.getByRole('dialog');
  await expect(d.getByRole('button', { name: 'Delete permanently' })).toBeDisabled();
  await d.locator('input[name=confirmStudentId]').fill(dropped);
  await expect(d.getByRole('button', { name: 'Delete permanently' })).toBeEnabled();
  await shot(page, '13-delete-student-dialog', false);
  await d.getByRole('button', { name: 'Cancel' }).click();

  // Error state of the deletion check.
  await page.route('**/deletion-check', (route) =>
    route.fulfill({ status: 500, body: '{"error":{"code":"INTERNAL","message":"x"}}' }),
  );
  await page.reload();
  await page.getByRole('heading', { name: 'Danger zone' }).scrollIntoViewIfNeeded();
  await page.waitForTimeout(20_000);
  await shot(page, '14-student-danger-error');
  await page.unroute('**/deletion-check');

  // A signed-in student: disabled with SIGNED_IN; then the generation graduates and the student
  // still sees released results on a phone.
  const student = await activate(browser, admin, s.students[1]);
  const signed = await studentRow(admin, s.students[1]);
  await page.goto(`/admin/students/${signed.id}`);
  await expect(page.getByRole('button', { name: 'Delete student' })).toBeDisabled();
  await page.getByRole('heading', { name: 'Danger zone' }).scrollIntoViewIfNeeded();
  await shot(page, '15-student-danger-disabled-signed-in');

  await sql(`UPDATE generations SET end_date = '${pnDay(-1)}' WHERE id = '${s.generationId}'`);
  const phone = await browser.newContext({
    viewport: { width: 375, height: 812 },
    isMobile: true,
    hasTouch: true,
  });
  const p = await phone.newPage();
  clearLimits();
  await p.goto('/login');
  await p.getByLabel(/Username or student ID/).fill(s.students[1]);
  await p.locator('input[name=password]').fill(NEW_PASSWORD);
  await p.getByRole('button', { name: 'Sign in' }).click();
  await p.waitForURL(/\/student/);
  await p.waitForTimeout(1000);
  await shot(p, '16-student-home-graduated-phone');
  await p.goto('/student/results');
  await p.waitForTimeout(1500);
  await expect(p.getByText(/Logic|Science|Term 1/).first()).toBeVisible();
  await shot(p, '17-student-results-graduated-phone');
  // One session per user: the phone sign-in ended the earlier API session (expected 401).
  expect((await call(student, 'GET', '/student/me/results')).status()).toBe(401);
  await phone.close();
  await student.context.close();
});

test('timing: delete a GEN2027-sized generation (API and DB function)', async () => {
  test.setTimeout(600_000);
  // Another generation that must stay unchanged.
  const keep = await synced(admin);
  const TABLES = [
    'generations', 'terms', 'term_programs', 'term_classes', 'grade_scales', 'grade_bands',
    'students', 'student_terms', 'student_term_issues', 'course_offerings', 'offering_programs',
    'assessment_criteria', 'grading_schemes', 'grading_scheme_items', 'enrollments',
    'assessment_scores', 'assessment_score_revisions', 'google_sheet_sources', 'sheet_tab_mappings',
    'sheet_column_mappings', 'sheet_previews', 'sync_jobs', 'sync_errors', 'transcript_exports',
    'generation_chats', 'chat_notifications', 'chat_link_codes',
  ];
  const snapshot = () =>
    Object.fromEntries(
      TABLES.map((t) => [
        t,
        sql(`SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '') FROM ${t} x`),
      ]),
    );
  const studentUsers = () =>
    sql(`SELECT count(*) || ':' || md5(coalesce(string_agg(u.id || u.username || u.password_hash, '|' ORDER BY u.id), '')) FROM users u WHERE role = 'STUDENT'`);
  const before = snapshot();
  const beforeUsers = studentUsers();
  const auditBefore = Number(sql('SELECT count(*) FROM audit_logs'));

  const seeds: Record<string, unknown> = {};
  const gens: Record<string, string> = {};
  for (const code of ['GENPERFA', 'GENPERFB']) {
    const g = await ok(admin, 'POST', '/admin/generations', {
      code,
      name: `Perf ${code}`,
      startDate: '2026-11-02',
    });
    gens[code] = g.id;
    const out = spawnSync(
      process.execPath,
      ['test/qa/generation-delete-timing.mjs', code, E2E.managerUser],
      {
        cwd: path.join(ROOT, 'apps', 'api'),
        env: { ...process.env, DATABASE_URL: process.env['TEST_DATABASE_URL'] },
        encoding: 'utf8',
      },
    );
    expect(out.status, out.stderr).toBe(0);
    seeds[code] = JSON.parse(out.stdout.trim().split('\n').pop()!);
    await ok(admin, 'POST', `/admin/generations/${g.id}/archive`);
  }
  timing['seeded'] = seeds;
  const preview = await ok(admin, 'GET', `/admin/generations/${gens['GENPERFA']}/deletion-preview`);
  timing['previewCounts'] = preview.counts;

  // B: through the web app's /api proxy, as the browser does, timed.
  clearLimits();
  let t0 = Date.now();
  const viaWeb = await call(admin, 'DELETE', `/admin/generations/${gens['GENPERFB']}`, {
    confirmCode: 'GENPERFB',
    password: E2E.managerPassword,
  }).catch((e: Error) => e);
  timing['viaWebWallClockMs'] = Date.now() - t0;
  timing['viaWebResult'] =
    viaWeb instanceof Error ? viaWeb.message.slice(0, 300) : `${viaWeb.status()} ${(await viaWeb.text()).slice(0, 300)}`;
  timing['auditAfterB'] = sql(
    `SELECT count(*) FROM audit_logs WHERE action = 'generation.deleted'`,
  );

  // A: straight to the API (no web proxy), timed.
  clearLimits();
  const direct = await pwRequest.newContext({ baseURL: API_URL });
  const login = await direct.post('/api/v1/auth/login', {
    headers: { Origin: WEB_URL },
    data: { identifier: E2E.managerUser, password: E2E.managerPassword },
  });
  expect(login.status()).toBe(200);
  const csrf = decodeURIComponent(
    (await direct.storageState()).cookies.find((c) => c.name === 'ssrs_csrf')!.value,
  );
  t0 = Date.now();
  const res = await direct.fetch(`/api/v1/admin/generations/${gens['GENPERFA']}`, {
    method: 'DELETE',
    headers: { Origin: WEB_URL, 'X-CSRF-Token': csrf },
    data: { confirmCode: 'GENPERFA', password: E2E.managerPassword },
    timeout: 300_000,
  });
  timing['apiDirectWallClockMs'] = Date.now() - t0;
  const text = await res.text();
  timing['apiDirectStatus'] = res.status();
  timing['apiDirectBody'] = text.slice(0, 2000);
  timing['auditAfterA'] = sql(
    `SELECT count(*) FROM audit_logs WHERE action = 'generation.deleted'`,
  );

  // Whatever is left: the owner function directly, timed inside PostgreSQL.
  const adminId = sql(`SELECT id FROM users WHERE username = '${E2E.managerUser}'`);
  for (const code of ['GENPERFA', 'GENPERFB']) {
    if (sql(`SELECT count(*) FROM generations WHERE code = '${code}'`) === '0') continue;
    const ms = sql(
      `WITH t AS (SELECT clock_timestamp() AS s), r AS (SELECT ssrs_delete_generation('${gens[code]}'::uuid, '${adminId}'::uuid, '127.0.0.1', 'qa-timing', NULL) AS out FROM t) SELECT round(extract(epoch FROM (clock_timestamp() - t.s)) * 1000) FROM t, r`,
    );
    timing[`dbFunctionMs_${code}`] = Number(ms);
  }
  expect(sql(`SELECT count(*) FROM generations WHERE code IN ('GENPERFA','GENPERFB')`)).toBe('0');
  const after = snapshot();
  const diffs = TABLES.filter((t) => before[t] !== after[t]).map((t) => `${t}: ${before[t]} -> ${after[t]}`);
  timing['otherTablesChanged'] = diffs;
  timing['studentUsersUnchanged'] = studentUsers() === beforeUsers;
  timing['auditRows'] = { before: auditBefore, after: Number(sql('SELECT count(*) FROM audit_logs')) };
  timing['generationDeletedAudits'] = sql(
    `SELECT count(*) FROM audit_logs WHERE action = 'generation.deleted'`,
  );
  timing['keptGeneration'] = keep.code;
  console.log(`QA_TIMING ${JSON.stringify(timing)}`);
  expect(diffs).toEqual([]);
  expect(timing['studentUsersUnchanged']).toBe(true);
});

test.afterAll(() => {
  console.log(`QA_RESULT ${JSON.stringify(timing)}`);
  void unique;
});
