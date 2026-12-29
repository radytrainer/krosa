/* eslint-disable no-console -- QA evidence is printed for the report */
import { spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { applyGradeDefaults, applyTermDefaults, createPrismaClient } from '@ssrs/database';
import { assertTestDatabaseUrl } from '@ssrs/database/testing';
import { loadRootEnv } from '@ssrs/shared/node';
import { testPassword } from '../../support/credentials.js';
import { EICAR, docx, pdf, png } from '../../support/files.js';
import {
  E2E,
  FOLLOWUP_FILES_DIR,
  ROOT,
  WEB_URL,
  assertPortFree,
  serviceEnv,
  start,
  stop,
  waitForUrl,
} from '../../support/stack.js';

/**
 * QA acceptance of the photo and files on a card: what the e2e spec leaves out. Own generation
 * (QFF2027, made-up students) in ssrs_test. Steps share state and run in order.
 */
test.describe.configure({ mode: 'serial' });

const SHOTS = path.join(ROOT, '.claude', 'scratch', 'files-shots');
const GEN = { code: 'QFF2027', name: 'QA files 2027' };
const TRAINER = 'qa.files.trainer';
const COORDINATOR = 'qa.files.coordinator';
const SCANNED = { timeout: 60_000 };
const KHMER = 'របាយការណ៍តាមដាននិស្សិត ឆមាសទី១.docx';
const API_MODULES = createRequire(path.join(ROOT, 'apps/api/package.json'));

interface SharpImage {
  jpeg(): SharpImage;
  withExif(exif: object): SharpImage;
  metadata(): Promise<Record<string, unknown>>;
  toBuffer(): Promise<Buffer>;
}
const sharp = API_MODULES('sharp') as (input: unknown) => SharpImage;
interface Zip {
  file(name: string, data: string): void;
  generateAsync(o: object): Promise<Buffer>;
}
const JSZip = API_MODULES('jszip') as new () => Zip;

const studentIds: string[] = [];
const cards: string[] = [];
let generationId = '';
let trainer: Page;
let manager: Page;

const db = () => {
  loadRootEnv();
  return createPrismaClient({
    connectionString: assertTestDatabaseUrl(process.env['TEST_DATABASE_URL']),
    poolMax: 1,
  });
};
async function withDb<T>(run: (p: ReturnType<typeof db>) => Promise<T>): Promise<T> {
  const p = db();
  try {
    return await run(p);
  } finally {
    await p.$disconnect();
  }
}

/** A JPEG with a camera, a GPS position and a rotation flag, as a phone writes it. */
const phonePhoto = (r: number, b: number) =>
  sharp({ create: { width: 900, height: 1200, channels: 3, background: { r, g: 120, b } } })
    .jpeg()
    .withExif({
      IFD0: { Make: 'QACAM', Copyright: 'QASECRET' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '11/1 33/1 0/1' },
    })
    .toBuffer();

/** A compressed workbook with the parts a real one has, and a link to a website. */
function xlsx(): Promise<Buffer> {
  const zip = new JSZip();
  const ns = 'http://schemas.openxmlformats.org';
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  zip.file(
    '[Content_Types].xml',
    `${head}<Types xmlns="${ns}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
  );
  const rel = (id: string, type: string, target: string, mode = '') =>
    `<Relationship Id="${id}" Type="${ns}/officeDocument/2006/relationships/${type}" Target="${target}"${mode}/>`;
  const rels = (x: string) =>
    `${head}<Relationships xmlns="${ns}/package/2006/relationships">${x}</Relationships>`;
  zip.file('_rels/.rels', rels(rel('rId1', 'officeDocument', 'xl/workbook.xml')));
  zip.file(
    'xl/workbook.xml',
    `${head}<workbook xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships"><sheets><sheet name="Plan" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  );
  zip.file('xl/_rels/workbook.xml.rels', rels(rel('rId1', 'worksheet', 'worksheets/sheet1.xml')));
  zip.file(
    'xl/worksheets/sheet1.xml',
    `${head}<worksheet xmlns="${ns}/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`,
  );
  zip.file(
    'xl/worksheets/_rels/sheet1.xml.rels',
    rels(rel('rId1', 'hyperlink', 'https://example.org/', ' TargetMode="External"')),
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function createStaff(username: string, name: string, role: string) {
  const run = spawnSync(
    process.execPath,
    [
      'apps/api/dist/cli/create-admin.js',
      ...['--username', username, '--display-name', name, '--role', role],
    ],
    { cwd: ROOT, env: serviceEnv(), input: testPassword(username), encoding: 'utf8' },
  );
  if (run.status !== 0) throw new Error(`create-admin failed: ${run.stderr || run.stdout}`);
}

async function signIn(browser: Browser, username: string, password: string, origin = WEB_URL) {
  const page = await (await browser.newContext({ baseURL: origin })).newPage();
  await page.goto('/login');
  await page.getByLabel(/Username or student ID/).fill(username);
  await page.locator('input[name=password]').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/login/);
  return page;
}

async function api(page: Page, method: string, url: string, data?: unknown, origin = WEB_URL) {
  const cookies = await page.context().cookies();
  return page.request.fetch(`/api/v1${url}`, {
    method,
    headers: {
      Origin: origin,
      'X-CSRF-Token': cookies.find((c) => c.name === 'ssrs_csrf')?.value ?? '',
    },
    ...(data === undefined ? {} : { data }),
  });
}

const list = (page: Page) => page.getByRole('list', { name: 'Files', exact: true });
const row = (l: Locator, name: string) => l.getByRole('listitem').filter({ hasText: name });
const photo = (page: Page) => page.getByRole('img', { name: /^Photo of/ });
const uploadButton = (page: Page) => page.getByRole('button', { name: 'Upload file' });
const refusal = (page: Page) => page.getByRole('alert').filter({ hasText: 'Not uploaded' });
/** On both pages together. */
const refusals = async () => (await refusal(trainer).count()) + (await refusal(manager).count());
const open = (page: Page, i: number) => page.goto(`/admin/followup/cards/${cards[i]}`);

async function pick(page: Page, button: Locator, name: string, buffer: Buffer, mimeType = '') {
  const chooser = page.waitForEvent('filechooser');
  await button.click();
  await (await chooser).setFiles({ name, mimeType, buffer });
}

/** Laptop and phone; says when something is wider than the screen. */
async function shots(page: Page, name: string, full = true) {
  for (const [label, width, height] of [
    ['laptop', 1366, 768],
    ['phone', 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOTS, `${name}-${label}.png`), fullPage: full });
    const wide = await page.evaluate<number>('document.documentElement.scrollWidth');
    expect.soft(wide, `${name} at ${width}`).toBeLessThanOrEqual(width);
  }
  await page.setViewportSize({ width: 1366, height: 768 });
}

/** Chooses from the "…" menu of a file (or of the photo). */
async function act(from: Page | Locator, page: Page, item: string) {
  await from
    .getByRole('button', { name: from === page ? 'Photo actions' : /^Actions for/ })
    .click();
  await page.getByRole('menuitem', { name: item }).click();
}

async function download(page: Page, r: Locator) {
  const wait = page.waitForEvent('download');
  await act(r, page, 'Download');
  const d = await wait;
  return { name: d.suggestedFilename(), bytes: readFileSync(await d.path()) };
}

test.beforeAll(async ({ browser }) => {
  await withDb(async (p) => {
    const gen = await p.generation.create({
      data: {
        ...GEN,
        startDate: new Date('2030-01-07'),
        terms: { create: [1, 2, 3, 4, 5].map((n) => ({ number: n, name: `Term ${n}` })) },
      },
    });
    generationId = gen.id;
    await applyTermDefaults(p, gen.id);
    await applyGradeDefaults(p, gen.id);
    for (const n of [1, 2, 3, 4]) {
      const user = await p.user.create({
        data: {
          username: `QFF-000${n}`,
          role: 'STUDENT',
          status: 'PENDING',
          passwordHash: '!locked:qa',
        },
      });
      const s = await p.student.create({
        data: {
          studentCode: `QFF-000${n}`,
          userId: user.id,
          generationId: gen.id,
          fullName: `QFF Student 00${n}`,
        },
      });
      studentIds.push(s.id);
    }
  });
  createStaff(TRAINER, 'QA Trainer', 'trainer');
  createStaff(COORDINATOR, 'QA Coordinator', 'coordinator');
  trainer = await signIn(browser, TRAINER, testPassword(TRAINER));
  manager = await signIn(browser, E2E.managerUser, E2E.managerPassword);
  for (const studentId of studentIds) {
    const res = await api(trainer, 'POST', '/admin/followup/cards', {
      studentId,
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Made-up reason' }] }],
      },
    });
    expect(res.status()).toBe(201);
    cards.push(((await res.json()) as { id: string }).id);
  }
});
test.afterAll(async () => {
  for (const page of [trainer, manager]) await page?.context().close();
});

test('1. trainer: a phone photo and every file type become Ready and download right', async () => {
  await open(trainer, 0);
  await expect(trainer.getByText('No files yet')).toBeVisible();
  await shots(trainer, '01-trainer-empty');

  const portrait = await phonePhoto(40, 160);
  expect(portrait.includes('QASECRET')).toBe(true);
  await pick(
    trainer,
    trainer.getByRole('button', { name: 'Add photo' }),
    'IMG_1.JPG',
    portrait,
    'image/jpeg',
  );
  await expect(trainer.getByText('Checking the photo for viruses')).toBeVisible();

  const jpeg = await phonePhoto(200, 20);
  const realWord = readFileSync(
    path.join(ROOT, 'packages/transcript/template/transcript.base.docx'),
  );
  const sent: [string, Buffer, string][] = [
    [KHMER, realWord, 'Word'],
    ['attendance.xlsx', await xlsx(), 'Excel'],
    ['letter.pdf', pdf({ text: 'made-up letter' }), 'PDF'],
    ['scan.jpg', jpeg, 'JPEG image'],
    ['diagram.png', png(500, [10, 140, 60]), 'PNG image'],
  ];
  for (const [name, bytes, type] of sent) {
    await pick(trainer, uploadButton(trainer), name, bytes);
    await expect(row(list(trainer), name)).toContainText(type);
  }
  await shots(trainer, '02-trainer-checking');
  for (const [name, bytes] of sent) {
    const r = row(list(trainer), name);
    await expect(r).toContainText('Ready', SCANNED);
    const got = await download(trainer, r);
    expect(got.name).toBe(name);
    if (/\.(jpg|png)$/.test(name)) {
      expect(got.bytes.includes('QASECRET')).toBe(false);
      const meta = await sharp(got.bytes).metadata();
      expect(meta['exif']).toBeUndefined();
      expect(meta['format']).toBe(name.endsWith('jpg') ? 'jpeg' : 'png');
    } else {
      expect(got.bytes.equals(bytes), name).toBe(true);
    }
  }
  await expect(photo(trainer)).toHaveJSProperty('naturalHeight', 1200, SCANNED);
  await expect(trainer.getByRole('button', { name: 'Photo actions' })).toHaveCount(0);
  await shots(trainer, '03-trainer-ready');
});

test('2. refusals in words; EICAR and a storage failure stay as rows', async () => {
  await open(trainer, 1);
  const b = uploadButton(trainer);
  const ole = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(2048)]);
  const cases: [string, Buffer, RegExp][] = [
    ['macro.docm', docx({ macros: true }), /macros/],
    ['macro-renamed.docx', docx({ macros: true }), /macros/],
    ['old.doc', ole, /old \.doc or \.xls/],
    ['old-renamed.docx', ole, /old \.doc or \.xls/],
    ['too-big.pdf', pdf({ bytes: 10 * 1024 * 1024 + 1 }), /over 10 MB/],
    ['way-too-big.pdf', pdf({ bytes: 30 * 1024 * 1024 }), /over 10 MB/],
    ['empty.pdf', Buffer.alloc(0), /empty/],
    ['cut-off.jpg', (await phonePhoto(1, 1)).subarray(0, 900), /cannot be read/],
  ];
  for (const [name, bytes, words] of cases) {
    await pick(trainer, b, name, bytes);
    await expect(refusal(trainer), name).toContainText(words);
    await expect(b).toBeEnabled();
    if (name === 'old-renamed.docx') await shots(trainer, '04-refused-type');
  }
  await pick(trainer, trainer.getByRole('button', { name: 'Add photo' }), 'cv.pdf', pdf());
  await expect(refusal(trainer).filter({ hasText: 'JPEG or PNG image' })).toBeVisible();
  await expect(list(trainer)).toHaveCount(0);
  await open(trainer, 1); // the refusal of the photo stays until the next photo

  await pick(trainer, b, 'infected.docx.pdf', pdf({ text: EICAR }));
  const infected = row(list(trainer), 'infected.docx.pdf');
  await expect(infected).toContainText('Blocked: a virus was found', SCANNED);
  await expect(infected.getByRole('button')).toHaveCount(0);
  const { files } = (await (
    await api(trainer, 'GET', `/admin/followup/cards/${cards[1]}/files`)
  ).json()) as { files: { id: string }[] };
  const id = files[0]!.id;
  for (const [m, u] of [
    ['POST', 'download'],
    ['GET', 'content'],
    ['GET', 'photo'],
  ] as const) {
    const s = (await api(trainer, m, `/admin/followup/files/${id}/${u}`)).status();
    expect(s, u).toBeGreaterThanOrEqual(404);
  }
  await expect
    .poll(() => existsSync(path.join(FOLLOWUP_FILES_DIR, 'followup', id)), SCANNED)
    .toBe(false);

  // The storage stops working: the folder is a file for a moment.
  const dir = path.join(FOLLOWUP_FILES_DIR, 'followup');
  renameSync(dir, `${dir}-aside`);
  writeFileSync(dir, '');
  try {
    await pick(trainer, b, 'unlucky.pdf', pdf());
    await expect(refusal(trainer)).toContainText('storage does not answer');
  } finally {
    rmSync(dir);
    renameSync(`${dir}-aside`, dir);
  }
  await expect(row(list(trainer), 'unlucky.pdf')).toContainText('Could not be stored or checked');
  await shots(trainer, '05-blocked-failed');
});

