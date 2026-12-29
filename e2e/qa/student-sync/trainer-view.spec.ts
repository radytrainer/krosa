import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ROOT, serviceEnv } from '../../support/stack.js';
import { testPassword } from '../../support/credentials.js';
import {
  apiLogin,
  asAdmin,
  call,
  editSheet,
  ok,
  studentRow,
  synced,
  type Scenario,
  type Session,
} from '../manual/support.js';

/**
 * QA (decisions.md RO12): the academic pages a Trainer views, on a term really synced from a
 * synthetic sheet and not released. Each page at laptop and phone width: no refused request, no
 * sideways scroll, no dead link; then the student sync started from the academic student page.
 * Screenshots: .claude/scratch/trainer-shots. Runs with playwright.student-sync.config.ts.
 */
type Cell = string | number | null;
const TRAINER = 'qa.view.trainer';
const SHOTS = path.join(ROOT, '.claude', 'scratch', 'trainer-shots');
const WIDTHS = [
  ['laptop', 1366, 900],
  ['phone', 390, 844],
] as const;

test.describe.configure({ mode: 'serial' });

let manager: Session;
let trainer: Session;
let page: Page;
let s: Scenario;
let code: string;
let studentId: string;
let subjectPath: string;
const refused: string[] = [];

const dialog = () => page.getByRole('dialog');
async function open(url: string) {
  await page.goto(url);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  // Not networkidle: the page keeps one live connection open.
  await page.waitForTimeout(1_000);
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
}

test.beforeAll(async ({ browser }) => {
  manager = await asAdmin(browser);
  s = await synced(manager, { release: false });
  code = s.students[0];
  studentId = (await studentRow(manager, code)).id;
  const { subjects } = (await ok(
    manager,
    'GET',
    `/admin/monitoring/terms/${s.generationId}/1/subjects`,
  )) as { subjects: { subjectId: string }[] };
  subjectPath = `/admin/monitoring/${s.generationId}/1/${subjects[0]!.subjectId}`;
  const run = spawnSync(
    process.execPath,
    [
      'apps/api/dist/cli/create-admin.js',
      ...['--username', TRAINER, '--display-name', 'QA View Trainer', '--role', 'trainer'],
    ],
    { cwd: ROOT, env: serviceEnv(), input: testPassword(TRAINER), encoding: 'utf8' },
  );
  expect(run.status, run.stderr || run.stdout).toBe(0);
  trainer = await apiLogin(browser, TRAINER, testPassword(TRAINER));
  page = trainer.page;
  page.on('response', (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.startsWith('/api/v1/') && r.status() >= 400) {
      refused.push(`${r.status()} ${pathname}`);
    }
  });
});
test.afterAll(async () => {
  for (const x of [manager, trainer]) await x?.context.close();
});

