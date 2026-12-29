import { Readable } from 'node:stream';
import { assertTestAppDatabaseUrl } from '@ssrs/database/testing';
import { vi } from 'vitest';
import {
  createTestApp,
  login,
  resetState,
  seedUser,
  type TestContext,
} from './support/test-app.js';
import { commonPassword, testPassword } from './support/credentials.js';

/** Runs src/cli/create-admin.ts itself, in this process, with the password on stdin. */
async function createAdmin(args: string[], password: string): Promise<string> {
  const saved = {
    argv: process.argv,
    url: process.env['DATABASE_URL'],
    stdin: Object.getOwnPropertyDescriptor(process, 'stdin')!,
  };
  let output = '';
  const write = (chunk: unknown) => {
    output += String(chunk);
    return true;
  };
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation(write),
    vi.spyOn(process.stderr, 'write').mockImplementation(write),
    // The first exit stops the command (it throws); main() then reports that error the same way.
    vi
      .spyOn(process, 'exit')
      .mockImplementationOnce(() => {
        throw new Error('exit');
      })
      .mockImplementation((() => undefined) as never),
  ];
  process.argv = ['node', 'create-admin', ...args];
  process.env['DATABASE_URL'] = assertTestAppDatabaseUrl();
  Object.defineProperty(process, 'stdin', {
    value: Readable.from([`${password}\n`]),
    configurable: true,
  });
  try {
    vi.resetModules();
    await import('../src/cli/create-admin.js');
    await vi.waitFor(() => expect(output).toMatch(/^Created .*\n|Error: exit\n/m), 20_000);
    return output;
  } finally {
    for (const spy of spies) spy.mockRestore();
    process.argv = saved.argv;
    process.env['DATABASE_URL'] = saved.url;
    Object.defineProperty(process, 'stdin', saved.stdin);
  }
}

describe('admin:create', () => {
  let ctx: TestContext;
  const password = testPassword('cli-admin');

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => ctx.close());
  beforeEach(async () => resetState(ctx));

  it.each([
    [[], 'ADMIN', 'Admin', '/api/v1/admin/users'],
    [['--role', 'manager'], 'MANAGER', 'Manager', '/api/v1/admin/generations'],
    [['--role', 'coordinator'], 'COORDINATOR', 'Coordinator', '/api/v1/admin/generations'],
  ])(
    'with %j creates a STAFF account that signs in with its role',
    async (args, code, name, url) => {
      const output = await createAdmin(['--username', 'cli.user', ...args], password);
      expect(output).toContain(`Created ${code} account "cli.user"`);
      expect(output).not.toContain(password);
      const user = await ctx.prisma.user.findUniqueOrThrow({
        where: { username: 'cli.user' },
        include: { staffRole: true },
      });
      expect(user).toMatchObject({ role: 'STAFF', status: 'ACTIVE', mustChangePassword: false });
      expect(user.staffRole).toMatchObject({ roleCode: code, assignedBy: null });
      const session = await login(ctx, 'cli.user', password);
      expect(session.body.user.role).toEqual({ code, name });
      await session.agent.get(url).expect(200);
      const entry = await ctx.prisma.auditLog.findFirstOrThrow({
        where: { action: 'admin.created' },
      });
      expect(entry).toMatchObject({ actorType: 'SYSTEM', entityId: user.id });
      expect(entry.metadata).toEqual({ username: 'cli.user', role: code, via: 'cli' });
    },
  );

  it('creates nothing for an unknown role, a bad or taken name, or a weak password', async () => {
    await seedUser(ctx, {
      username: 'GEN26-0001',
      password: '',
      passwordHash: 'x',
      role: 'STUDENT',
    });
    const name = ['--username', 'cli.user'];
    expect(await createAdmin([...name, '--role', 'student'], password)).toMatch(/--role must be/);
    expect(await createAdmin([...name, '--role', 'owner'], password)).toMatch(/--role must be/);
    expect(await createAdmin([], password)).toMatch(/--username is required/);
    expect(await createAdmin(name, commonPassword())).toMatch(/too common/);
    expect(await createAdmin(['--username', 'gen26-0001'], password)).toMatch(/already exists/);
    expect(await createAdmin(['--username', 'gen26.0001'], password)).toMatch(
      /looks like a student/,
    );
    expect(await ctx.prisma.user.count()).toBe(1);
  });
});
