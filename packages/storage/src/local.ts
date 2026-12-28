import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { storageKey, type FileStorage, type ScanResult } from './storage.js';

/** How long the simulated scan takes. */
const SCAN_MS = 3_000;

/** The harmless antivirus test text, in two parts so that no scanner reports this source file. */
export const EICAR = [
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$',
  'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
].join('');

/** A folder, with a simulated virus scan. Development and tests only. */
export class LocalStorage implements FileStorage {
  constructor(
    private readonly dir: string,
    private readonly scanMs = SCAN_MS,
  ) {}

  private path(id: string): string {
    return join(this.dir, storageKey(id));
  }

  async put(id: string, bytes: Uint8Array): Promise<void> {
    const path = this.path(id);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: 'wx' });
  }

  async read(id: string): Promise<Readable> {
    return (await open(this.path(id))).createReadStream();
  }

  async delete(id: string): Promise<void> {
    await rm(this.path(id), { force: true });
  }

  async scanResult(id: string): Promise<ScanResult> {
    const path = this.path(id);
    if (Date.now() - (await stat(path)).mtimeMs < this.scanMs) return 'PENDING';
    return (await readFile(path)).includes(EICAR) ? 'THREAT' : 'CLEAN';
  }
}
