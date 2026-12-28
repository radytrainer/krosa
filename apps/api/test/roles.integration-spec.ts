import { tmpdir } from 'node:os';
import { PERMISSIONS, ROLE_CODES, type Permission } from '@ssrs/shared';
import { SignJWT } from 'jose';
import request from 'supertest';
import { JWT_AUDIENCE, JWT_ISSUER } from '../src/auth/token.service.js';
import { PrismaService } from '../src/infra/prisma.service.js';
import { generateApiKey, hashApiKey } from '../src/integration/integration-key.js';
import { call, fillPath, liveRoutes } from './qa/support.js';
import {
  clearRateLimits,
  createTestApp,
  insertSession,
  resetState,
  seedUser,
  WEB_ORIGIN,
  type LoggedIn,
  type SeedUserOptions,
  type TestContext,
} from './support/test-app.js';

/**
 * Who may call what (decisions.md RO1–RO12). Both tables below are written out by hand on
 * purpose: a new route, a changed permission or a changed role must be changed here too.
 */
type Policy = 'public' | 'any' | 'integration' | Permission | readonly Permission[];

const ROUTES: Record<string, Policy> = {
  'GET /health': 'public',
  'GET /health/ready': 'public',
  'POST /auth/login': 'public',
  'POST /auth/refresh': 'public',
  'POST /auth/logout': 'public',
  'POST /auth/change-password': 'any',
  'POST /auth/heartbeat': 'any',
  'GET /auth/live': 'any',
  'GET /auth/me': 'any',

  'GET /integration/generations/:generationCode/students': 'integration',
  'GET /integration/generations/:generationCode/students/sync': 'integration',
  'GET /integration/students/:studentId': 'integration',
  'GET /integration/students/:studentId/sync': 'integration',

  'GET /student/me': 'results.own.read',
  'GET /student/me/results': 'results.own.read',
  'GET /student/me/summary': 'results.own.read',
  'GET /student/me/courses': 'results.own.read',
  'GET /student/me/courses/:offeringId': 'results.own.read',

  'GET /admin/dashboard': 'generations.read',

  'GET /admin/generations': 'generations.read',
  'POST /admin/generations': 'generations.manage',
  'GET /admin/generations/:id': 'generations.read',
  'PATCH /admin/generations/:id': 'generations.manage',
  'GET /admin/generations/:id/code-change': 'generations.manage',
  'PATCH /admin/generations/:id/code': 'generations.manage',
  'GET /admin/generations/:id/deletion-preview': 'generations.delete',
  'DELETE /admin/generations/:id': 'generations.delete',
  'POST /admin/generations/:id/archive': 'generations.manage',
  'POST /admin/generations/:id/activate': 'generations.manage',
  'GET /admin/generations/:id/terms': 'generations.read',
  'POST /admin/terms/:id/release': 'scores.release',
  'PATCH /admin/terms/:id': 'generations.manage',

  'GET /admin/generations/:id/chat': 'notices.manage',
  'POST /admin/generations/:id/chat/link-code': 'notices.manage',
  'DELETE /admin/generations/:id/chat': 'notices.manage',
  'PUT /admin/generations/:id/chat': 'notices.manage',
  'POST /admin/generations/:id/chat/test': 'notices.manage',
  'GET /admin/generations/:id/chat/notifications': 'notices.manage',
  'POST /admin/terms/:id/notice': 'notices.manage',

  'GET /admin/monitoring/generations': 'monitoring.read',
  'GET /admin/monitoring/terms/:generationId/:termNumber/subjects': 'monitoring.read',
  'GET /admin/monitoring/subjects/summary': 'monitoring.read',
  'GET /admin/monitoring/subjects/students': 'monitoring.read',

  'GET /admin/programs': 'generations.read',
  'GET /admin/terms/:id/classes': 'generations.read',
  'PUT /admin/terms/:id/classes': 'generations.manage',
  'GET /admin/terms/:id/student-issues': 'students.read',
  'POST /admin/student-issues/:id/approve': 'students.manage',
  'POST /admin/student-issues/:id/reverse': 'students.manage',
  'PUT /admin/students/:id/terms/:termId': 'students.manage',

  'GET /admin/sources/:id/mappings': 'sheets.read',
  'POST /admin/sources/:id/mappings/:mappingId/confirm': 'sheets.manage',
  'POST /admin/sources/:id/mappings/:mappingId/ignore': 'sheets.manage',
  'POST /admin/sources/:id/mappings/:mappingId/reopen': 'sheets.manage',
  'GET /admin/sources/:id/preview': 'sheets.read',
  'POST /admin/sources/:id/preview': 'sheets.manage',
  'GET /admin/sources/:id/preview/:previewId/issues': 'sheets.read',
  'POST /admin/sources/:id/preview/:previewId/confirm': 'sheets.manage',
  'POST /admin/sources/:id/detect': 'sheets.manage',

  'GET /admin/sources/release': 'scores.release',
  'POST /admin/sources/release': 'scores.release',
  'GET /admin/sources/service-account': 'sheets.read',
  'GET /admin/generations/:id/sources': 'sheets.read',
  'POST /admin/terms/:id/sources': 'sheets.manage',
  'GET /admin/term-workbooks': 'sheets.read',
  'POST /admin/terms/:id/sources/check': 'sheets.manage',
  'POST /admin/terms/:id/sources/change': 'sheets.manage',
  'POST /admin/sources/:id/discard': 'sheets.manage',
  'GET /admin/sources/:id': 'sheets.read',
  'PATCH /admin/sources/:id': 'sheets.manage',

  'GET /admin/students': 'students.read',
  'GET /admin/students/:id': 'students.read',
  'GET /admin/students/:id/results': 'students.read',
  'GET /admin/students/:id/deletion-check': 'students.delete',
  'DELETE /admin/students/:id': 'students.delete',
  'PATCH /admin/students/:id/name': 'students.manage',
  'POST /admin/students/:id/terms/:termId/sync-preview': 'students.sync_one',
  'POST /admin/students/:id/terms/:termId/sync': 'students.sync_one',
  'POST /admin/students/issue-credentials': 'users.credentials.issue',
  'POST /admin/students/:id/reset-password': 'users.credentials.issue',
  'PATCH /admin/students/:id/status': 'users.manage',

  'POST /admin/sync': 'sync.run',
  'GET /admin/sync': 'sync.read',
  'GET /admin/sync/targets': 'sync.read',
  'GET /admin/sync/plan': 'sync.read',
  'GET /admin/sync/:jobId': 'sync.read',
  'GET /admin/sync/:jobId/errors': 'sync.read',
  'POST /admin/sync/:jobId/retry': 'sync.run',
  'GET /admin/sources/:id/sync-history': 'sync.read',

  'GET /admin/transcript-settings': 'transcripts.read',
  'PUT /admin/transcript-settings': 'transcripts.manage',
  'GET /admin/transcript-settings/signature': 'transcripts.read',
  'PUT /admin/transcript-settings/signature': 'transcripts.manage',
  'DELETE /admin/transcript-settings/signature': 'transcripts.manage',
  'GET /admin/terms/:id/transcript-subjects': 'transcripts.read',
  'POST /admin/terms/:id/transcript-subjects/copy-previous': 'transcripts.manage',
  'PATCH /admin/offerings/:id/transcript': 'transcripts.manage',
  'PATCH /admin/students/:id/study-status': 'students.manage',
  'GET /admin/students/:id/transcript/check': 'transcripts.read',
  'POST /admin/students/:id/transcript': 'transcripts.read',
  'GET /admin/generations/:id/transcript/check': 'transcripts.read',
  'POST /admin/generations/:id/transcript-exports': 'transcripts.read',
  'GET /admin/transcript-exports/:id': 'transcripts.read',
  'GET /admin/transcript-exports/:id/download': 'transcripts.read',

  'GET /admin/audit-logs': ['audit.read', 'audit.accounts.read'],

  'GET /admin/users': 'users.manage',
  'POST /admin/users': 'users.manage',
  'PATCH /admin/users/:id': 'users.manage',
  'PATCH /admin/users/:id/status': 'users.manage',
  'POST /admin/users/:id/reset-password': 'users.manage',
  'GET /admin/student-accounts': 'users.credentials.issue',
  'GET /admin/student-accounts/groups': 'users.credentials.issue',

  'GET /admin/followup/boards': 'followup.read',
  'GET /admin/followup/boards/:generationId': 'followup.read',
  'GET /admin/followup/tutors': 'followup.tutor.assign',
  'POST /admin/followup/cards': 'followup.create',
  'GET /admin/followup/cards/:id': 'followup.read',
  'PATCH /admin/followup/cards/:id': 'followup.edit',
  'POST /admin/followup/cards/:id/move': 'followup.move',
  'PUT /admin/followup/cards/:id/tutor': 'followup.tutor.assign',
  'GET /admin/followup/cards/:id/events': 'followup.read',
  'GET /admin/followup/cards/:id/comments': 'followup.read',
  'POST /admin/followup/cards/:id/comments': 'followup.comment',
  'PATCH /admin/followup/comments/:id': 'followup.comment',
  'GET /admin/followup/comments/:id/versions': 'followup.read',
  'GET /admin/followup/cards/:id/files': 'followup.read',
  'POST /admin/followup/cards/:id/files': 'followup.files.upload',
  'GET /admin/followup/files/:id/photo': 'followup.files.download',
  'GET /admin/followup/files/:id/thumbnail': 'followup.files.download',
  'POST /admin/followup/files/:id/download': 'followup.files.download',
  'GET /admin/followup/files/:id/content': 'followup.files.download',
  'DELETE /admin/followup/files/:id': 'followup.files.delete',
  'POST /admin/followup/files/:id/restore': 'followup.files.delete',
  'GET /admin/followup/labels': 'followup.read',
  'POST /admin/followup/labels': 'followup.labels',
  'DELETE /admin/followup/labels/:id': 'followup.labels',
  'PUT /admin/followup/cards/:id/labels/:labelId': 'followup.labels',
  'DELETE /admin/followup/cards/:id/labels/:labelId': 'followup.labels',
  'GET /admin/followup/students': 'students.search',
  'GET /admin/followup/students/:id': 'students.search',
  'GET /admin/followup/students/:id/results': 'students.search',
  'GET /admin/followup/student-syncs/:jobId': 'students.sync_one',
};

