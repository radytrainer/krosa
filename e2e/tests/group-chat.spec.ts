import { expect, test, type Locator, type Page } from '@playwright/test';
import { applyGradeDefaults, applyTermDefaults, createPrismaClient } from '@ssrs/database';
import { assertTestDatabaseUrl } from '@ssrs/database/testing';
import { renderNotice } from '@ssrs/shared';
import { loadRootEnv } from '@ssrs/shared/node';
import { E2E, WEB_URL } from '../support/stack.js';
import { TELEGRAM, fakeTelegram } from '../support/telegram.js';

/**
 * Telegram group notices through the real web app, API and worker, against the fake Telegram
 * server started by global setup (docs/plan-group-chat-notifications.md). Self-contained: seeds its
 * own generation (QAG2027, made-up students QAG-0001…0006) in ssrs_test.
 *
 * Link a group with the card's command, check it with a test message, turn notices on, release a
 * term with "Notify the Telegram group": the group gets exactly one notice (Telegram HTML,
 * parse_mode HTML) with the term's class and program lines and the results link, and no student
 * name or ID. Then the term offers "Send update notice", disabled for an hour. Hiding the fully
 * released term offers the tick box unticked; ticked, the group gets one hide notice. A partial
 * hide offers no tick box. With notices off, no tick box.
 */
test.describe.configure({ mode: 'serial' });

const GEN = { code: 'QAG2027', name: 'QA Group 2027' };
const STUDENTS = 6;
const code = (i: number) => `QAG-${String(i).padStart(4, '0')}`;
const CHAT_ID = -1009990001234;

let generationId = '';
const termIds: string[] = [];
/** A generation sync job with Term 1's source job under it, for the Sync Center's Hide. */
let syncJobId = '';

type Prisma = ReturnType<typeof createPrismaClient>;
function db(): Prisma {
  loadRootEnv();
  return createPrismaClient({
    connectionString: assertTestDatabaseUrl(process.env['TEST_DATABASE_URL']),
    poolMax: 1,
  });
}

test.beforeAll(async () => {
  const prisma = db();
  try {
    const gen = await prisma.generation.create({
      data: {
        ...GEN,
        startDate: new Date('2030-01-07'),
        terms: { create: [1, 2, 3, 4, 5].map((n) => ({ number: n, name: `Term ${n}` })) },
      },
      include: { terms: { orderBy: { number: 'asc' } } },
    });
    generationId = gen.id;
    termIds.push(...gen.terms.map((t) => t.id));
    await applyTermDefaults(prisma, gen.id);
    await applyGradeDefaults(prisma, gen.id);
    const general = await prisma.program.findUniqueOrThrow({ where: { code: 'GENERAL' } });
    const registrar = await prisma.user.findUniqueOrThrow({ where: { username: E2E.managerUser } });
    const term1 = gen.terms[0]!;
    const classes = await prisma.termClass.findMany({ where: { termId: term1.id } });
    const classOf = (name: string) => classes.find((c) => c.name === name)!;
    // As after a sync: Term 1's active sheet, synced.
    const source = await prisma.googleSheetSource.create({
      data: {
        generationId: gen.id,
        termId: term1.id,
        spreadsheetId: '1QaGroupChatE2eSheet00000000000000000000',
        label: 'QA group chat',
        createdById: registrar.id,
        lastSyncedAt: new Date(),
      },
    });
    const finished = new Date();
    const parent = await prisma.syncJob.create({
      data: {
        scope: 'GENERATION',
        generationId: gen.id,
        status: 'SUCCEEDED',
        requestedById: registrar.id,
        startedAt: finished,
        finishedAt: finished,
      },
    });
    syncJobId = parent.id;
    await prisma.syncJob.create({
      data: {
        parentId: parent.id,
        scope: 'SOURCE',
        sourceId: source.id,
        termId: term1.id,
        generationId: gen.id,
        status: 'SUCCEEDED',
        requestedById: registrar.id,
        startedAt: finished,
        finishedAt: finished,
      },
    });

    const students = [];
    for (let i = 1; i <= STUDENTS; i++) {
      const user = await prisma.user.create({
        data: { username: code(i), role: 'STUDENT', status: 'PENDING', passwordHash: '!locked:qa' },
      });
      const cls = i <= 3 ? 'A' : 'B';
      const s = await prisma.student.create({
        data: {
          studentCode: code(i),
          userId: user.id,
          generationId: gen.id,
          fullName: `QAG Student ${String(i).padStart(3, '0')}`,
          className: cls,
          programId: general.id,
        },
      });
      await prisma.studentTerm.create({
        data: {
          studentId: s.id,
          termId: term1.id,
          generationId: gen.id,
          programId: general.id,
          classId: classOf(cls).id,
          programSource: 'ADMIN',
        },
      });
      students.push(s.id);
    }

    // Term 1: two hidden subjects from the sheet. Term 2: one hidden subject.
    const offerings: [number, string][] = [
      [0, 'logic'],
      [0, 'english'],
      [1, 'web'],
    ];
    for (const [t, key] of offerings) {
      const course = await prisma.course.create({
        data: { code: `QAG_${key.toUpperCase()}`, name: `QAG ${key}` },
      });
      const offering = await prisma.courseOffering.create({
        data: {
          termId: gen.terms[t]!.id,
          generationId: gen.id,
          courseId: course.id,
          externalKey: `QAG-T${t + 1}-${key}`,
          title: `QAG ${key}`,
          visibility: 'HIDDEN',
          ...(t === 0 ? { sourceId: source.id } : {}),
        },
      });
      for (const studentId of students) {
        await prisma.enrollment.create({ data: { studentId, offeringId: offering.id } });
      }
    }
  } finally {
    await prisma.$disconnect();
  }
});

