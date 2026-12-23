import { createOwnerTestClient } from '@ssrs/database/testing';
import type { PrismaClient } from '@ssrs/database';
import {
  api,
  createTestApp,
  insertSession,
  resetState,
  seedUser,
  type SeedUserOptions,
  type TestContext,
} from '../support/test-app.js';

/**
 * QA, roles and permissions (decisions.md RO1–RO9): cases next to roles.integration-spec.ts and
 * users.integration-spec.ts. Invented accounts only.
 */
const USERS = '/api/v1/admin/users';
const STUDENTS = '/api/v1/admin/student-accounts';
const ZERO = '00000000-0000-4000-8000-000000000000';

describe('QA: roles and staff accounts', () => {
  let ctx: TestContext;
  let owner: PrismaClient;
  let admin: ReturnType<typeof api>;

  const seed = (username: string, options: Partial<SeedUserOptions> = {}) =>
    seedUser(ctx, { username, password: '', passwordHash: 'unused', role: 'STAFF', ...options });
  const signedIn = async (id: string) => api(await insertSession(ctx, id));

  beforeAll(async () => {
    ctx = await createTestApp();
    owner = createOwnerTestClient();
  });
  afterAll(async () => {
    await owner.$disconnect();
    await ctx.close();
  });
  beforeEach(async () => {
    await resetState(ctx);
    admin = await signedIn((await seed('the-admin', { staffRole: 'ADMIN' })).id);
  });

  it('the stored set decides: a permission taken out of it is refused on the next request', async () => {
    const manager = await signedIn((await seed('a-manager')).id);
    const item = { setCode: 'ACADEMIC', permission: 'scores.release' };
    await manager
      .get('/api/v1/admin/sources/release')
      .expect((r) => expect(r.status).not.toBe(403));
    await owner.permissionSetItem.delete({ where: { setCode_permission: item } });
    try {
      await manager.get('/api/v1/admin/sources/release').expect(403);
      await manager.post(`/api/v1/admin/terms/${ZERO}/release`, { visible: true }).expect(403);
      await manager.get('/api/v1/admin/generations').expect(200);
      const me = await manager.get('/api/v1/auth/me').expect(200);
      expect(me.body.permissions).not.toContain('scores.release');
      // sync.run alone may not release with a sync; without a release it passes the check.
      const sync = (body: object) => manager.post('/api/v1/admin/sync', { scope: 'ALL', ...body });
      await sync({ releaseAfterSync: true }).expect(403);
      expect((await sync({})).status).not.toBe(403);
    } finally {
      await owner.permissionSetItem.create({ data: item });
    }
    await manager
      .get('/api/v1/admin/sources/release')
      .expect((r) => expect(r.status).not.toBe(403));
  });

  it('refuses bad query parameters and ids on the account lists', async () => {
    for (const query of [
      '?page=0',
      '?page=-1',
      '?page=abc',
      '?pageSize=0',
      '?pageSize=100000',
      '?status=GONE',
      '?q=',
      '?q[]=a&q[]=b',
      '?unknown=1',
    ]) {
      expect([query, (await admin.get(`${USERS}${query}`)).status]).toEqual([query, 400]);
      expect([query, (await admin.get(`${STUDENTS}${query}`)).status]).toEqual([query, 400]);
    }
    await admin.get(`${STUDENTS}?generationId=nope`).expect(400);
    await admin.patch(`${USERS}/nope`, { displayName: 'X' }).expect(400);
    // Beyond the last page: empty, with the true total.
    const far = await admin.get(`${USERS}?page=50`).expect(200);
    expect(far.body).toMatchObject({ data: [], meta: { total: 1 } });
    expect((await admin.get(STUDENTS).expect(200)).body).toMatchObject({ data: [] });
    expect((await admin.get(`${STUDENTS}/groups`).expect(200)).body).toEqual([]);
  });

  it('two creations of one username at once: one account, one 409', async () => {
    for (let round = 0; round < 3; round++) {
      const username = `twice-${round}`;
      const body = { username, displayName: 'Twice', role: 'TRAINER' };
      const results = await Promise.all([
        admin.post(USERS, body),
        admin.post(USERS, { ...body, username: username.toUpperCase() }),
      ]);
      expect(results.map((r) => r.status).toSorted()).toEqual([201, 409]);
      expect(await ctx.prisma.user.count({ where: { username } })).toBe(1);
    }
  });

  it('a student reaches no account route, and a disabled Admin nothing at all', async () => {
    const student = await signedIn((await seed('GEN26-0001', { role: 'STUDENT' })).id);
    for (const url of [USERS, STUDENTS, `${STUDENTS}/groups`, '/api/v1/admin/audit-logs']) {
      await student.get(url).expect(403);
    }
    const second = await seed('second-admin', { staffRole: 'ADMIN' });
    const them = await signedIn(second.id);
    await them.get(USERS).expect(200);
    await ctx.prisma.user.update({ where: { id: second.id }, data: { status: 'DISABLED' } });
    await them.get(USERS).expect(401);
  });

  it('a student account is never given a role through the API', async () => {
    const student = await seed('GEN26-0002', { role: 'STUDENT' });
    await admin.patch(`${USERS}/${student.id}`, { role: 'ADMIN' }).expect(404);
    expect(await ctx.prisma.userRoleAssignment.count({ where: { userId: student.id } })).toBe(0);
  });
});