const ACADEMIC = [
  'audit.read',
  'followup.comment',
  'followup.create',
  'followup.edit',
  'followup.files.delete',
  'followup.files.download',
  'followup.files.upload',
  'followup.labels',
  'followup.move',
  'followup.read',
  'followup.tutor.assign',
  'generations.delete',
  'generations.manage',
  'generations.read',
  'monitoring.read',
  'notices.manage',
  'scores.release',
  'sheets.manage',
  'sheets.read',
  'students.delete',
  'students.manage',
  'students.read',
  'students.search',
  'students.sync_one',
  'sync.read',
  'sync.run',
  'transcripts.manage',
  'transcripts.read',
] as const satisfies Permission[];

/** Role → permissions, sorted. */
const ROLES = {
  ADMIN: ['audit.accounts.read', 'users.credentials.issue', 'users.manage'],
  MANAGER: ACADEMIC,
  COORDINATOR: ACADEMIC,
  TRAINER: [
    'followup.comment',
    'followup.create',
    'followup.edit',
    'followup.files.download',
    'followup.files.upload',
    'followup.labels',
    'followup.read',
    'generations.read',
    'monitoring.read',
    'students.read',
    'students.search',
    'students.sync_one',
  ],
  STUDENT: ['results.own.read'],
} as const satisfies Record<string, readonly Permission[]>;