let admin: Page;

test.beforeAll(async ({ browser }) => {
  admin = await (await browser.newContext()).newPage();
  await admin.goto('/login');
  await admin.getByLabel(/Username or student ID/).fill(E2E.managerUser);
  await admin.locator('input[name=password]').fill(E2E.managerPassword);
  await admin.getByRole('button', { name: 'Sign in' }).click();
  await expect(admin).toHaveURL(/\/admin$/);
});

const card = () => admin.locator('[data-slot="group-chat"]');
const notifySwitch = () => card().getByRole('switch', { name: 'Send notices to this group' });
/** A row of the terms table (the notices table also names terms). */
const termRow = (n: number): Locator =>
  admin
    .getByRole('row')
    .filter({ hasText: 'Classes and students' })
    .filter({ hasText: `Term ${n}` });

async function openGeneration(): Promise<void> {
  await admin.goto(`/admin/generations/${generationId}`);
  await expect(card()).toBeVisible();
  await expect(card().getByText('Loading the Telegram group')).toHaveCount(0);
}

/** Opens the Release dialog of a term; returns the dialog. */
async function openRelease(n: number): Promise<Locator> {
  await termRow(n).getByRole('button', { name: 'Release scores' }).click();
  const dialog = admin.getByRole('alertdialog');
  await expect(dialog.getByText(`Release Term ${n} to students?`)).toBeVisible();
  return dialog;
}

async function sentSince(count: number) {
  return (await fakeTelegram.sent()).slice(count);
}

/** The Sync Center's job page: selects every workbook and opens "Hide selected". */
async function openSyncCenterHide(): Promise<Locator> {
  await admin.goto(`/admin/sync/${syncJobId}`);
  const all = admin.getByRole('checkbox', { name: 'Select all workbooks' });
  await expect(all).toBeEnabled({ timeout: 15_000 });
  await all.check();
  await admin.getByRole('button', { name: 'Hide selected' }).click();
  const dialog = admin.getByRole('alertdialog');
  await expect(dialog.getByText('Hide scores from students?')).toBeVisible();
  return dialog;
}

