import type { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { storageKey, type FileStorage, type ScanResult, type SignedUrlOptions } from './storage.js';

/** Set on the object by GuardDuty Malware Protection for S3 when its scan ends. */
const SCAN_TAG = 'GuardDutyMalwareScanStatus';

/**
 * A private S3 bucket. The credentials come from the SDK's default chain (the server's instance role).
 */
export class S3Storage implements FileStorage {
  private readonly client: S3Client;

  constructor(
    private readonly config: { bucket: string; region: string },
    client?: S3Client,
  ) {
    this.client =
      client ??
      new S3Client({
        region: config.region,
        requestHandler: {
          connectionTimeout: 5_000,
          requestTimeout: 30_000,
          throwOnRequestTimeout: true,
        },
      });
  }

  private at(id: string) {
    return { Bucket: this.config.bucket, Key: storageKey(id) };
  }

  async put(id: string, bytes: Uint8Array, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        ...this.at(id),
        Body: bytes,
        ContentLength: bytes.byteLength,
        ContentType: contentType,
        IfNoneMatch: '*',
      }),
    );
  }

  async read(id: string): Promise<Readable> {
    const { Body } = await this.client.send(new GetObjectCommand(this.at(id)));
    if (!Body) throw new Error('the storage answered without a file');
    return Body as Readable;
  }

  /** S3 answers the same whether or not the object exists. */
  async delete(id: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand(this.at(id)));
  }

  async scanResult(id: string): Promise<ScanResult> {
    const { TagSet } = await this.client.send(new GetObjectTaggingCommand(this.at(id)));
    const value = TagSet?.find((t) => t.Key === SCAN_TAG)?.Value;
    if (value === undefined) return 'PENDING';
    if (value === 'NO_THREATS_FOUND') return 'CLEAN';
    return value === 'THREATS_FOUND' ? 'THREAT' : 'FAILED';
  }

  signedUrl(id: string, options: SignedUrlOptions): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        ...this.at(id),
        ResponseContentDisposition: options.contentDisposition,
        ResponseContentType: options.contentType,
        ResponseCacheControl: 'no-store',
      }),
      { expiresIn: options.expiresSeconds },
    );
  }
}
