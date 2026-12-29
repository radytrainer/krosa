import type { StaffAccount, StaffCredential } from '@ssrs/shared';
import {
  api,
  createTestApp,
  insertSession,
  login,
  resetState,
  seedUser,
  type SeedUserOptions,
  type TestContext,
} from './support/test-app.js';
import { testPassword } from './support/credentials.js';

const USERS = '/api/v1/admin/users';
const ACCOUNTS = '/api/v1/admin/student-accounts';
const AUDIT = '/api/v1/admin/audit-logs';
const ZERO = '00000000-0000-7000-8000-000000000000';

const actions = (body: { data: { action: string }[] }) => body.data.map((r) => r.action).toSorted();

describe('staff and student accounts', () => {
  let ctx: TestContext;
  let admin: ReturnType<typeof api>;
  let adminId: string;

  const seed = (username: string, options: Partial<SeedUserOptions> = {}) =>
    seedUser(ctx, { username, password: '', passwordHash: 'unused', role: 'STAFF', ...options });
  const signedIn = async (id: string) => api(await insertSession(ctx, id));
  const row = (id: string) =>
    ctx.prisma.user.findUniqueOrThrow({ where: { id }, include: { staffRole: true } });
  const audits = (action: string) => ctx.prisma.auditLog.findMany({ where: { action } });
  const reasons = async (userId: string) =>
    (await ctx.prisma.authSession.findMany({ where: { userId } })).map((s) => s.revokeReason);

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => ctx.close());
  beforeEach(async () => {
    await resetState(ctx);
    adminId = (await seed('the-admin', { staffRole: 'ADMIN' })).id;
    admin = await signedIn(adminId);
  });

  describe('POST /admin/users', () => {
    const body = { username: 'coord.one', displayName: 'Coordinator One', role: 'COORDINATOR' };

    it('creates a STAFF account with one role and a temporary password shown once', async () => {
      const res = await admin.post(USERS, body).expect(201);
      expect(res.headers['cache-control']).toBe('no-store');
      const credential = res.body as StaffCredential;
      expect(Object.keys(credential).toSorted()).toEqual([
        'expiresAt',
        'id',
        'temporaryPassword',
        'username',
      ]);
      const saved = await row(credential.id);
      expect(saved).toMatchObject({
        username: 'coord.one',
        displayName: 'Coordinator One',
        role: 'STAFF',
        status: 'ACTIVE',
        mustChangePassword: true,
      });
      expect(saved.passwordExpiresAt?.toISOString()).toBe(credential.expiresAt);
      expect(saved.staffRole).toMatchObject({ roleCode: 'COORDINATOR', assignedBy: adminId });

      const session = await login(ctx, 'coord.one', credential.temporaryPassword);
      expect(session.body.user).toMatchObject({
        role: { code: 'COORDINATOR', name: 'Coordinator' },
        mustChangePassword: true,
      });
      const blocked = await session.agent.get('/api/v1/admin/generations').expect(403);
      expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
      await api(session)
        .post('/api/v1/auth/change-password', {
          currentPassword: credential.temporaryPassword,
          newPassword: testPassword('coordinator'),
        })
        .expect(204);
      await session.agent.get('/api/v1/admin/generations').expect(200);
      await session.agent.get(USERS).expect(403);

      const [entry] = await audits('user.created');
      expect(entry).toMatchObject({ actorUserId: adminId, entityId: credential.id });
      expect(entry?.metadata).toEqual({ username: 'coord.one', role: 'COORDINATOR' });
      const everything = JSON.stringify([
        await ctx.prisma.auditLog.findMany(),
        await ctx.prisma.user.findMany(),
      ]);
      expect(everything).not.toContain(credential.temporaryPassword);
    });

    it('refuses a taken username and one that looks like a student ID', async () => {
      await seed('taken');
      await seed('GEN26-0001', { role: 'STUDENT' });
      for (const username of ['taken', 'TAKEN', 'gen26-0001', 'GEN26.0001', 'Gen260001']) {
        const res = await admin.post(USERS, { ...body, username }).expect(409);
        expect([username, res.body.error.code]).toEqual([username, 'USERNAME_TAKEN']);
      }
      expect(await audits('user.created')).toEqual([]);
    });

    it('refuses bad input, the student role and extra fields', async () => {
      for (const bad of [
        { ...body, username: 'ab' },
        { ...body, username: '1abc' },
        { ...body, username: 'has space' },
        { ...body, displayName: '' },
        { ...body, displayName: 'Zero\u200Bwidth' },
        { ...body, role: 'STUDENT' },
        { ...body, role: 'OWNER' },
        { ...body, role: null },
        { ...body, permissions: ['audit.read'] },
        { ...body, status: 'ACTIVE' },
      ]) {
        await admin.post(USERS, bad).expect(400);
      }
      expect(await ctx.prisma.user.count()).toBe(1);
    });
  });

  it('lists staff only, with filters, search and paging, sorted by username', async () => {
    await seed('b-manager', { role: 'ADMIN', staffRole: 'MANAGER' });
    await seed('a-trainer', { staffRole: 'TRAINER', status: 'DISABLED' });
    await seed('c-none', { role: 'ADMIN', staffRole: null });
    await seed('GEN26-0001', { role: 'STUDENT' });
    const list = async (query = '') => {
      const res = await admin.get(`${USERS}${query}`).expect(200);
      return res.body as { data: StaffAccount[]; meta: { total: number } };
    };
    const all = await list();
    expect(all.data.map((u) => u.username)).toEqual([
      'a-trainer',
      'b-manager',
      'c-none',
      'the-admin',
    ]);
    expect(all.meta.total).toBe(4);
    expect(all.data.map((u) => u.role?.code ?? null)).toEqual([
      'TRAINER',
      'MANAGER',
      null,
      'ADMIN',
    ]);
    expect(all.data.map((u) => u.isSelf)).toEqual([false, false, false, true]);
    expect(Object.keys(all.data[0]!).toSorted()).toEqual([
      'createdAt',
      'displayName',
      'id',
      'isSelf',
      'lastLoginAt',
      'mustChangePassword',
      'role',
      'status',
      'username',
    ]);
    const names = async (query: string) => (await list(query)).data.map((u) => u.username);
    expect(await names('?role=MANAGER')).toEqual(['b-manager']);
    expect(await names('?status=DISABLED')).toEqual(['a-trainer']);
    expect(await names('?q=MANAG')).toEqual(['b-manager']);
    expect(await names('?q=GEN26')).toEqual([]);
    expect(await names('?page=2&pageSize=3')).toEqual(['the-admin']);
    await admin.get(`${USERS}?role=STUDENT`).expect(400);
  });

  describe('changes to an account', () => {
    it('changes the name without ending sessions, and the role with', async () => {
      const user = await seed('changing', { role: 'ADMIN', staffRole: 'MANAGER' });
      const them = await signedIn(user.id);
      await admin.patch(`${USERS}/${user.id}`, { displayName: ' New Name ' }).expect(200);
      await them.get('/api/v1/admin/generations').expect(200);
      expect((await audits('user.updated'))[0]?.metadata).toEqual({
        username: 'changing',
        fields: ['displayName'],
      });

      const res = await admin.patch(`${USERS}/${user.id}`, { role: 'TRAINER' }).expect(200);
      expect(res.body).toMatchObject({
        displayName: 'New Name',
        role: { code: 'TRAINER', name: 'Trainer' },
      });
      await them.get('/api/v1/auth/me').expect(401);
      expect(await reasons(user.id)).toEqual(['ADMIN']);
      expect((await audits('user.role.changed'))[0]?.metadata).toEqual({
        username: 'changing',
        from: 'MANAGER',
        to: 'TRAINER',
      });
      // users.role of an existing account is never written.
      expect((await row(user.id)).role).toBe('ADMIN');

      // The same role again changes nothing.
      await signedIn(user.id);
      await admin.patch(`${USERS}/${user.id}`, { role: 'TRAINER' }).expect(200);
      expect(await audits('user.role.changed')).toHaveLength(1);
      expect((await reasons(user.id)).filter((r) => r === null)).toHaveLength(1);
    });

    it('gives a role to an account that has none', async () => {
      const user = await seed('no-role', { role: 'ADMIN', staffRole: null });
      await admin.patch(`${USERS}/${user.id}`, { role: 'MANAGER' }).expect(200);
      await (await signedIn(user.id)).get('/api/v1/admin/generations').expect(200);
      expect((await audits('user.role.changed'))[0]?.metadata).toMatchObject({
        from: null,
        to: 'MANAGER',
      });
    });

    it('disables (sessions end) and enables', async () => {
      const user = await seed('switched');
      const them = await signedIn(user.id);
      const off = await admin.patch(`${USERS}/${user.id}/status`, { status: 'DISABLED' });
      expect(off.body).toMatchObject({ id: user.id, status: 'DISABLED' });
      await them.get('/api/v1/auth/me').expect(401);
      expect(await reasons(user.id)).toEqual(['ACCOUNT_DISABLED']);
      const reset = await admin.post(`${USERS}/${user.id}/reset-password`).expect(409);
      expect(reset.body.error.code).toBe('ACCOUNT_DISABLED');
      const on = await admin.patch(`${USERS}/${user.id}/status`, { status: 'ACTIVE' }).expect(200);
      expect(on.body.status).toBe('ACTIVE');
      expect(await audits('user.disabled')).toHaveLength(1);
      expect(await audits('user.enabled')).toHaveLength(1);
      await admin.patch(`${USERS}/${user.id}/status`, { status: 'PENDING' }).expect(400);
    });

    it('resets a password: sessions end, the old one stops, the new one must be changed', async () => {
      const old = testPassword('old-staff');
      const user = await seedUser(ctx, { username: 'forgot', password: old });
      const them = await signedIn(user.id);
      const res = await admin.post(`${USERS}/${user.id}/reset-password`).expect(200);
      expect(res.headers['cache-control']).toBe('no-store');
      await them.get('/api/v1/auth/me').expect(401);
      expect(await reasons(user.id)).toEqual(['PASSWORD_RESET']);
      await expect(login(ctx, 'forgot', old)).rejects.toThrow(/401/);
      const session = await login(ctx, 'forgot', res.body.temporaryPassword);
      expect(session.body.user.mustChangePassword).toBe(true);
      expect((await audits('user.credentials.issued'))[0]?.metadata).toEqual({
        username: 'forgot',
      });
      expect(JSON.stringify(await ctx.prisma.auditLog.findMany())).not.toContain(
        res.body.temporaryPassword,
      );
    });

    it('answers 404 for a student and an unknown id, and changes nothing', async () => {
      const user = await seed('GEN26-0001', { role: 'STUDENT' });
      const student = await ctx.prisma.student.findUniqueOrThrow({ where: { userId: user.id } });
      const before = await row(user.id);
      for (const id of [user.id, student.id, ZERO]) {
        await admin.patch(`${USERS}/${id}`, { displayName: 'X' }).expect(404);
        await admin.patch(`${USERS}/${id}`, { role: 'MANAGER' }).expect(404);
        await admin.patch(`${USERS}/${id}/status`, { status: 'DISABLED' }).expect(404);
        const res = await admin.post(`${USERS}/${id}/reset-password`).expect(404);
        expect(res.body.error.code).toBe('NOT_FOUND');
      }
      expect(await row(user.id)).toEqual(before);
    });

    it('refuses the own role, status and password reset; the own name is fine', async () => {
      await seed('second-admin', { staffRole: 'ADMIN' });
      const me = `${USERS}/${adminId}`;
      for (const res of [
        await admin.patch(me, { role: 'MANAGER' }),
        await admin.patch(`${me}/status`, { status: 'DISABLED' }),
        await admin.post(`${me}/reset-password`),
      ]) {
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('SELF_CHANGE');
      }
      await admin.patch(me, { displayName: 'Me' }).expect(200);
    });
  });

  describe('the last active Admin', () => {
    it.each([
      [
        'given another role',
        (id: string) => ({ url: `${USERS}/${id}`, body: { role: 'MANAGER' } }),
      ],
      [
        'disabled',
        (id: string) => ({ url: `${USERS}/${id}/status`, body: { status: 'DISABLED' } }),
      ],
    ])('two Admins acting on each other at once: only one is %s', async (_name, change) => {
      for (let round = 0; round < 5; round++) {
        await resetState(ctx);
        const a = await seed('admin-a', { staffRole: 'ADMIN' });
        const b = await seed('admin-b', { staffRole: 'ADMIN' });
        const [asA, asB] = [await signedIn(a.id), await signedIn(b.id)];
        const results = await Promise.all([
          asA.patch(change(b.id).url, change(b.id).body),
          asB.patch(change(a.id).url, change(a.id).body),
        ]);
        const statuses = results.map((r) => r.status).toSorted();
        expect(statuses[0]).toBe(200);
        // The loser is refused: under the lock, or already by the guard once its session ended.
        expect([401, 403, 409]).toContain(statuses[1]);
        const loser = results.find((r) => r.status === 409);
        if (loser) expect(loser.body.error.code).toBe('LAST_ADMIN');
        expect(
          await ctx.prisma.user.count({
            where: { status: 'ACTIVE', staffRole: { roleCode: 'ADMIN' } },
          }),
        ).toBe(1);
      }
    });

    it('is refused with LAST_ADMIN once the lock is free, whatever the guard had seen', async () => {
      const b = await seed('admin-b', { staffRole: 'ADMIN' });
      const asB = await signedIn(b.id);
      // The other Admin's change is made to wait at the lock, after its guard has passed.
      let pending: Promise<{ status: number; body: { error: { code: string } } }>;
      await ctx.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ssrs:staff-accounts'))`;
        pending = asB.patch(`${USERS}/${adminId}`, { role: 'TRAINER' }).then((r) => r);
        for (let i = 0; i < 100; i++) {
          const [waiting] = await ctx.prisma.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
          if (waiting?.n) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        await tx.user.update({ where: { id: b.id }, data: { status: 'DISABLED' } });
      });
      const res = await pending!;
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LAST_ADMIN');
    });

    it('a disabled Admin does not count, and can be given another role', async () => {
      const off = await seed('admin-off', { staffRole: 'ADMIN', status: 'DISABLED' });
      await admin.patch(`${USERS}/${off.id}`, { role: 'TRAINER' }).expect(200);
    });
  });

  describe('student accounts', () => {
    beforeEach(async () => {
      const generation = await ctx.prisma.generation.create({
        data: { code: 'GEN2099', name: 'Generation 2099', startDate: new Date('2099-01-05') },
      });
      for (const [code, className, status] of [
        ['TEST2099-002', 'B', 'ACTIVE'],
        ['TEST2099-001', 'A', 'PENDING'],
        ['TEST2099-003', null, 'DISABLED'],
      ] as const) {
        await ctx.prisma.student.create({
          data: {
            studentCode: code,
            fullName: `TEST ${code}`,
            className,
            studyStatusReason: null,
            generation: { connect: { id: generation.id } },
            user: { create: { username: code, role: 'STUDENT', status, passwordHash: 'x' } },
          },
        });
      }
    });

    it('lists only identity, class and status', async () => {
      const { body } = await admin.get(ACCOUNTS).expect(200);
      expect(body.meta.total).toBe(3);
      expect(body.data.map((s: object) => ({ ...s, id: 'id' }))).toEqual([
        {
          id: 'id',
          studentCode: 'TEST2099-001',
          fullName: 'TEST TEST2099-001',
          generationCode: 'GEN2099',
          className: 'A',
          status: 'PENDING',
        },
        expect.objectContaining({ studentCode: 'TEST2099-002', className: 'B', status: 'ACTIVE' }),
        expect.objectContaining({ studentCode: 'TEST2099-003', className: null }),
      ]);
    });

    it('filters, searches and lists the groups', async () => {
      const groups = (await admin.get(`${ACCOUNTS}/groups`).expect(200)).body;
      expect(groups).toEqual([
        { generationId: expect.any(String), generationCode: 'GEN2099', classes: ['A', 'B'] },
      ]);
      const codes = async (query: string) =>
        (await admin.get(`${ACCOUNTS}?${query}`).expect(200)).body.data.map(
          (s: { studentCode: string }) => s.studentCode,
        );
      expect(await codes(`generationId=${groups[0].generationId}&className=B`)).toEqual([
        'TEST2099-002',
      ]);
      expect(await codes(`generationId=${ZERO}`)).toEqual([]);
      expect(await codes('status=DISABLED')).toEqual(['TEST2099-003']);
      expect(await codes('q=099-001')).toEqual(['TEST2099-001']);
      expect(await codes('page=2&pageSize=2')).toEqual(['TEST2099-003']);
    });

    it('a status change answers with the account only, not the academic profile', async () => {
      const student = await ctx.prisma.student.findUniqueOrThrow({
        where: { studentCode: 'TEST2099-002' },
      });
      const { body } = await admin
        .patch(`/api/v1/admin/students/${student.id}/status`, { status: 'DISABLED' })
        .expect(200);
      expect(body).toEqual({
        id: student.id,
        studentCode: 'TEST2099-002',
        fullName: 'TEST TEST2099-002',
        generationCode: 'GEN2099',
        className: 'B',
        status: 'DISABLED',
      });
    });
  });

  describe('audit log', () => {
    const ACCOUNT_EVENTS = [
      'admin.created',
      'auth.login.success',
      'student.account.disabled',
      'student.credentials.issued',
      'student.password.reset',
      'user.created',
    ];
    const OTHER_EVENTS = [
      'admin.createdness',
      'generation.created',
      'student.name.changed',
      'student.synced',
      'sync.completed',
      'term.released',
    ];

    beforeEach(async () => {
      await ctx.prisma.auditLog.createMany({
        data: [...ACCOUNT_EVENTS, ...OTHER_EVENTS].map((action) => ({
          action,
          actorType: 'USER' as const,
          actorUserId: adminId,
          entityType: 'thing',
          entityId: 'one',
        })),
      });
    });

    it('shows an Admin account events only, and no filter widens that', async () => {
      const all = (await admin.get(AUDIT).expect(200)).body;
      expect(actions(all)).toEqual(ACCOUNT_EVENTS);
      expect(all.meta.total).toBe(ACCOUNT_EVENTS.length);
      for (const query of [
        ...OTHER_EVENTS.map((a) => `action=${a}`),
        'action=generation.',
        'action=sync.',
        'action=student.name.',
      ]) {
        const { body } = await admin.get(`${AUDIT}?${query}`).expect(200);
        expect({ query, data: body.data, total: body.meta.total }).toEqual({
          query,
          data: [],
          total: 0,
        });
      }
      for (const query of [
        'entityType=thing',
        'entityId=one',
        `actorUserId=${adminId}`,
        'from=2000-01-01T00:00:00Z',
      ]) {
        const { body } = await admin.get(`${AUDIT}?${query}`).expect(200);
        expect({ query, actions: actions(body), total: body.meta.total }).toEqual({
          query,
          actions: ACCOUNT_EVENTS,
          total: ACCOUNT_EVENTS.length,
        });
      }
      const student = (await admin.get(`${AUDIT}?action=student.`).expect(200)).body;
      expect(actions(student)).toEqual([
        'student.account.disabled',
        'student.credentials.issued',
        'student.password.reset',
      ]);
      const page = (await admin.get(`${AUDIT}?page=2&pageSize=3`).expect(200)).body;
      expect(page.data).toHaveLength(3);
      expect(page.meta.total).toBe(6);
    });

    it('shows a Manager everything, with the role names of the actors', async () => {
      const manager = await signedIn((await seed('a-manager')).id);
      const student = await seed('GEN26-0001', { role: 'STUDENT' });
      const none = await seed('no-role', { role: 'ADMIN', staffRole: null });
      await ctx.prisma.auditLog.createMany({
        data: [student.id, none.id, ZERO].map((actorUserId) => ({
          action: 'auth.logout',
          actorType: 'USER' as const,
          actorUserId,
        })),
      });
      const all = (await manager.get(`${AUDIT}?entityType=thing`).expect(200)).body;
      expect(all.meta.total).toBe(ACCOUNT_EVENTS.length + OTHER_EVENTS.length);
      expect(all.data[0].actor).toEqual({ id: adminId, username: 'the-admin', role: 'Admin' });
      const outs = (await manager.get(`${AUDIT}?action=auth.logout`).expect(200)).body.data as {
        actorUserId: string;
        actor: { role: string | null } | null;
      }[];
      const actorOf = (id: string) => outs.find((r) => r.actorUserId === id)?.actor;
      expect(actorOf(student.id)).toMatchObject({ role: 'Student' });
      expect(actorOf(none.id)).toMatchObject({ role: null });
      expect(actorOf(ZERO)).toBeNull();
    });
  });
});
