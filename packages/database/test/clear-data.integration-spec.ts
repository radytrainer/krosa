import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { applyGradeDefaults, applyTermDefaults, type PrismaClient } from '../src/index.js';
import {
  assertTestDatabaseUrl,
  closeOwnerTestClient,
  createOwnerTestClient,
  truncateAllTables,
} from '../src/testing.js';

/** Runs the real scripts/clear-data-keep-staff.sql, without its psql meta-commands. */
const SCRIPT = readFileSync(
  new URL('../../../scripts/clear-data-keep-staff.sql', import.meta.url),
  'utf8',
)
  .split(/\r?\n/)
  .filter((line) => !line.startsWith('\\'))
  .join('\n');

const KEPT = ['users', 'user_roles', 'roles', 'permission_sets', 'permission_set_items'];

/** Waits for its removal since an earlier generation deletion. */
const QUEUED_FILE = '00000000-0000-4000-8000-00000000000f';

async function run(sql = SCRIPT): Promise<void> {
  const client = new Client({
    connectionString: assertTestDatabaseUrl(process.env['TEST_DATABASE_URL']),
  });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

describe('scripts/clear-data-keep-staff.sql', () => {
  let owner: PrismaClient;

  beforeAll(() => {
    owner = createOwnerTestClient();
  });
  afterAll(async () => {
    await owner.$disconnect();
    await closeOwnerTestClient();
  });
  beforeEach(async () => truncateAllTables());

  const staff = (
    username: string,
    roleCode: string | null,
    data: { role?: 'ADMIN' | 'STAFF'; status?: 'ACTIVE' | 'DISABLED' } = {},
  ) =>
    owner.user.create({
      data: {
        username,
        role: data.role ?? 'STAFF',
        status: data.status ?? 'ACTIVE',
        passwordHash: `hash-of-${username}`,
        displayName: `Name ${username}`,
        ...(roleCode ? { staffRole: { create: { roleCode } } } : {}),
      },
    });

  /** Returns the id of the follow-up file that is in storage. */
  async function seedAcademicData(): Promise<string> {
    const generation = await owner.generation.create({
      data: {
        code: 'GEN2099',
        name: 'Generation 2099',
        startDate: new Date('2099-01-05'),
        terms: {
          create: {
            number: 1,
            name: 'Term 1',
            startDate: new Date('2099-01-05'),
            endDate: new Date('2099-03-05'),
          },
        },
      },
    });
    await applyTermDefaults(owner, generation.id);
    await applyGradeDefaults(owner, generation.id);
    const user = await owner.user.create({
      data: { username: 'TEST2099-001', role: 'STUDENT', passwordHash: 'x' },
    });
    const student = await owner.student.create({
      data: {
        studentCode: 'TEST2099-001',
        userId: user.id,
        generationId: generation.id,
        fullName: 'TEST STUDENT ONE',
      },
    });
    // Follow-up: rows that point at a staff account, which stays.
    const { id: staffId } = await owner.user.findFirstOrThrow({
      where: { role: { not: 'STUDENT' } },
    });
    const card = await owner.followupCard.create({
      data: {
        studentId: student.id,
        reason: 'Invented reason',
        richReason: { type: 'doc', content: [] },
        createdBy: staffId,
        tutorId: staffId,
        events: { create: { type: 'ADDED', actorId: staffId } },
        comments: {
          create: { authorId: staffId, body: 'new', versions: { create: { body: 'old' } } },
        },
      },
    });
    // By System, after a release.
    const term = await owner.term.findFirstOrThrow({ where: { generationId: generation.id } });
    const release = await owner.followupReleaseRun.create({ data: { termId: term.id } });
    await owner.followupComment.create({
      data: { cardId: card.id, releaseRunId: release.id, body: '- Invented: 1.00' },
    });
    const file = {
      cardId: card.id,
      kind: 'FILE' as const,
      fileName: 'invented.pdf',
      contentType: 'application/pdf',
      sizeBytes: 1,
      uploadedBy: staffId,
    };
    // Its bytes are gone already.
    await owner.followupAttachment.create({
      data: { ...file, status: 'FAILED', purgedAt: new Date() },
    });
    await owner.followupFileDeletion.create({ data: { attachmentId: QUEUED_FILE } });
    const { id } = await owner.followupAttachment.create({
      data: {
        ...file,
        events: { create: { type: 'FILE_ADDED', actorId: staffId, cardId: card.id } },
      },
    });
    const label = await owner.followupLabel.create({
      data: { name: 'Invented label', color: 'red', createdBy: staffId },
    });
    await owner.followupCardLabel.create({
      data: { cardId: card.id, labelId: label.id, addedBy: staffId },
    });
    await owner.auditLog.create({ data: { action: 'test.seeded', actorType: 'SYSTEM' } });
    return id;
  }

  async function rowsOf(table: string): Promise<string[]> {
    const rows = await owner.$queryRawUnsafe<{ t: string }[]>(
      `SELECT t::text AS t FROM "${table}" t ${table === 'users' ? `WHERE role <> 'STUDENT'` : ''}
        ORDER BY t::text`,
    );
    return rows.map((r) => r.t);
  }
  const snapshot = async () =>
    Object.fromEntries(await Promise.all(KEPT.map(async (t) => [t, await rowsOf(t)] as const)));

  async function filledTables(): Promise<string[]> {
    const tables = await owner.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
    const filled: string[] = [];
    for (const { tablename } of tables) {
      const [row] = await owner.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*) AS n FROM "${tablename}"`,
      );
      if (Number(row?.n) > 0) filled.push(tablename);
    }
    return filled.toSorted();
  }

  it('keeps every staff account, role and permission as it was, and clears the rest', async () => {
    await staff('admin-new', 'ADMIN');
    await staff('manager-old', 'MANAGER', { role: 'ADMIN' });
    await staff('coordinator', 'COORDINATOR');
    await staff('trainer-off', 'TRAINER', { status: 'DISABLED' });
    await staff('admin-off', 'ADMIN', { status: 'DISABLED' });
    await staff('no-role', null, { role: 'ADMIN' });
    const fileId = await seedAcademicData();
    const before = await snapshot();
    expect(before['users']).toHaveLength(6);
    expect(before['user_roles']).toHaveLength(5);

    await run();

    expect(await snapshot()).toEqual(before);
    expect(await owner.user.count({ where: { role: 'STUDENT' } })).toBe(0);
    expect(await filledTables()).toEqual(
      [...KEPT, '_prisma_migrations', 'followup_file_deletions'].toSorted(),
    );
    // The worker removes the stored files later.
    const queued = await owner.followupFileDeletion.findMany();
    expect(queued.map((q) => q.attachmentId).toSorted()).toEqual([fileId, QUEUED_FILE].toSorted());
  });

  it.each(['krosa_beta', 'postgres', 'ssrsx'])(
    'refuses, and clears nothing, on a database named %s',
    async (name) => {
      await staff('admin-new', 'ADMIN');
      await seedAcademicData();
      const before = { kept: await snapshot(), filled: await filledTables() };
      expect(SCRIPT).toContain('current_database()');

      await expect(run(SCRIPT.replaceAll('current_database()', `'${name}'`))).rejects.toThrow(
        /is not a local ssrs database/,
      );

      expect({ kept: await snapshot(), filled: await filledTables() }).toEqual(before);
    },
  );

  it('refuses, and clears nothing, without an active account that holds the role Admin', async () => {
    await staff('admin-off', 'ADMIN', { status: 'DISABLED' });
    // An ADMIN account by users.role alone manages nothing.
    await staff('no-role', null, { role: 'ADMIN' });
    await staff('manager-old', 'MANAGER', { role: 'ADMIN' });
    await seedAcademicData();
    const before = { kept: await snapshot(), filled: await filledTables() };

    await expect(run()).rejects.toThrow(/No active account with the role Admin/);

    expect({ kept: await snapshot(), filled: await filledTables() }).toEqual(before);
    expect(await owner.student.count()).toBe(1);
  });
});
