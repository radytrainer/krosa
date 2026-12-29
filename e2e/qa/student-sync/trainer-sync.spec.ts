import { spawnSync } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';
import { ROOT, serviceEnv } from '../../support/stack.js';
import { testPassword } from '../../support/credentials.js';
import {
  apiLogin,
  asAdmin,
  clearLimits,
  editSheet,
  ok,
  studentRow,
  synced,
  type Scenario,
  type Session,
} from '../manual/support.js';

/**
 * QA (decisions.md FC9, RO10, FUP-05): a Trainer syncs one student from the Follow-up student
 * page, with the real worker, and the page follows the job through
 * /admin/followup/student-syncs/:jobId. Term 1 is not released, so the marks appear in the preview
 * only. Runs with playwright.student-sync.config.ts; synthetic sheet, invented IDs.
 */
type Cell = string | number | null;
const TRAINER = 'qa.sync.trainer';

test.describe.configure({ mode: 'serial' });

let manager: Session;
let trainer: Session;
let page: Page;
let s: Scenario;
let code: string;
let studentId: string;

const setMark = (mark: number) =>
  editSheet(s.sheet, (x) => {
    (x.tabs['ENG'] as Cell[][]).find((r) => r[0] === code)![5] = mark;
  });
const dialog = () => page.getByRole('dialog');

test.beforeAll(async ({ browser }) => {
  manager = await asAdmin(browser);
  s = await synced(manager, { release: false });
  code = s.students[0];
  studentId = (await studentRow(manager, code)).id;
  const run = spawnSync(
    process.execPath,
    [
      'apps/api/dist/cli/create-admin.js',
      ...['--username', TRAINER, '--display-name', 'QA Sync Trainer', '--role', 'trainer'],
    ],
    { cwd: ROOT, env: serviceEnv(), input: testPassword(TRAINER), encoding: 'utf8' },
  );
  expect(run.status, run.stderr || run.stdout).toBe(0);
  trainer = await apiLogin(browser, TRAINER, testPassword(TRAINER));
  page = trainer.page;
});
test.afterAll(async () => {
  for (const x of [manager, trainer]) await x?.context.close();
});

test('a trainer syncs a student: preview, real job, followed by the follow-up route only', async () => {
  const requests: string[] = [];
  const refused: string[] = [];
  page.on('response', (r) => {
    const { pathname } = new URL(r.url());
    if (!pathname.startsWith('/api/v1/admin/')) return;
    requests.push(pathname.replace('/api/v1/admin/', ''));
    if (r.status() >= 400) refused.push(`${r.status()} ${pathname}`);
  });
  setMark(61);
  await page.goto(`/admin/followup/students/${studentId}`);
  await expect(page.getByText('ENG', { exact: true })).toHaveCount(0); // not released
  clearLimits();
  await page.getByRole('button', { name: 'Sync this student in Term 1' }).click();
  await expect(dialog().getByRole('table', { name: 'Changes' })).toContainText('61');
  clearLimits();
  await dialog()
    .getByRole('button', { name: /^Sync 1 change$/ })
    .click();
  await expect(page.getByText(`Student ${code} synced in Term 1.`)).toBeVisible({
    timeout: 60_000,
  });
  await expect(dialog()).toHaveCount(0);

  const jobs = requests.filter((p) => p.startsWith('followup/student-syncs/'));
  expect(jobs.length).toBeGreaterThan(0);
  expect(requests.filter((p) => /^(sync|sources|monitoring|dashboard)/.test(p))).toEqual([]);
  expect(refused).toEqual([]);
  const job = await ok(manager, 'GET', `/admin/sync/${jobs[0]!.split('/').at(-1)}`);
  expect(job).toMatchObject({ status: 'SUCCEEDED', student: { studentCode: code } });

  // Stored, still not released: the page shows no mark, and a new preview finds nothing.
  await expect(page.getByText('ENG', { exact: true })).toHaveCount(0);
  clearLimits();
  await page.getByRole('button', { name: 'Sync this student in Term 1' }).click();
  await expect(dialog().getByText('Nothing to change: the sheet matches.')).toBeVisible();
  await page.keyboard.press('Escape');
});

test('the sheet changes after the preview: plain words, no link to the job page', async () => {
  setMark(62);
  await page.goto(`/admin/followup/students/${studentId}`);
  clearLimits();
  await page.getByRole('button', { name: 'Sync this student in Term 1' }).click();
  const confirm = dialog().getByRole('button', { name: /^Sync 1 change$/ });
  await expect(confirm).toBeVisible();
  setMark(63);
  clearLimits();
  await confirm.click();
  await expect(dialog().getByText('The sheet changed', { exact: true })).toBeVisible();
  await expect(dialog().getByRole('link', { name: 'View the sync job' })).toHaveCount(0);
});
