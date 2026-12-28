import type { FileStorage, StorageConfig } from './storage.js';

export type { FileStorage, ScanResult, SignedUrlOptions, StorageConfig } from './storage.js';

/** Null config: file storage is off. The AWS SDK is loaded only when S3 is used. */
export async function createStorage(config: StorageConfig | null): Promise<FileStorage | null> {
  if (!config) return null;
  if (config.driver === 'local') {
    const { LocalStorage } = await import('./local.js');
    return new LocalStorage(config.dir);
  }
  const { S3Storage } = await import('./s3.js');
  return new S3Storage(config);
}
