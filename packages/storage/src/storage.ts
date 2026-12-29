import type { Readable } from 'node:stream';

/** PENDING: not scanned yet. FAILED: the scanner could not check the file. */
export type ScanResult = 'PENDING' | 'CLEAN' | 'THREAT' | 'FAILED';

export type StorageConfig =
  { driver: 'local'; dir: string } | { driver: 's3'; bucket: string; region: string };

export interface SignedUrlOptions {
  /** The exact headers of the answer. */
  contentDisposition: string;
  contentType: string;
  expiresSeconds: number;
}

/** Private files, each under the id of its database row. */
export interface FileStorage {
  /** Never overwrites: a second put of the same id fails. */
  put(id: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** Fails before it returns a stream when the file is missing. */
  read(id: string): Promise<Readable>;
  /** Deleting a missing file is not an error. */
  delete(id: string): Promise<void>;
  scanResult(id: string): Promise<ScanResult>;
  /** Only where the storage can answer a browser itself (S3). */
  signedUrl?(id: string, options: SignedUrlOptions): Promise<string>;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Nothing personal in the key, and nothing but a UUID can become part of a path. */
export function storageKey(id: string): string {
  if (!UUID.test(id)) throw new Error('not a file id');
  return `followup/${id}`;
}
