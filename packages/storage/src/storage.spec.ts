import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { S3Client } from '@aws-sdk/client-s3';
import { createStorage } from './index.js';
import { EICAR, LocalStorage } from './local.js';
import { S3Storage } from './s3.js';

const BYTES = Buffer.from('invented content');
const BAD_IDS = [
  '',
  '..',
  '../../etc/passwd',
  `${randomUUID()}/..`,
  'C:\\x',
  randomUUID().slice(1),
];

describe('createStorage', () => {
  it('is null when the feature is off', async () => {
    expect(await createStorage(null)).toBeNull();
    expect(await createStorage({ driver: 'local', dir: tmpdir() })).toBeInstanceOf(LocalStorage);
    expect(await createStorage({ driver: 's3', bucket: 'b', region: 'r' })).toBeInstanceOf(
      S3Storage,
    );
  });
});

describe('LocalStorage', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ssrs-storage-'));
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  it('stores, reads and deletes, and never overwrites', async () => {
    const storage = new LocalStorage(dir);
    const id = randomUUID();
    await storage.put(id, BYTES);
    expect(await buffer(await storage.read(id))).toEqual(BYTES);
    await expect(storage.put(id, Buffer.from('other'))).rejects.toThrow('EEXIST');
    expect(await buffer(await storage.read(id))).toEqual(BYTES);
    await storage.delete(id);
    await storage.delete(id);
    await expect(storage.read(id)).rejects.toThrow('ENOENT');
  });

  it('simulates the scan', async () => {
    const [clean, threat] = [randomUUID(), randomUUID()];
    const slow = new LocalStorage(dir);
    await slow.put(clean, BYTES);
    await slow.put(threat, Buffer.from(`%PDF-1.4\n${EICAR}\n`));
    expect(await slow.scanResult(clean)).toBe('PENDING');
    const done = new LocalStorage(dir, -1_000);
    expect(await done.scanResult(clean)).toBe('CLEAN');
    expect(await done.scanResult(threat)).toBe('THREAT');
  });

  it.each(BAD_IDS)('refuses the id %j', async (id) => {
    const storage = new LocalStorage(dir);
    await expect(storage.put(id, BYTES)).rejects.toThrow('not a file id');
    await expect(storage.read(id)).rejects.toThrow('not a file id');
    await expect(storage.delete(id)).rejects.toThrow('not a file id');
    expect(await readdir(dir)).toEqual([]);
  });
});

const tags = (value?: string) =>
  `<Tagging><TagSet><Tag><Key>other</Key><Value>x</Value></Tag>${
    value === undefined
      ? ''
      : `<Tag><Key>GuardDutyMalwareScanStatus</Key><Value>${value}</Value></Tag>`
  }</TagSet></Tagging>`;

describe('S3Storage', () => {
  interface Sent {
    method: string;
    path: string;
    query: Record<string, unknown>;
    headers: Record<string, string>;
  }
  const id = randomUUID();
  let sent: Sent[];

  /** The real client with its network layer replaced: nothing leaves the process. */
  const storage = (status = 200, body = '') => {
    sent = [];
    const client = new S3Client({
      region: 'ap-southeast-1',
      credentials: { accessKeyId: 'TESTKEY', secretAccessKey: 'not-a-secret' },
      maxAttempts: 1,
      requestHandler: {
        handle: (request: Sent) => {
          sent.push(request);
          return Promise.resolve({
            response: { statusCode: status, headers: {}, body: Readable.from([Buffer.from(body)]) },
          });
        },
      } as never,
    });
    return new S3Storage({ bucket: 'test-bucket', region: 'ap-southeast-1' }, client);
  };
  it('puts under the id only, and only when nothing is there', async () => {
    await storage().put(id, BYTES, 'application/pdf');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: 'PUT', path: `/followup/${id}` });
    expect(sent[0]!.headers).toMatchObject({
      'if-none-match': '*',
      'content-type': 'application/pdf',
      'content-length': String(BYTES.length),
    });
    const taken = storage(412, '<Error><Code>PreconditionFailed</Code></Error>');
    await expect(taken.put(id, BYTES, 'application/pdf')).rejects.toMatchObject({
      name: 'PreconditionFailed',
    });
  });

  it('reads and deletes', async () => {
    expect(await buffer(await storage(200, 'abc').read(id))).toEqual(Buffer.from('abc'));
    await storage(204).delete(id);
    expect(sent[0]).toMatchObject({ method: 'DELETE', path: `/followup/${id}` });
    await expect(
      storage(404, '<Error><Code>NoSuchKey</Code></Error>').read(id),
    ).rejects.toMatchObject({ name: 'NoSuchKey' });
  });

  it.each([
    [undefined, 'PENDING'],
    ['NO_THREATS_FOUND', 'CLEAN'],
    ['THREATS_FOUND', 'THREAT'],
    ['UNSUPPORTED', 'FAILED'],
    ['ACCESS_DENIED', 'FAILED'],
    ['FAILED', 'FAILED'],
    ['SOMETHING_NEW', 'FAILED'],
  ])('reads the scan tag %s as %s', async (tag, result) => {
    expect(await storage(200, tags(tag)).scanResult(id)).toBe(result);
    expect(sent[0]!.query).toHaveProperty('tagging');
  });

  it('signs a short download link without a request', async () => {
    const s = storage();
    const url = new URL(
      await s.signedUrl(id, {
        contentDisposition: `attachment; filename="a.pdf"`,
        contentType: 'application/pdf',
        expiresSeconds: 60,
      }),
    );
    expect(sent).toHaveLength(0);
    expect(url.pathname).toBe(`/followup/${id}`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      'X-Amz-Expires': '60',
      'response-content-disposition': `attachment; filename="a.pdf"`,
      'response-content-type': 'application/pdf',
    });
  });

  it.each(BAD_IDS)('refuses the id %j', async (bad) => {
    const s = storage();
    await expect(s.put(bad, BYTES, 'application/pdf')).rejects.toThrow('not a file id');
    await expect(s.delete(bad)).rejects.toThrow('not a file id');
    expect(sent).toHaveLength(0);
  });
});