interface Person {
  label: string;
  seed: Omit<SeedUserOptions, 'password'>;
  role: keyof typeof ROLES | null;
}
const PEOPLE: Person[] = [
  { label: 'Admin', seed: { username: 'r-admin', staffRole: 'ADMIN' }, role: 'ADMIN' },
  { label: 'Manager', seed: { username: 'r-manager', staffRole: 'MANAGER' }, role: 'MANAGER' },
  {
    label: 'Coordinator',
    seed: { username: 'r-coordinator', role: 'STAFF', staffRole: 'COORDINATOR' },
    role: 'COORDINATOR',
  },
  {
    label: 'Trainer',
    seed: { username: 'r-trainer', role: 'STAFF', staffRole: 'TRAINER' },
    role: 'TRAINER',
  },
  { label: 'Student', seed: { username: 'GEN26-0001', role: 'STUDENT' }, role: 'STUDENT' },
  {
    label: 'ADMIN account without a role',
    seed: { username: 'r-old-admin', role: 'ADMIN', staffRole: null },
    role: null,
  },
  {
    label: 'STAFF account without a role',
    seed: { username: 'r-new-staff', role: 'STAFF', staffRole: null },
    role: null,
  },
];

const V1 = '/api/v1';
const KEY = generateApiKey();
const asList = (p: Policy): readonly string[] => (typeof p === 'string' ? [p] : p);