test('1. before a group is linked, the release dialog has no tick box', async () => {
  await openGeneration();
  await expect(card().getByText('No group linked')).toBeVisible();
  const dialog = await openRelease(1);
  await expect(dialog.getByText('Notify the Telegram group')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
});

test('2. the admin links a group with the command on the card', async () => {
  await card().getByRole('button', { name: 'Link a group' }).click();
  const command = (await card().getByLabel('Link command').textContent())?.trim() ?? '';
  expect(command).toMatch(new RegExp(`^/link@${TELEGRAM.botUsername} [A-Z2-9]{10}$`));
  await expect(card().getByText(/Expires in \d+:\d\d/)).toBeVisible();

  const before = (await fakeTelegram.sent()).length;
  await fakeTelegram.push(fakeTelegram.command({ chatId: CHAT_ID, text: command }));

  // The worker replies once in the group, naming the generation (only after a successful link).
  await expect
    .poll(async () => (await sentSince(before)).map((s) => [s.chatId, s.text]), {
      timeout: 20_000,
    })
    .toEqual([[String(CHAT_ID), `Linked to ${GEN.name}.`]]);

  // The card picks it up: linked, not checked, off; the switch waits for a test message.
  await expect(card().getByText('Linked', { exact: true }).first()).toBeVisible({
    timeout: 10_000,
  });
  await expect(card().getByText('Not checked yet')).toBeVisible();
  await expect(card().getByText('Notices off', { exact: true })).toBeVisible();
  await expect(card().getByLabel('Link command')).toHaveCount(0);
  await expect(notifySwitch()).toBeDisabled();
  await expect(notifySwitch()).not.toBeChecked();
  await expect(
    card().getByText('Send a test message, then turn notices on.').first(),
  ).toBeVisible();

  // The code is single use: typing it again does not re-link (generic reply, no generation name).
  const again = (await fakeTelegram.sent()).length;
  await fakeTelegram.push(fakeTelegram.command({ chatId: CHAT_ID - 1, text: command }));
  await expect.poll(async () => (await sentSince(again)).length, { timeout: 20_000 }).toBe(1);
  const reply = (await sentSince(again))[0]!;
  expect(reply.text).not.toContain(GEN.name);
  expect(reply.text).toMatch(/not valid/);
});

test('3. a test message reaches the group and unlocks the switch; notices are turned on', async () => {
  const before = (await fakeTelegram.sent()).length;
  await card().getByRole('button', { name: 'Send test message' }).click();
  await expect
    .poll(async () => (await sentSince(before)).map((s) => s.text), { timeout: 20_000 })
    .toEqual([
      `<b>${GEN.name}</b>\nTest message. Results notices for this generation will be posted here.`,
    ]);
  const testMessage = (await sentSince(before))[0]!;
  expect(testMessage.chatId).toBe(String(CHAT_ID));
  // Notices are Telegram HTML; the bot's own replies (/link) stay plain text.
  expect(testMessage.body['parse_mode']).toBe('HTML');
  expect(testMessage.text).not.toContain('Krosa');

  await expect(card().getByText('Test message received')).toBeVisible({ timeout: 15_000 });
  await expect(notifySwitch()).toBeEnabled();
  await notifySwitch().click();
  await expect(notifySwitch()).toBeChecked();
  await expect(card().getByText('Notices on', { exact: true })).toBeVisible();
});

test('4. releasing Term 1 with the tick box sends exactly one notice, without names or IDs', async () => {
  // The page shows the tick box once the generation detail knows the group is active.
  await openGeneration();
  const before = (await fakeTelegram.sent()).length;
  const dialog = await openRelease(1);
  const tick = dialog.getByRole('checkbox', { name: 'Notify the Telegram group' });
  await expect(tick).toBeChecked();
  await dialog.getByRole('button', { name: 'Release scores' }).click();
  await expect(dialog).toBeHidden();
  await expect(admin.getByText('Term 1 released to students. Notice queued.')).toBeVisible();

  await expect.poll(async () => (await sentSince(before)).length, { timeout: 20_000 }).toBe(1);
  // No second message follows (a duplicate would arrive within a few seconds).
  await admin.waitForTimeout(3000);
  const sent = await sentSince(before);
  expect(sent).toHaveLength(1);
  const notice = sent[0]!;
  expect(notice.chatId).toBe(String(CHAT_ID));
  expect(notice.body['parse_mode']).toBe('HTML');

  const prisma = db();
  try {
    // The exact text: the term's programs and classes, rendered as the plan §5 says.
    const programs = await prisma.termProgram.findMany({
      where: { termId: termIds[0] },
      include: { program: true, classes: true },
    });
    const expected = renderNotice({
      kind: 'TERM_RELEASED',
      generationName: GEN.name,
      term: {
        number: 1,
        name: 'Term 1',
        programs: programs.map((p) => ({
          code: p.program.code,
          name: p.program.name,
          classes: p.classes.map((c) => c.name),
        })),
      },
      resultsUrl: `${WEB_URL}/student/results`,
    });
    expect(notice.text).toBe(expected);
    expect(notice.text.split('\n')[0]).toBe(`<b>${GEN.name}</b>`);
    expect(notice.text).toContain('<b>Term 1 results are now available.</b>');
    // GENERAL is shown in normal case ("General"), classes "Class A" or "Classes A, B".
    expect(notice.text).toMatch(/^<i>Term 1 · Class(es)? [^\n<]+ · General<\/i>$/m);
    expect(notice.text).toContain(`<a href="${WEB_URL}/student/results">View your results</a>`);
    expect(notice.text).not.toContain('Krosa');

    // No student name or ID from the roster (every student in ssrs_test, this generation first).
    const roster = await prisma.student.findMany({ select: { studentCode: true, fullName: true } });
    expect(roster.filter((s) => s.studentCode.startsWith('QAG-'))).toHaveLength(STUDENTS);
    for (const s of roster) {
      expect(notice.text).not.toContain(s.studentCode);
      expect(notice.text).not.toContain(s.fullName);
    }
    expect(notice.text).not.toMatch(/QAG-\d{4}/);

    // One TERM_RELEASED row for the term, sent.
    await expect
      .poll(async () =>
        (await prisma.chatNotification.findMany({ where: { termId: termIds[0] } })).map((r) => [
          r.kind,
          r.status,
        ]),
      )
      .toEqual([['TERM_RELEASED', 'SENT']]);
  } finally {
    await prisma.$disconnect();
  }
});

test('5. the term now offers "Send update notice", disabled for an hour', async () => {
  await expect(async () => {
    await openGeneration();
    await expect(termRow(1).getByRole('button', { name: /Send update notice/ })).toBeVisible({
      timeout: 2000,
    });
  }).toPass({ timeout: 20_000 });
  const button = termRow(1).getByRole('button', { name: /Send update notice/ });
  await expect(button).toBeDisabled();
  await expect(termRow(1).getByText(/^Available again at \d{2}:\d{2}$/)).toBeVisible();
  await expect(termRow(1).getByRole('button', { name: 'Hide scores' })).toBeVisible();
});

test('5b. Sync Center: hiding the fully released Term 1 offers the tick box, unticked', async () => {
  const dialog = await openSyncCenterHide();
  const tick = dialog.getByRole('checkbox', { name: 'Notify the Telegram group' });
  await expect(tick).toBeVisible();
  await expect(tick).not.toBeChecked();
  await expect(dialog.getByText(`for ${GEN.name}, Term 1.`, { exact: false })).toBeVisible();
  await expect(
    dialog.getByText('At most one per term every 10 minutes.', { exact: false }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
});

test('5c. hiding Term 1 with the tick box ticked sends exactly one hide notice', async () => {
  await openGeneration();
  const before = (await fakeTelegram.sent()).length;
  await termRow(1).getByRole('button', { name: 'Hide scores' }).click();
  const dialog = admin.getByRole('alertdialog');
  await expect(dialog.getByText('Hide Term 1 from students?')).toBeVisible();
  const tick = dialog.getByRole('checkbox', { name: 'Notify the Telegram group' });
  // Unticked by default.
  await expect(tick).not.toBeChecked();
  await tick.check();
  await dialog.getByRole('button', { name: 'Hide scores' }).click();
  await expect(dialog).toBeHidden();
  await expect(admin.getByText('Term 1 hidden from students. Notice queued.')).toBeVisible();

  await expect.poll(async () => (await sentSince(before)).length, { timeout: 20_000 }).toBe(1);
  // No second message follows.
  await admin.waitForTimeout(3000);
  const sent = await sentSince(before);
  expect(sent).toHaveLength(1);
  const notice = sent[0]!;
  expect(notice.chatId).toBe(String(CHAT_ID));
  expect(notice.body['parse_mode']).toBe('HTML');
  expect(notice.text).toBe(
    [
      `<b>${GEN.name}</b>`,
      '<b>Term 1 results are temporarily unavailable.</b>',
      '<i>We are reviewing them and will let you know when they are back.</i>',
    ].join('\n'),
  );

  const prisma = db();
  try {
    await expect
      .poll(async () =>
        (
          await prisma.chatNotification.findMany({
            where: { termId: termIds[0] },
            orderBy: { createdAt: 'asc' },
          })
        ).map((r) => [r.kind, r.status]),
      )
      .toEqual([
        ['TERM_RELEASED', 'SENT'],
        ['TERM_HIDDEN', 'SENT'],
      ]);
  } finally {
    await prisma.$disconnect();
  }
});

test('5d. a partial hide (term not fully released) offers no tick box', async () => {
  // Term 1 is hidden now; one subject visible makes it partly released.
  const prisma = db();
  try {
    await prisma.courseOffering.updateMany({
      where: { termId: termIds[0], externalKey: 'QAG-T1-logic' },
      data: { visibility: 'VISIBLE' },
    });
  } finally {
    await prisma.$disconnect();
  }
  const dialog = await openSyncCenterHide();
  await expect(dialog.getByText('Partly released')).toBeVisible();
  await expect(dialog.getByText('Notify the Telegram group')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
});

test('6. with notices off, the release dialog shows no tick box and nothing is sent', async () => {
  // 5d ends on the Sync Center: the Telegram card is on the generation page.
  await openGeneration();
  await notifySwitch().click();
  await expect(notifySwitch()).not.toBeChecked();
  await expect(card().getByText('Notices off', { exact: true })).toBeVisible();
  await openGeneration();
  // Term 1's notice button goes with the active group.
  await expect(
    termRow(1).getByRole('button', { name: /Send (update|release) notice/ }),
  ).toHaveCount(0);

  const before = (await fakeTelegram.sent()).length;
  const dialog = await openRelease(2);
  await expect(dialog.getByText('Notify the Telegram group')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Release scores' }).click();
  await expect(dialog).toBeHidden();
  await expect(admin.getByText('Term 2 released to students.', { exact: true })).toBeVisible();
  await admin.waitForTimeout(3000);
  expect(await sentSince(before)).toHaveLength(0);

  const prisma = db();
  try {
    expect(await prisma.chatNotification.count({ where: { termId: termIds[1] } })).toBe(0);
  } finally {
    await prisma.$disconnect();
  }
});

test('7a. bot removed: the link is broken; a forwarded command is ignored; re-linking starts off and unchecked', async () => {
  await fakeTelegram.push(fakeTelegram.botRemoved({ chatId: CHAT_ID }));
  await expect(async () => {
    await openGeneration();
    await expect(card().getByText('Link broken', { exact: true })).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 20_000 });
  await expect(
    card().getByText('The bot was removed from the group.', { exact: false }),
  ).toBeVisible();
  await expect(notifySwitch()).toBeDisabled();

  await card().getByRole('button', { name: 'Link again' }).click();
  const confirm = admin.getByRole('alertdialog');
  await expect(confirm.getByText('Link the group again?')).toBeVisible();
  await expect(confirm.getByText(`Messages for ${GEN.name} will go to the group`)).toBeVisible();
  await confirm.getByRole('button', { name: 'Create a link code' }).click();
  const command = (await card().getByLabel('Link command').textContent())?.trim() ?? '';
  expect(command).toMatch(new RegExp(`^/link@${TELEGRAM.botUsername} [A-Z2-9]{10}$`));

  // A forwarded copy of the command is never a link command: no reply, still broken.
  const before = (await fakeTelegram.sent()).length;
  await fakeTelegram.push(fakeTelegram.forwarded({ chatId: CHAT_ID, text: command }));
  await admin.waitForTimeout(3000);
  expect(await sentSince(before)).toHaveLength(0);
  await expect(card().getByLabel('Link command')).toBeVisible();

  await fakeTelegram.push(fakeTelegram.command({ chatId: CHAT_ID, text: command }));
  await expect
    .poll(async () => (await sentSince(before)).map((s) => s.text), { timeout: 20_000 })
    .toEqual([`Linked to ${GEN.name}.`]);
  await expect(card().getByText('Linked', { exact: true }).first()).toBeVisible({
    timeout: 10_000,
  });
  await expect(card().getByText('Link broken', { exact: true })).toHaveCount(0);
  await expect(card().getByText('Not checked yet')).toBeVisible();
  await expect(card().getByText('Notices off', { exact: true })).toBeVisible();
  await expect(notifySwitch()).toBeDisabled();

  const prisma = db();
  try {
    const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
    expect(chat).toMatchObject({
      chatId: String(CHAT_ID),
      status: 'LINKED',
      enabled: false,
      verifiedAt: null,
      brokenReason: null,
    });
  } finally {
    await prisma.$disconnect();
  }
});

test('7. the fake was only ever called with the configured (fake) token', async () => {
  const calls = await fakeTelegram.calls();
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every((c) => c.tokenOk)).toBe(true);
  const methods = new Set(calls.map((c) => c.method));
  for (const m of ['getMe', 'getUpdates', 'sendMessage']) expect(methods.has(m)).toBe(true);
});
