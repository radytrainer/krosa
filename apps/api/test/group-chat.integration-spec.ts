import {
  HIDE_NOTICE_MIN_INTERVAL_MS,
  LINK_CODE_ALPHABET,
  LINK_CODE_LENGTH,
  QUEUE_PREFIX,
  NOTIFY_QUEUE,
} from '@ssrs/shared';
import { hashLinkCode } from '@ssrs/shared/node';
import {
  api,
  createTestApp,
  login,
  resetState,
  seedUser,
  type TestContext,
} from './support/test-app.js';
import { testAdminPassword, testStudentPassword } from './support/credentials.js';

/** Telegram group notices: admin routes and the release hook (plan-group-chat-notifications). */

const BOT = 'krosa_test_bot';
const ADMIN = { username: 'admin', password: testAdminPassword() };
const STUDENT = { username: 'pnc2026-901', password: testStudentPassword() };
const V1 = '/api/v1/admin';
const CHAT_ID = '-1001234567890';
const HOUR = 60 * 60_000;

describe('group chat notices', () => {
  let ctx: TestContext;
  let admin: ReturnType<typeof api>;
  let adminId: string;
  let generationId: string;
  let termId: string;
  let offeringIds: string[];

  beforeAll(async () => {
    ctx = await createTestApp({ env: { TELEGRAM_BOT_USERNAME: BOT } });
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetState(ctx);
    adminId = (await seedUser(ctx, { ...ADMIN, role: 'ADMIN' })).id;
    admin = api(await login(ctx, ADMIN.username, ADMIN.password));
    generationId = (
      await admin
        .post(`${V1}/generations`, {
          code: 'GEN2099',
          name: 'Generation 2099',
          startDate: '2026-11-02',
        })
        .expect(201)
    ).body.id;
    termId = (await admin.get(`${V1}/generations/${generationId}/terms`).expect(200)).body[1].id;
    // Two subjects in Term 2, hidden (written as the app role, like the sync).
    offeringIds = [];
    for (const code of ['GCX1', 'GCX2']) {
      const course = await ctx.prisma.course.create({ data: { code, name: `Course ${code}` } });
      const offering = await ctx.prisma.courseOffering.create({
        data: { termId, generationId, courseId: course.id, externalKey: code, title: code },
      });
      offeringIds.push(offering.id);
    }
  });

  async function linkGroup(options: { verified?: boolean; enabled?: boolean } = {}) {
    return ctx.prisma.generationChat.create({
      data: {
        generationId,
        chatId: CHAT_ID,
        linkedAt: new Date(),
        verifiedAt: options.verified === false ? null : new Date(),
        enabled: options.enabled ?? true,
      },
    });
  }

  const release = (visible: boolean, notifyGroup?: boolean) =>
    admin.post(`${V1}/terms/${termId}/release`, {
      visible,
      ...(notifyGroup === undefined ? {} : { notifyGroup }),
    });

  const termNotices = () =>
    ctx.prisma.chatNotification.findMany({ where: { termId }, orderBy: { createdAt: 'asc' } });
  const hiddenRows = () =>
    ctx.prisma.chatNotification.findMany({ where: { termId, kind: 'TERM_HIDDEN' } });

  async function queued(notificationId: string): Promise<boolean> {
    return (await ctx.redis.exists(`${QUEUE_PREFIX}:${NOTIFY_QUEUE}:${notificationId}`)) === 1;
  }

  it('the app role can write the new tables', async () => {
    const rows = await ctx.prisma.$queryRaw<{ t: string; ins: boolean; del: boolean }[]>`
      SELECT t, has_table_privilege(current_user, t, 'INSERT') AS ins,
             has_table_privilege(current_user, t, 'DELETE') AS del
        FROM unnest(ARRAY['generation_chats', 'chat_link_codes', 'chat_notifications']) AS t`;
    expect(rows).toEqual([
      { t: 'generation_chats', ins: true, del: true },
      { t: 'chat_link_codes', ins: true, del: true },
      { t: 'chat_notifications', ins: true, del: true },
    ]);
  });

  it('is admin-only', async () => {
    await seedUser(ctx, { ...STUDENT, role: 'STUDENT' });
    const student = api(await login(ctx, STUDENT.username, STUDENT.password));
    await student.get(`${V1}/generations/${generationId}/chat`).expect(403);
    await student.post(`${V1}/generations/${generationId}/chat/link-code`).expect(403);
    await student.put(`${V1}/generations/${generationId}/chat`, { enabled: true }).expect(403);
    await student.post(`${V1}/generations/${generationId}/chat/test`).expect(403);
    await student.delete(`${V1}/generations/${generationId}/chat`).expect(403);
    await student.get(`${V1}/generations/${generationId}/chat/notifications`).expect(403);
    await student.post(`${V1}/terms/${termId}/notice`).expect(403);
    expect(await ctx.prisma.chatLinkCode.count()).toBe(0);
  });

  it('shows an unlinked group', async () => {
    const view = (await admin.get(`${V1}/generations/${generationId}/chat`).expect(200)).body;
    expect(view).toEqual({
      botConfigured: true,
      botUsername: BOT,
      link: null,
      pendingCode: null,
      active: false,
      lastTest: null,
      resultsUrl: 'http://localhost:3000/student/results',
    });
  });

  it('creates a one-time code, stores only its hash and never audits it', async () => {
    const res = await admin.post(`${V1}/generations/${generationId}/chat/link-code`).expect(200);
    const { code, command, expiresAt } = res.body as Record<string, string>;
    expect(Object.keys(res.body).toSorted()).toEqual(['code', 'command', 'expiresAt']);
    expect(code).toHaveLength(LINK_CODE_LENGTH);
    for (const ch of code!) expect(LINK_CODE_ALPHABET).toContain(ch);
    expect(command).toBe(`/link@${BOT} ${code}`);
    const ttl = new Date(expiresAt!).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(9 * 60_000);
    expect(ttl).toBeLessThanOrEqual(10 * 60_000);

    const rows = await ctx.prisma.chatLinkCode.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.codeHash).toBe(hashLinkCode(code!));
    expect(JSON.stringify(rows)).not.toContain(code);
    expect(rows[0]!.createdById).toBe(adminId);

    const audits = await ctx.prisma.auditLog.findMany({
      where: { action: 'group_chat.code_created' },
    });
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(code);
    expect(JSON.stringify(audits)).not.toContain(rows[0]!.codeHash);

    const view = (await admin.get(`${V1}/generations/${generationId}/chat`).expect(200)).body;
    expect(view.pendingCode).toEqual({ expiresAt });
    expect(JSON.stringify(view)).not.toContain(code);
  });

  it('a new code revokes the earlier unused one', async () => {
    const first = (await admin.post(`${V1}/generations/${generationId}/chat/link-code`)).body;
    const second = (await admin.post(`${V1}/generations/${generationId}/chat/link-code`)).body;
    expect(second.code).not.toBe(first.code);
    const old = await ctx.prisma.chatLinkCode.findUniqueOrThrow({
      where: { codeHash: hashLinkCode(first.code) },
    });
    const current = await ctx.prisma.chatLinkCode.findUniqueOrThrow({
      where: { codeHash: hashLinkCode(second.code) },
    });
    expect(old.revokedAt).not.toBeNull();
    expect(current.revokedAt).toBeNull();
  });

  it('turning on needs a linked, verified group', async () => {
    const url = `${V1}/generations/${generationId}/chat`;
    const put = (enabled: boolean) => admin.put(url, { enabled });
    expect((await put(true).expect(422)).body.error.code).toBe('GROUP_NOT_LINKED');

    const chat = await linkGroup({ verified: false, enabled: false });
    expect((await put(true).expect(422)).body.error.code).toBe('GROUP_NOT_VERIFIED');

    await ctx.prisma.generationChat.update({
      where: { id: chat.id },
      data: { verifiedAt: new Date() },
    });
    const on = (await put(true).expect(200)).body;
    expect(on.active).toBe(true);
    expect(on.link).toMatchObject({ status: 'LINKED', enabled: true });
    expect(JSON.stringify(on)).not.toContain(CHAT_ID);
    const off = (await put(false).expect(200)).body;
    expect(off.active).toBe(false);
    const actions = (
      await ctx.prisma.auditLog.findMany({
        where: { action: { startsWith: 'group_chat.' } },
        orderBy: { createdAt: 'asc' },
      })
    ).map((a) => a.action);
    expect(actions).toEqual(['group_chat.enabled', 'group_chat.disabled']);

    await ctx.prisma.generationChat.update({
      where: { id: chat.id },
      data: { status: 'BROKEN', brokenReason: 'BOT_REMOVED' },
    });
    expect((await put(true).expect(422)).body.error.code).toBe('GROUP_NOT_VERIFIED');
  });

  it('queues a test message for a linked group', async () => {
    const url = `${V1}/generations/${generationId}/chat/test`;
    expect((await admin.post(url).expect(422)).body.error.code).toBe('GROUP_NOT_LINKED');
    await linkGroup({ verified: false, enabled: false });
    const { notificationId } = (await admin.post(url).expect(202)).body;
    const row = await ctx.prisma.chatNotification.findUniqueOrThrow({
      where: { id: notificationId },
    });
    expect(row).toMatchObject({ kind: 'TEST', status: 'PENDING', termId: null });
    expect(await queued(notificationId)).toBe(true);
    const view = (await admin.get(`${V1}/generations/${generationId}/chat`).expect(200)).body;
    expect(view.lastTest).toMatchObject({ status: 'PENDING', reason: null });
    expect(
      await ctx.prisma.auditLog.count({ where: { action: 'group_chat.test_requested' } }),
    ).toBe(1);
  });

  it('release with notifyGroup queues one notice; without it, none', async () => {
    await linkGroup();
    const plain = (await release(true).expect(200)).body;
    expect(plain.notice).toBeNull();
    expect(await termNotices()).toHaveLength(0);

    await release(false).expect(200);
    const asked = (await release(true, true).expect(200)).body;
    // Hidden again, then released with the box ticked: the guard counts notices, not releases.
    expect(asked).toMatchObject({ termId, visible: true, subjects: 2, notice: 'QUEUED' });
    expect(await termNotices()).toHaveLength(1);
  });

  it('hidden to released with notifyGroup and an active group: QUEUED', async () => {
    await linkGroup();
    const res = (await release(true, true).expect(200)).body;
    expect(res).toEqual({ termId, visible: true, subjects: 2, notice: 'QUEUED' });
    const rows = await termNotices();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'TERM_RELEASED',
      status: 'PENDING',
      generationId,
      requestedById: adminId,
    });
    expect(rows[0]!.dedupeKey.startsWith(`released:${termId}:`)).toBe(true);
    expect(await queued(rows[0]!.id)).toBe(true);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'term.released' },
    });
    expect(audit.metadata).toMatchObject({ notice: 'QUEUED', notificationId: rows[0]!.id });
  });

  it('partly released to released queues; already released does not', async () => {
    await linkGroup();
    await ctx.prisma.courseOffering.update({
      where: { id: offeringIds[0] },
      data: { visibility: 'VISIBLE' },
    });
    expect((await release(true, true).expect(200)).body.notice).toBe('QUEUED');
    expect((await release(true, true).expect(200)).body.notice).toBe('NOT_SENT');
    expect(await termNotices()).toHaveLength(1);
  });

  it('an inactive group gets no row, on release or hide', async () => {
    await linkGroup({ enabled: false });
    expect((await release(true, true).expect(200)).body.notice).toBe('NOT_SENT');
    expect((await release(false, true).expect(200)).body.notice).toBe('NOT_SENT');
    expect(await termNotices()).toHaveLength(0);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'term.hidden' } });
    expect(audit.metadata).toMatchObject({
      oldState: 'RELEASED',
      notice: 'NOT_SENT',
      notificationId: null,
      noticeReason: 'GROUP_NOT_ACTIVE',
    });
  });

  it('Sync Center: an inactive group is NOT_SENT on hide, null on release', async () => {
    await linkGroup({ enabled: false });
    const source = await ctx.prisma.googleSheetSource.create({
      data: {
        generationId,
        termId,
        spreadsheetId: 'sheet-group-chat-inactive',
        label: 'Term 2 sheet',
        createdById: adminId,
      },
    });
    const post = async (visible: boolean) =>
      (
        await admin
          .post(`${V1}/sources/release`, { sourceIds: [source.id], visible, notifyGroup: true })
          .expect(200)
      ).body as Array<{ notice: string | null }>;
    expect((await post(true)).map((r) => r.notice)).toEqual([null]);
    expect((await post(false)).map((r) => r.notice)).toEqual(['NOT_SENT']);
    expect(await termNotices()).toHaveLength(0);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'source.hidden', entityId: source.id },
    });
    expect(audit.metadata).toMatchObject({
      notice: 'NOT_SENT',
      notificationId: null,
      noticeReason: 'GROUP_NOT_ACTIVE',
    });
  });

  it('hiding a fully released term with notifyGroup queues one hide notice', async () => {
    await linkGroup();
    await release(true).expect(200);
    const res = (await release(false, true).expect(200)).body;
    expect(res).toEqual({ termId, visible: false, subjects: 2, notice: 'QUEUED' });
    const rows = await termNotices();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'TERM_HIDDEN',
      status: 'PENDING',
      generationId,
      requestedById: adminId,
    });
    expect(rows[0]!.dedupeKey.startsWith(`hidden:${termId}:`)).toBe(true);
    expect(await queued(rows[0]!.id)).toBe(true);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'term.hidden' } });
    expect(audit.metadata).toMatchObject({
      oldState: 'RELEASED',
      newState: 'HIDDEN',
      notice: 'QUEUED',
      notificationId: rows[0]!.id,
      noticeReason: null,
    });
  });

  it('hide notices are not limited by, and do not count for, the hourly guard', async () => {
    await linkGroup();
    expect((await release(true, true).expect(200)).body.notice).toBe('QUEUED');
    // Within the hour of the release notice: the hide still announces.
    expect((await release(false, true).expect(200)).body.notice).toBe('QUEUED');
    expect((await termNotices()).map((n) => n.kind)).toEqual(['TERM_RELEASED', 'TERM_HIDDEN']);
    // A recent hide notice does not block the next release notice.
    await ctx.prisma.chatNotification.updateMany({
      where: { termId, kind: 'TERM_RELEASED' },
      data: { status: 'FAILED' },
    });
    expect((await release(true, true).expect(200)).body.notice).toBe('QUEUED');
  });

  it('at most one hide notice per term every 10 minutes', async () => {
    await linkGroup();
    await release(true).expect(200);
    expect((await release(false, true).expect(200)).body.notice).toBe('QUEUED');
    // Released again without a notice, hidden again with the box ticked: too soon.
    await release(true).expect(200);
    const second = (await release(false, true).expect(200)).body;
    // The hide itself happened.
    expect(second).toMatchObject({ visible: false, subjects: 2, notice: 'NOT_SENT' });
    expect(await hiddenRows()).toHaveLength(1);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'term.hidden' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit.metadata).toMatchObject({
      oldState: 'RELEASED',
      newState: 'HIDDEN',
      notice: 'NOT_SENT',
      notificationId: null,
      noticeReason: 'HIDE_NOTICE_TOO_SOON',
    });

    // A FAILED or SKIPPED hide notice does not block.
    for (const status of ['FAILED', 'SKIPPED'] as const) {
      await ctx.prisma.chatNotification.updateMany({
        where: { termId, kind: 'TERM_HIDDEN' },
        data: { status },
      });
      await release(true).expect(200);
      expect((await release(false, true).expect(200)).body.notice).toBe('QUEUED');
    }
    expect(await hiddenRows()).toHaveLength(3);

    // After the window: allowed again.
    await ctx.prisma.chatNotification.updateMany({
      where: { termId, kind: 'TERM_HIDDEN', status: 'PENDING' },
      data: { createdAt: new Date(Date.now() - HIDE_NOTICE_MIN_INTERVAL_MS - 1000) },
    });
    await release(true).expect(200);
    expect((await release(false, true).expect(200)).body.notice).toBe('QUEUED');
    expect(await hiddenRows()).toHaveLength(4);
    // A just-under-the-window row still blocks.
    await ctx.prisma.chatNotification.updateMany({
      where: { termId, kind: 'TERM_HIDDEN', status: 'PENDING' },
      data: { createdAt: new Date(Date.now() - HIDE_NOTICE_MIN_INTERVAL_MS + 60_000) },
    });
    await release(true).expect(200);
    expect((await release(false, true).expect(200)).body.notice).toBe('NOT_SENT');
    expect(await hiddenRows()).toHaveLength(4);
  });

  it('a recent hide notice does not limit release notices', async () => {
    await linkGroup();
    await release(true).expect(200);
    expect((await release(false, true).expect(200)).body.notice).toBe('QUEUED');
    expect((await release(true, true).expect(200)).body.notice).toBe('QUEUED');
    expect((await termNotices()).map((n) => n.kind)).toEqual(['TERM_HIDDEN', 'TERM_RELEASED']);
  });

  it('hiding a term that was not fully released never queues', async () => {
    await linkGroup();
    // Partly released → hidden.
    await ctx.prisma.courseOffering.update({
      where: { id: offeringIds[0] },
      data: { visibility: 'VISIBLE' },
    });
    expect((await release(false, true).expect(200)).body.notice).toBe('NOT_SENT');
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'term.hidden' } });
    expect(audit.metadata).toMatchObject({
      oldState: 'PARTLY_RELEASED',
      notice: 'NOT_SENT',
      notificationId: null,
      noticeReason: 'NOT_RELEASED_BEFORE',
    });
    // Released, hidden without the box: no notice asked for.
    await release(true).expect(200);
    expect((await release(false).expect(200)).body.notice).toBeNull();
    expect(await termNotices()).toHaveLength(0);
  });

  it('a second release within the hour sends no second notice', async () => {
    await linkGroup();
    expect((await release(true, true).expect(200)).body.notice).toBe('QUEUED');
    await release(false).expect(200);
    expect((await release(true, true).expect(200)).body.notice).toBe('NOT_SENT');
    expect(await termNotices()).toHaveLength(1);
    // A failed notice does not count.
    await ctx.prisma.chatNotification.updateMany({ where: { termId }, data: { status: 'FAILED' } });
    await release(false).expect(200);
    expect((await release(true, true).expect(200)).body.notice).toBe('QUEUED');
  });

  it('the notice route checks release, group and the hourly guard', async () => {
    const url = `${V1}/terms/${termId}/notice`;
    await linkGroup();
    expect((await admin.post(url).expect(422)).body.error.code).toBe('TERM_NOT_FULLY_RELEASED');
    await ctx.prisma.courseOffering.update({
      where: { id: offeringIds[0] },
      data: { visibility: 'VISIBLE' },
    });
    expect((await admin.post(url).expect(422)).body.error.code).toBe('TERM_NOT_FULLY_RELEASED');
    await release(true).expect(200);
    await ctx.prisma.generationChat.update({ where: { generationId }, data: { enabled: false } });
    expect((await admin.post(url).expect(422)).body.error.code).toBe('GROUP_NOT_ACTIVE');
    await ctx.prisma.generationChat.update({ where: { generationId }, data: { enabled: true } });

    const first = (await admin.post(url).expect(202)).body;
    expect(first).toEqual({ notificationId: expect.any(String), kind: 'TERM_RELEASED' });
    expect(await queued(first.notificationId)).toBe(true);
    const tooSoon = (await admin.post(url).expect(409)).body.error;
    expect(tooSoon.code).toBe('NOTICE_TOO_SOON');
    const created = (
      await ctx.prisma.chatNotification.findUniqueOrThrow({ where: { id: first.notificationId } })
    ).createdAt;
    expect(tooSoon.retryAt).toBe(new Date(created.getTime() + HOUR).toISOString());
    expect(await ctx.prisma.auditLog.count({ where: { action: 'term.notice_requested' } })).toBe(1);
  });

  it('a release with notifyGroup and a notice click at once create one row', async () => {
    await linkGroup();
    const [rel, click] = await Promise.all([
      release(true, true),
      admin.post(`${V1}/terms/${termId}/notice`),
    ]);
    expect(rel.status).toBe(200);
    expect([202, 409, 422]).toContain(click.status);
    expect(await termNotices()).toHaveLength(1);
    expect(rel.body.notice === 'QUEUED').toBe(click.status !== 202);
  });

  it('concurrent link codes leave one valid code', async () => {
    const url = `${V1}/generations/${generationId}/chat/link-code`;
    await Promise.all([admin.post(url).expect(200), admin.post(url).expect(200)]);
    expect(await ctx.prisma.chatLinkCode.count({ where: { revokedAt: null } })).toBe(1);
  });

  it("an archived generation's group can be turned off, not on", async () => {
    await linkGroup();
    await admin.post(`${V1}/generations/${generationId}/archive`).expect(200);
    const url = `${V1}/generations/${generationId}/chat`;
    expect((await admin.put(url, { enabled: true }).expect(409)).body.error.code).toBe(
      'GENERATION_ARCHIVED',
    );
    expect((await admin.put(url, { enabled: false }).expect(200)).body.link.enabled).toBe(false);
  });

  it('two clicks at once queue one notice', async () => {
    await linkGroup();
    await release(true).expect(200);
    const url = `${V1}/terms/${termId}/notice`;
    const results = await Promise.all([admin.post(url), admin.post(url), admin.post(url)]);
    expect(results.map((r) => r.status).toSorted()).toEqual([202, 409, 409]);
    expect(await termNotices()).toHaveLength(1);
  });

  it('sends an update notice once a release notice was sent', async () => {
    await linkGroup();
    expect((await release(true, true).expect(200)).body.notice).toBe('QUEUED');
    const [row] = await termNotices();
    const twoHoursAgo = new Date(Date.now() - 2 * HOUR);
    // Still PENDING (not sent) and older than an hour: the next one is a release notice again.
    await ctx.prisma.chatNotification.update({
      where: { id: row!.id },
      data: { createdAt: twoHoursAgo },
    });
    const again = (await admin.post(`${V1}/terms/${termId}/notice`).expect(202)).body;
    expect(again.kind).toBe('TERM_RELEASED');

    await ctx.prisma.chatNotification.updateMany({
      where: { termId },
      data: { status: 'SENT', sentAt: twoHoursAgo, createdAt: twoHoursAgo },
    });
    const update = (await admin.post(`${V1}/terms/${termId}/notice`).expect(202)).body;
    expect(update.kind).toBe('TERM_UPDATED');
  });

  it('generation detail shows groupActive and per-term notice facts', async () => {
    let detail = (await admin.get(`${V1}/generations/${generationId}`).expect(200)).body;
    expect(detail.groupActive).toBe(false);
    expect(detail.terms[1].notice).toEqual({
      lastAt: null,
      lastKind: null,
      nextAllowedAt: null,
      releaseNoticeSent: false,
    });
    await linkGroup();
    await release(true, true).expect(200);
    detail = (await admin.get(`${V1}/generations/${generationId}`).expect(200)).body;
    expect(detail.groupActive).toBe(true);
    const [row] = await termNotices();
    expect(detail.terms[1].notice).toEqual({
      lastAt: row!.createdAt.toISOString(),
      lastKind: 'TERM_RELEASED',
      nextAllowedAt: new Date(row!.createdAt.getTime() + HOUR).toISOString(),
      releaseNoticeSent: false,
    });
  });

  it('Sync Center release notifies per term and shows groupActive', async () => {
    await linkGroup();
    const source = await ctx.prisma.googleSheetSource.create({
      data: {
        generationId,
        termId,
        spreadsheetId: 'sheet-group-chat-test',
        label: 'Term 2 sheet',
        createdById: adminId,
      },
    });
    const status = (await admin.get(`${V1}/sources/release?ids=${source.id}`).expect(200))
      .body as Array<Record<string, unknown>>;
    expect(status[0]).toMatchObject({ sourceId: source.id, groupActive: true, state: 'HIDDEN' });

    const res = (
      await admin
        .post(`${V1}/sources/release`, {
          sourceIds: [source.id],
          visible: true,
          notifyGroup: true,
        })
        .expect(200)
    ).body;
    expect(res).toEqual([
      expect.objectContaining({ sourceId: source.id, newState: 'RELEASED', notice: 'QUEUED' }),
    ]);
    expect(await termNotices()).toHaveLength(1);
    const hidden = (
      await admin
        .post(`${V1}/sources/release`, { sourceIds: [source.id], visible: false })
        .expect(200)
    ).body;
    expect(hidden[0].notice).toBeNull();
    expect(await termNotices()).toHaveLength(1);
  });

  it('Sync Center hide notifies a fully released term only, once per term', async () => {
    await linkGroup();
    const sheets = [];
    for (const [i, status] of (['ACTIVE', 'PENDING'] as const).entries()) {
      sheets.push(
        await ctx.prisma.googleSheetSource.create({
          data: {
            generationId,
            termId,
            status,
            spreadsheetId: `sheet-group-chat-hide-${i}`,
            label: `Term 2 sheet ${i}`,
            createdById: adminId,
          },
        }),
      );
    }
    const hide = async (sourceIds: string[]) =>
      (
        await admin
          .post(`${V1}/sources/release`, { sourceIds, visible: false, notifyGroup: true })
          .expect(200)
      ).body as Array<{ sourceId: string; notice: string | null }>;

    // Not fully released before: no tick box in the UI, and no notice if asked anyway.
    await ctx.prisma.courseOffering.update({
      where: { id: offeringIds[0] },
      data: { visibility: 'VISIBLE' },
    });
    expect((await hide([sheets[0]!.id])).map((r) => r.notice)).toEqual([null]);
    expect(await termNotices()).toHaveLength(0);

    await admin
      .post(`${V1}/sources/release`, { sourceIds: [sheets[0]!.id], visible: true })
      .expect(200);
    const res = await hide(sheets.map((s) => s.id));
    expect(res.map((r) => r.notice)).toEqual(['QUEUED', null]);
    const rows = await termNotices();
    expect(rows.map((r) => [r.kind, r.status])).toEqual([['TERM_HIDDEN', 'PENDING']]);
    expect(await queued(rows[0]!.id)).toBe(true);
    const lastHidden = async (sourceId: string) =>
      (
        await ctx.prisma.auditLog.findFirstOrThrow({
          where: { action: 'source.hidden', entityId: sourceId },
          orderBy: { createdAt: 'desc' },
        })
      ).metadata;
    expect(await lastHidden(sheets[0]!.id)).toMatchObject({
      oldState: 'RELEASED',
      notice: 'QUEUED',
      notificationId: rows[0]!.id,
    });
    expect(await lastHidden(sheets[1]!.id)).not.toHaveProperty('notice');

    // Within 10 minutes of that hide notice: reported as NOT_SENT, no new row.
    await admin
      .post(`${V1}/sources/release`, { sourceIds: [sheets[0]!.id], visible: true })
      .expect(200);
    expect((await hide([sheets[0]!.id])).map((r) => r.notice)).toEqual(['NOT_SENT']);
    expect(await termNotices()).toHaveLength(1);
    expect(await lastHidden(sheets[0]!.id)).toMatchObject({
      notice: 'NOT_SENT',
      notificationId: null,
      noticeReason: 'HIDE_NOTICE_TOO_SOON',
    });
  });

  it('the active and pending sheet of one term: one row, one QUEUED', async () => {
    await linkGroup();
    const sheets = [];
    for (const [i, status] of (['ACTIVE', 'PENDING'] as const).entries()) {
      sheets.push(
        await ctx.prisma.googleSheetSource.create({
          data: {
            generationId,
            termId,
            status,
            spreadsheetId: `sheet-group-chat-test-${i}`,
            label: `Term 2 sheet ${i}`,
            createdById: adminId,
          },
        }),
      );
    }
    const res = (
      await admin
        .post(`${V1}/sources/release`, {
          sourceIds: sheets.map((s) => s.id),
          visible: true,
          notifyGroup: true,
        })
        .expect(200)
    ).body as Array<{ sourceId: string; notice: string | null }>;
    expect(res.map((r) => r.notice)).toEqual(['QUEUED', null]);
    expect(await termNotices()).toHaveLength(1);
    // Already released, asked again: null (could not have been notified), no row.
    const again = (
      await admin
        .post(`${V1}/sources/release`, {
          sourceIds: [sheets[0]!.id],
          visible: true,
          notifyGroup: true,
        })
        .expect(200)
    ).body;
    expect(again[0].notice).toBeNull();
    // Newly released again within the hour: NOT_SENT (the guard).
    await admin.post(`${V1}/sources/release`, { sourceIds: [sheets[0]!.id], visible: false });
    const tooSoon = (
      await admin
        .post(`${V1}/sources/release`, {
          sourceIds: [sheets[0]!.id],
          visible: true,
          notifyGroup: true,
        })
        .expect(200)
    ).body;
    expect(tooSoon[0].notice).toBe('NOT_SENT');
    expect(await termNotices()).toHaveLength(1);
  });

  it('lists notices five per page', async () => {
    await linkGroup();
    for (let i = 0; i < 7; i += 1) {
      await ctx.prisma.chatNotification.create({
        data: {
          generationId,
          kind: 'TEST',
          dedupeKey: `test:paging:${i}`,
          createdAt: new Date(Date.now() - i * 60_000),
        },
      });
    }
    const url = `${V1}/generations/${generationId}/chat/notifications`;
    const page1 = (await admin.get(url).expect(200)).body;
    expect(page1).toMatchObject({ page: 1, pageSize: 5, total: 7 });
    expect(page1.items).toHaveLength(5);
    expect(Object.keys(page1.items[0]).toSorted()).toEqual(
      ['createdAt', 'id', 'kind', 'reason', 'sentAt', 'status', 'termNumber'].toSorted(),
    );
    const page2 = (await admin.get(`${url}?page=2`).expect(200)).body;
    expect(page2.items).toHaveLength(2);
    await admin.get(`${url}?page=0`).expect(400);
  });

  it('unlinking removes the link and keeps notices and codes', async () => {
    await linkGroup();
    await admin.post(`${V1}/generations/${generationId}/chat/link-code`).expect(200);
    await admin.post(`${V1}/generations/${generationId}/chat/test`).expect(202);
    const view = (await admin.delete(`${V1}/generations/${generationId}/chat`).expect(200)).body;
    expect(view.link).toBeNull();
    expect(view.active).toBe(false);
    expect(await ctx.prisma.generationChat.count()).toBe(0);
    expect(await ctx.prisma.chatNotification.count()).toBe(1);
    expect(await ctx.prisma.chatLinkCode.count()).toBe(1);
    expect((await ctx.prisma.chatLinkCode.findFirstOrThrow()).revokedAt).not.toBeNull();
    expect(view.pendingCode).toBeNull();
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'group_chat.unlinked' },
    });
    expect(JSON.stringify(audit.metadata)).not.toContain(CHAT_ID);
    // Unlinking again is a no-op (no second audit entry).
    await admin.delete(`${V1}/generations/${generationId}/chat`).expect(200);
    expect(await ctx.prisma.auditLog.count({ where: { action: 'group_chat.unlinked' } })).toBe(1);
  });
});

describe('group chat notices without a bot', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp({ env: { TELEGRAM_BOT_USERNAME: '' } });
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('reports the bot as not configured and refuses codes', async () => {
    await resetState(ctx);
    await seedUser(ctx, { ...ADMIN, role: 'ADMIN' });
    const admin = api(await login(ctx, ADMIN.username, ADMIN.password));
    const generationId = (
      await admin
        .post(`${V1}/generations`, {
          code: 'GEN2098',
          name: 'Generation 2098',
          startDate: '2026-11-02',
        })
        .expect(201)
    ).body.id;
    const view = (await admin.get(`${V1}/generations/${generationId}/chat`).expect(200)).body;
    expect(view).toMatchObject({ botConfigured: false, botUsername: null, active: false });
    const res = await admin.post(`${V1}/generations/${generationId}/chat/link-code`).expect(422);
    expect(res.body.error.code).toBe('BOT_NOT_CONFIGURED');
    expect(await ctx.prisma.chatLinkCode.count()).toBe(0);
    const detail = (await admin.get(`${V1}/generations/${generationId}`).expect(200)).body;
    expect(detail.groupActive).toBe(false);
  });
});