describe('roles and permissions', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp({
      env: {
        INTEGRATION_API_KEY_HASHES: hashApiKey(KEY),
        // On, so the file routes answer for themselves. No test here stores a file.
        FOLLOWUP_FILES_STORAGE: 'local',
        FOLLOWUP_FILES_DIR: tmpdir(),
      },
    });
  });
  afterAll(async () => ctx.close());
  beforeEach(async () => resetState(ctx));

  const seed = (s: Person['seed']) => seedUser(ctx, { ...s, password: '', passwordHash: 'unused' });

  async function send(
    route: string,
    prepare: (req: request.Test) => request.Test,
    agent?: LoggedIn,
  ) {
    const [method, path] = route.split(' ') as [string, string];
    const req = prepare(
      call(
        agent?.agent ?? request(ctx.app.getHttpServer()),
        method.toLowerCase(),
        fillPath(`${V1}${path}`),
      ).set('Origin', WEB_ORIGIN),
    );
    return method === 'GET' ? req : req.send({});
  }

  it('every live route is in the table, and every route of the table is live', () => {
    const live = liveRoutes(ctx).map((r) => `${r.method.toUpperCase()} ${r.path.slice(V1.length)}`);
    expect(live.toSorted()).toEqual(Object.keys(ROUTES).toSorted());
  });

  describe.each(PEOPLE)('$label', ({ seed: account, role }) => {
    const holds: readonly string[] = role ? ROLES[role] : [];

    it('reaches exactly the routes of the role', async () => {
      const user = await seed(account);
      const session = await insertSession(ctx, user.id);
      const wrong: string[] = [];
      for (const [route, policy] of Object.entries(ROUTES)) {
        if (policy === 'public') continue;
        await clearRateLimits(ctx);
        // The live stream would stay open: without the CSRF header its handler refuses it, which
        // still shows that the guards let the request through.
        const live = route === 'GET /auth/live';
        const res = await send(
          route,
          (r) => (live ? r : r.set('X-CSRF-Token', session.csrf)),
          session,
        );
        const code = (res.body as { error?: { code?: string } }).error?.code;
        let ok: boolean;
        if (policy === 'integration') ok = res.status === 401;
        else if (live) ok = code === 'CSRF_INVALID';
        else if (policy === 'any' || asList(policy).some((p) => holds.includes(p)))
          ok = ![401, 403, 429].includes(res.status) && res.status < 500;
        else ok = res.status === 403 && code === 'FORBIDDEN';
        if (!ok) wrong.push(`${route} -> ${res.status} ${code ?? ''}`);
      }
      expect(wrong).toEqual([]);
    });

    it('is told its role and permissions by /auth/me', async () => {
      const user = await seed(account);
      const { agent } = await insertSession(ctx, user.id);
      const me = (await agent.get(`${V1}/auth/me`).expect(200)).body;
      expect(me.permissions).toEqual(holds);
      if (role)
        expect(me.role).toEqual({ code: role, name: role[0] + role.slice(1).toLowerCase() });
      else expect(me.role).toBeNull();
    });
  });

  it('gives a Trainer only these routes outside follow-up: views, and the sync of one student', () => {
    const holds: readonly string[] = ROLES.TRAINER;
    const reached = Object.entries(ROUTES)
      .filter(([, policy]) => asList(policy).some((p) => holds.includes(p)))
      .map(([route]) => route)
      .filter((route) => !route.includes(' /admin/followup/'));
    expect(reached).toEqual([
      'GET /admin/dashboard',
      'GET /admin/generations',
      'GET /admin/generations/:id',
      'GET /admin/generations/:id/terms',
      'GET /admin/monitoring/generations',
      'GET /admin/monitoring/terms/:generationId/:termNumber/subjects',
      'GET /admin/monitoring/subjects/summary',
      'GET /admin/monitoring/subjects/students',
      'GET /admin/programs',
      'GET /admin/terms/:id/classes',
      'GET /admin/terms/:id/student-issues',
      'GET /admin/students',
      'GET /admin/students/:id',
      'GET /admin/students/:id/results',
      'POST /admin/students/:id/terms/:termId/sync-preview',
      'POST /admin/students/:id/terms/:termId/sync',
    ]);
  });

  it('refuses everything but the public routes without a session, and with the API key', async () => {
    const wrong: string[] = [];
    for (const [route, policy] of Object.entries(ROUTES)) {
      if (policy === 'public') continue;
      await clearRateLimits(ctx);
      const anonymous = await send(route, (r) => r.set('X-CSRF-Token', 'x'));
      if (anonymous.status !== 401) wrong.push(`anonymous ${route} -> ${anonymous.status}`);
      const key = await send(route, (r) =>
        r.set('X-CSRF-Token', 'x').set('Authorization', `Bearer ${KEY}`),
      );
      const refused = key.status === 401;
      if (refused === (policy === 'integration')) wrong.push(`key ${route} -> ${key.status}`);
    }
    expect(wrong).toEqual([]);
  });

  describe('where the rights come from', () => {
    const URL_MANAGER = `${V1}/admin/generations`;
    const URL_ADMIN = `${V1}/admin/users`;
    const URL_SYNC = `${V1}/admin/sync`;

    it('a role changed in the database counts from the next request of the same token', async () => {
      const user = await seed({ username: 'changing', staffRole: 'MANAGER' });
      const { agent } = await insertSession(ctx, user.id);
      const setRole = (roleCode: string) =>
        ctx.prisma.userRoleAssignment.update({ where: { userId: user.id }, data: { roleCode } });
      await agent.get(URL_MANAGER).expect(200);
      await agent.get(URL_ADMIN).expect(403);
      await setRole('ADMIN');
      await agent.get(URL_MANAGER).expect(403);
      await agent.get(URL_ADMIN).expect(200);
      await setRole('TRAINER');
      await agent.get(URL_MANAGER).expect(200);
      await agent.get(URL_SYNC).expect(403);
      await agent.get(URL_ADMIN).expect(403);
      await setRole('COORDINATOR');
      await agent.get(URL_MANAGER).expect(200);
      await agent.get(URL_SYNC).expect(200);
    });

    it('a role claim in a valid token gives nothing', async () => {
      const user = await seed({ username: 'old-token', role: 'ADMIN', staffRole: null });
      await insertSession(ctx, user.id);
      const { id: sid } = await ctx.prisma.authSession.findFirstOrThrow({
        where: { userId: user.id },
      });
      const token = await new SignJWT({
        role: 'ADMIN',
        permissions: ['users.manage', 'generations.read'],
        sid,
        mcp: false,
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(user.id)
        .setIssuer(JWT_ISSUER)
        .setAudience(JWT_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(new TextEncoder().encode(ctx.env.JWT_ACCESS_SECRET));
      const get = (url: string) =>
        request(ctx.app.getHttpServer()).get(url).set('Cookie', `ssrs_at=${token}`);
      expect((await get(`${V1}/auth/me`).expect(200)).body).toMatchObject({
        role: null,
        permissions: [],
      });
      await get(URL_MANAGER).expect(403);
      await get(URL_ADMIN).expect(403);
    });

    it('refuses the request when the role cannot be read', async () => {
      const user = await seed({ username: 'no-read', staffRole: 'MANAGER' });
      const { agent } = await insertSession(ctx, user.id);
      const service = ctx.app.get(PrismaService);
      const real = service.client;
      const broken = new Proxy(real, {
        get: (target, key) =>
          key === '$queryRaw'
            ? () => Promise.reject(new Error('role read failed'))
            : Reflect.get(target, key, target),
      });
      Object.defineProperty(service, 'client', { value: broken, configurable: true });
      try {
        await agent.get(URL_MANAGER).expect(500);
        await agent.get(`${V1}/auth/me`).expect(500);
      } finally {
        Object.defineProperty(service, 'client', { value: real, configurable: true });
      }
      await agent.get(URL_MANAGER).expect(200);
    });
  });

  describe('in the database', () => {
    it('holds exactly the roles and permissions the code knows', async () => {
      const roles = await ctx.prisma.role.findMany({
        include: { set: { include: { items: true } } },
      });
      expect(roles.map((r) => r.code).toSorted()).toEqual([...ROLE_CODES].toSorted());
      const actual = Object.fromEntries(
        roles.map((r) => [r.code, r.set.items.map((i) => i.permission).toSorted()]),
      );
      expect(actual).toEqual(ROLES);
      const items = await ctx.prisma.permissionSetItem.findMany();
      expect([...new Set(items.map((i) => i.permission))].toSorted()).toEqual(
        [...PERMISSIONS].toSorted(),
      );
    });

    it('refuses a staff role for a student, and the student role for staff', async () => {
      const student = await seed({ username: 'GEN26-0002', role: 'STUDENT' });
      const staff = await seed({ username: 'staff-one' });
      await expect(
        ctx.prisma.userRoleAssignment.create({ data: { userId: student.id, roleCode: 'ADMIN' } }),
      ).rejects.toThrow(/STAFF_ONLY/);
      await expect(
        ctx.prisma.userRoleAssignment.update({
          where: { userId: staff.id },
          data: { roleCode: 'STUDENT' },
        }),
      ).rejects.toThrow(/STAFF_ONLY/);
      await expect(
        ctx.prisma.userRoleAssignment.update({
          where: { userId: staff.id },
          data: { userId: student.id },
        }),
      ).rejects.toThrow(/STAFF_ONLY/);
    });

    it('lets the application read the roles but not change what they may do', async () => {
      const rows = await ctx.prisma.$queryRaw<{ t: string; p: string }[]>`
        SELECT t, p FROM unnest(ARRAY['permission_sets', 'permission_set_items', 'roles', 'user_roles']) t,
                         unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
         WHERE has_table_privilege(current_user, t, p)`;
      expect(rows.map((r) => `${r.t} ${r.p}`).toSorted()).toEqual([
        'permission_set_items SELECT',
        'permission_sets SELECT',
        'roles SELECT',
        'user_roles INSERT',
        'user_roles SELECT',
        'user_roles UPDATE',
      ]);
      await expect(
        ctx.prisma.permissionSetItem.create({
          data: { setCode: 'TRAINER', permission: 'users.manage' },
        }),
      ).rejects.toThrow();
    });

    it('never deletes a staff account that has a role, nor the assignment', async () => {
      const staff = await seed({ username: 'staff-two', staffRole: 'TRAINER' });
      await expect(ctx.prisma.user.delete({ where: { id: staff.id } })).rejects.toThrow();
      await expect(
        ctx.prisma.userRoleAssignment.delete({ where: { userId: staff.id } }),
      ).rejects.toThrow();
      expect(await ctx.prisma.user.count({ where: { id: staff.id } })).toBe(1);
    });
  });
});