test('3. a slow upload shows progress; leaving in the middle leaves nothing', async () => {
  const cdp = await trainer.context().newCDPSession(trainer);
  await cdp.send('Network.enable');
  const slow = (uploadThroughput: number) =>
    cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput,
    });
  await open(trainer, 2);
  await slow(500 * 1024);
  await pick(trainer, uploadButton(trainer), 'slow.pdf', pdf({ bytes: 9 * 1024 * 1024 }));
  await expect(trainer.getByText(/^Uploading “slow\.pdf”/)).toBeVisible();
  await trainer.waitForTimeout(4_000);
  await expect(uploadButton(trainer)).toBeDisabled();
  await shots(trainer, '06-uploading');
  await trainer.reload();
  await slow(-1);
  await trainer.waitForTimeout(1_500);
  await trainer.reload();
  await expect(trainer.getByText('No files yet')).toBeVisible();
  // The slot is free again.
  await pick(trainer, uploadButton(trainer), 'after.pdf', pdf());
  await expect(row(list(trainer), 'after.pdf')).toBeVisible();
  await expect(refusal(trainer)).toHaveCount(0);
});

test('4. two people at once: two files, two photos, one place left', async () => {
  await Promise.all([open(trainer, 2), open(manager, 2)]);
  await Promise.all([
    pick(trainer, uploadButton(trainer), 'same-name.pdf', pdf({ text: 'trainer' })),
    pick(manager, uploadButton(manager), 'same-name.pdf', pdf({ text: 'manager' })),
  ]);
  for (const page of [trainer, manager]) {
    await expect(row(list(page), 'same-name.pdf')).toHaveCount(2, SCANNED);
    await expect(
      row(list(page), 'same-name.pdf')
        .filter({ hasText: 'Ready' })
        .getByRole('button', { name: /^Actions for/ }),
    ).toHaveCount(2, SCANNED);
  }

  const add = (p: Page) => p.getByRole('button', { name: 'Add photo' });
  const [a, b] = [await phonePhoto(10, 10), await phonePhoto(250, 250)];
  await Promise.all([
    pick(trainer, add(trainer), 'a.jpg', a, 'image/jpeg'),
    pick(manager, add(manager), 'b.jpg', b, 'image/jpeg'),
  ]);
  await expect.poll(refusals).toBe(1);
  const lost = (await refusal(trainer).count()) ? trainer : manager;
  const said = await refusal(lost).innerText();
  console.log(`second photo at once: ${said.replaceAll('\n', ' | ')}`);
  await expect.soft(refusal(lost)).toContainText('This card already has a photo');
  await expect.poll(refusals).toBe(1);
  for (const page of [trainer, manager]) await expect(photo(page)).toBeVisible(SCANNED);
  await shots(lost, '07-second-photo');

  // 19 files: one place, two people.
  await withDb(async (p) => {
    const have = await p.followupAttachment.count({
      where: { cardId: cards[2]!, kind: 'FILE', deletedAt: null },
    });
    const by = await p.user.findUniqueOrThrow({ where: { username: TRAINER } });
    await p.followupAttachment.createMany({
      data: Array.from({ length: 19 - have }, (_, i) => ({
        cardId: cards[2]!,
        kind: 'FILE' as const,
        status: 'CLEAN' as const,
        fileName: `filler-${i + 1}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: 1000,
        uploadedBy: by.id,
      })),
    });
  });
  // Both pages as they were loaded with 19 files, without the refusal of the photo.
  await Promise.all([open(trainer, 2), open(manager, 2)]);
  await Promise.all([
    pick(trainer, uploadButton(trainer), 'last-t.pdf', pdf()),
    pick(manager, uploadButton(manager), 'last-m.pdf', pdf()),
  ]);
  await expect.poll(refusals).toBe(1);
  const late = (await refusal(trainer).count()) ? trainer : manager;
  await expect(refusal(late)).toContainText('already has 20 files');
  await expect(list(late).getByRole('listitem')).toHaveCount(20);
  await expect(uploadButton(late)).toBeDisabled();
  await shots(late, '08-twenty-files');
  const n = await withDb((p) =>
    p.followupAttachment.count({ where: { cardId: cards[2]!, kind: 'FILE', deletedAt: null } }),
  );
  expect(n).toBe(20);
});

test('5. manager replaces and deletes for good; dialogs', async () => {
  await open(manager, 0);
  await expect(photo(manager)).toBeVisible();
  const dialog = manager.getByRole('alertdialog');
  await act(manager, manager, 'Replace photo');
  await expect(dialog).toContainText('deleted for good');
  await shots(manager, '09-replace-dialog', false);
  await pick(
    manager,
    dialog.getByRole('button', { name: 'Choose a new photo' }),
    'new.png',
    png(600, [90, 30, 160]),
    'image/png',
  );
  await expect(photo(manager)).toHaveJSProperty('naturalWidth', 600, SCANNED);

  const khmer = row(list(manager), KHMER);
  await act(khmer, manager, 'Delete');
  await expect(dialog).toContainText(KHMER);
  await shots(manager, '10-delete-dialog', false);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(khmer).toBeVisible();
  await act(khmer, manager, 'Delete');
  await dialog.getByRole('button', { name: 'Delete file' }).click();
  await expect(khmer).toHaveCount(0);
  await expect(manager.getByText(/Deleted files|Restore/)).toHaveCount(0);

  await act(manager, manager, 'Delete photo');
  await shots(manager, '12-delete-photo-dialog', false);
  await dialog.getByRole('button', { name: 'Delete photo' }).click();
  await expect(manager.getByText('No photo', { exact: true })).toBeVisible();
  // The later tests look at a photo.
  await pick(
    manager,
    manager.getByRole('button', { name: 'Add photo' }),
    'IMG_1.JPG',
    await phonePhoto(40, 160),
    'image/jpeg',
  );
  await expect(photo(manager)).toHaveJSProperty('naturalHeight', 1200, SCANNED);
  await shots(manager, '13-manager-all');
});

test('6. storage off: no section, no photo, and the rest of the card works', async ({
  browser,
}) => {
  const [apiPort, webPort] = [4300, 3300];
  await assertPortFree(apiPort);
  await assertPortFree(webPort);
  const origin = `http://localhost:${webPort}`;
  const running: ChildProcess[] = [];
  let page: Page | undefined;
  try {
    running.push(
      start('api-off', ['apps/api/dist/main.js'], {
        ...serviceEnv(),
        API_PORT: String(apiPort),
        WEB_ORIGIN: origin,
        FOLLOWUP_FILES_STORAGE: '',
        FOLLOWUP_FILES_DIR: '',
      }),
      start(
        'web-off',
        [
          path.join(ROOT, 'apps/web/node_modules/next/dist/bin/next'),
          'start',
          '--port',
          String(webPort),
        ],
        {
          ...process.env,
          NODE_ENV: 'production',
          API_INTERNAL_URL: `http://localhost:${apiPort}`,
        },
        path.join(ROOT, 'apps/web'),
      ),
    );
    await waitForUrl(`http://localhost:${apiPort}/api/v1/health/ready`);
    await waitForUrl(`${origin}/api/v1/health`);
    page = await signIn(browser, COORDINATOR, testPassword(COORDINATOR), origin);
    await open(page, 0);
    await expect(page.getByRole('heading', { name: 'QFF Student 001' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Comments' })).toBeVisible();
    await page.waitForTimeout(1_500);
    await expect(page.getByRole('heading', { name: 'Files' })).toHaveCount(0);
    await expect(page.getByText('No photo')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /photo|Upload/ })).toHaveCount(0);
    await page.getByRole('button', { name: 'New comment' }).click();
    const box = page.getByRole('textbox', { name: 'New comment' });
    await box.fill('Made-up comment while files are off');
    await page.getByRole('button', { name: 'Add comment' }).click();
    await expect(page.getByText('Made-up comment while files are off').first()).toBeVisible();
    const up = await api(
      page,
      'POST',
      `/admin/followup/cards/${cards[0]}/files?kind=FILE`,
      {},
      origin,
    );
    expect([up.status(), ((await up.json()) as { error: { code: string } }).error.code]).toEqual([
      503,
      'FILES_OFF',
    ]);
    await shots(page, '14-storage-off');
  } finally {
    await page?.context().close();
    for (const p of running) stop(p.pid);
  }
});

test('7. keyboard: the upload button opens the chooser and dialogs close with Escape', async ({
  browser,
}) => {
  // A browser without downloads: Edge's Downloads window takes the keyboard after one.
  const page = await signIn(browser, COORDINATOR, testPassword(COORDINATOR));
  // Listening before the page loads: the first dialog is missed when it starts with the key press.
  let choosers = 0;
  page.on('filechooser', () => choosers++);
  await open(page, 0);
  await uploadButton(page).focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => choosers, 'Enter opens the file dialog').toBe(1);
  const actions = row(list(page), 'letter.pdf').getByRole('button', { name: /^Actions for/ });
  await actions.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Download' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(actions).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Delete' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(actions).toBeFocused();
  await page.context().close();
});

test('8. a graduated board is read-only; its archived generation takes the files along', async () => {
  await withDb((p) =>
    p.generation.update({
      where: { id: generationId },
      data: { startDate: new Date('2020-01-06'), endDate: new Date('2020-12-18') },
    }),
  );
  await open(manager, 0);
  await expect(manager.getByText('Read-only', { exact: true })).toBeVisible();
  await expect(photo(manager)).toBeVisible();
  await expect(
    manager.getByRole('button', { name: /^(Add photo|Upload|Photo actions)/ }),
  ).toHaveCount(0);
  expect((await download(manager, row(list(manager), 'letter.pdf'))).name).toBe('letter.pdf');
  await shots(manager, '15-read-only');
  const { files } = (await (
    await api(manager, 'GET', `/admin/followup/cards/${cards[0]}/files`)
  ).json()) as { files: { id: string }[] };
  const refused = await api(manager, 'DELETE', `/admin/followup/files/${files[0]!.id}`);
  expect(refused.status()).toBe(409);

  const [rows, stored] = await withDb(async (p) => {
    const all = await p.followupAttachment.findMany({
      // Like the preview: not the two whose bytes are gone already (blocked and failed).
      where: { purgedAt: null, card: { student: { generationId } } },
      select: { id: true },
    });
    const onDisk = all.map((f) => path.join(FOLLOWUP_FILES_DIR, 'followup', f.id));
    return [all.length, onDisk.filter((f) => existsSync(f))] as const;
  });
  expect(stored.length).toBeGreaterThan(8);

  const archived = await api(manager, 'POST', `/admin/generations/${generationId}/archive`);
  expect(archived.ok(), await archived.text()).toBe(true);
  await manager.goto(`/admin/generations/${generationId}`);
  await manager.getByRole('button', { name: 'Delete generation' }).click();
  const dialog = manager.getByRole('dialog');
  await expect(dialog.getByRole('row').filter({ hasText: 'Follow-up files' })).toContainText(
    String(rows),
  );
  await shots(manager, '16-delete-generation', false);
  await dialog.locator('input[name=confirmCode]').fill(GEN.code);
  await dialog.locator('input[name=password]').fill(E2E.managerPassword);
  await dialog.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(manager.getByText(`Generation ${GEN.code} was deleted.`)).toBeVisible();
  await expect.poll(() => stored.filter((f) => existsSync(f)).length, SCANNED).toBe(0);
  expect(await withDb((p) => p.followupFileDeletion.count())).toBe(0);
  console.log(`rows ${rows}, stored files removed ${stored.length}`);
});

test('9. no file name in the audit log or the service logs', async () => {
  const names = [KHMER, 'IMG_1', 'letter', 'same-name', 'infected', 'unlucky', 'attendance'];
  const audits = await withDb((p) =>
    p.auditLog.findMany({ where: { action: { startsWith: 'followup.' } } }),
  );
  const count = (a: string) => audits.filter((x) => x.action === `followup.file.${a}`).length;
  console.log(
    `audit: ${['uploaded', 'downloaded', 'deleted'].map((a) => `${a} ${count(a)}`).join(', ')}`,
  );
  const text = JSON.stringify(audits, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
  const logs = ['api', 'worker', 'web', 'api-off']
    .map((n) => readFileSync(path.join(ROOT, 'e2e/test-results/logs', `${n}.log`), 'utf8'))
    .join('\n');
  for (const n of names) {
    expect(text.includes(n), `audit ${n}`).toBe(false);
    expect(logs.includes(n), `logs ${n}`).toBe(false);
  }
});