for (const [name, width, height] of WIDTHS) {
  test(`the Trainer's pages at ${name} width`, async () => {
    await page.setViewportSize({ width, height });
    const pages: [string, string][] = [
      ['dashboard', '/admin'],
      ['generations', '/admin/generations'],
      ['generation', `/admin/generations/${s.generationId}`],
      ['term', `/admin/terms/${s.termId}`],
      ['students', '/admin/students'],
      ['student', `/admin/students/${studentId}`],
      ['monitoring', `/admin/monitoring?generation=${s.generationId}&term=1`],
      ['subject', subjectPath],
    ];
    const wide: string[] = [];
    const links = new Set<string>();
    for (const [shot, url] of pages) {
      await open(url);
      await page.screenshot({ path: path.join(SHOTS, `${name}-${shot}.png`), fullPage: true });
      const scroll = await page.evaluate<number>('document.documentElement.scrollWidth');
      if (scroll > width) wide.push(`${shot} ${scroll}`);
      const hrefs = await page
        .locator('a[href^="/admin"]')
        .evaluateAll((all) =>
          all.map((a) =>
            (a as unknown as { getAttribute(n: string): string }).getAttribute('href'),
          ),
        );
      for (const href of hrefs) links.add(href);
    }
    expect(wide).toEqual([]);

    // Every link shown leads to its page, never back to Follow-up.
    const dead: string[] = [];
    if (name === 'laptop') {
      for (const href of links) {
        await open(href);
        const at = new URL(page.url()).pathname;
        if (at !== href.split(/[?#]/)[0]) dead.push(`${href} -> ${at}`);
      }
      expect(links.size).toBeGreaterThan(8);
    }
    expect(dead).toEqual([]);
    expect(refused).toEqual([]);
  });
}

test('the student page: unreleased marks, and the sync of one student works from there', async () => {
  await page.setViewportSize({ width: 1366, height: 900 });
  editSheet(s.sheet, (x) => {
    (x.tabs['ENG'] as Cell[][]).find((r) => r[0] === code)![5] = 61;
  });
  await open(`/admin/students/${studentId}`);
  await expect(page.getByText('ENG', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Hidden from student').first()).toBeVisible();
  await page.getByRole('button', { name: 'Sync this student in Term 1' }).click();
  await expect(dialog().getByRole('table', { name: 'Changes' })).toContainText('61');
  await page.screenshot({ path: path.join(SHOTS, 'laptop-sync-dialog.png') });
  await dialog()
    .getByRole('button', { name: /^Sync 1 change$/ })
    .click();
  await expect(page.getByText(`Student ${code} synced in Term 1.`)).toBeVisible({
    timeout: 60_000,
  });
  await expect(dialog()).toHaveCount(0);
  expect(refused).toEqual([]);

  // The dashboard now lists that sync without saying whose it was.
  await open('/admin');
  await expect(page.getByRole('row').filter({ hasText: 'One student' })).toHaveCount(1);
  await expect(page.getByRole('main')).not.toContainText(code);
  expect(refused).toEqual([]);
});

test('a sheet the service account cannot open: whom to ask, no address', async () => {
  // The manual reader answers with this failure code from now on.
  editSheet(s.sheet, (x) => {
    x.fail = 'SHEET_NOT_SHARED';
  });
  await open(`/admin/students/${studentId}`);
  await page.getByRole('button', { name: 'Sync this student in Term 1' }).click();
  await expect(dialog()).toContainText(
    'The spreadsheet is not shared with the service account. Ask a Manager or Coordinator.',
  );
  await expect(dialog()).not.toContainText(/share it|gserviceaccount|@/i);
  await page.screenshot({ path: path.join(SHOTS, 'laptop-sheet-unreadable.png') });
  editSheet(s.sheet, (x) => {
    delete x.fail;
  });
});

test('invalid input and writes from the browser session are refused', async () => {
  const none = '00000000-0000-4000-8000-000000000000';
  const status = async (method: string, url: string, body?: object) =>
    (await call(trainer, method, url, body)).status();
  expect(await status('GET', '/admin/students/not-an-id')).toBe(400);
  expect(await status('GET', `/admin/students/${none}`)).toBe(404);
  expect(await status('GET', `/admin/generations/${none}`)).toBe(404);
  expect(await status('GET', `/admin/monitoring/terms/${s.generationId}/9/subjects`)).toBe(400);
  expect(await status('GET', '/admin/students?pageSize=100000')).toBe(400);
  // A term with nothing in it is an empty answer, not an error.
  expect(await status('GET', `/admin/monitoring/terms/${s.generationId}/5/subjects`)).toBe(200);
  expect(await status('POST', `/admin/terms/${s.termId}/release`, { visible: true })).toBe(403);
  expect(await status('PATCH', `/admin/students/${studentId}/name`, { fullName: 'X Y' })).toBe(403);
  await open(`/admin/monitoring?generation=${s.generationId}&term=5`);
  await expect(page.getByText('Could not load this data')).toHaveCount(0);
});
