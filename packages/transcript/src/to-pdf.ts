import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** LibreOffice could not start (HTTP 503 / job failure code `PDF_UNAVAILABLE`). */
export class PdfUnavailableError extends Error {
  readonly code = 'PDF_UNAVAILABLE';
  constructor(message = 'PDF conversion is not available') {
    super(message);
  }
}

/** Too many conversions waiting in this process (HTTP 503 `PDF_BUSY`). */
export class PdfBusyError extends Error {
  readonly code = 'PDF_BUSY';
  constructor() {
    super('PDF conversion is busy');
  }
}

/** A conversion that started but failed or timed out (HTTP 502 `PDF_CONVERSION_FAILED`). */
export class PdfConversionError extends Error {
  readonly code = 'PDF_CONVERSION_FAILED';
}

/** Injectable, so tests use a fake (LibreOffice is not installed everywhere). */
export interface PdfConverter {
  available(): Promise<boolean>;
  convert(docx: Uint8Array): Promise<Buffer>;
}

export interface SofficeOptions {
  /** `SOFFICE_BIN` (default `soffice`). */
  bin?: string;
  timeoutMs?: number;
  /** Conversions running or waiting at most; more are refused with PdfBusyError. */
  maxQueue?: number;
}

/** Running plus waiting conversions allowed per process. */
export const PDF_QUEUE_LIMIT = 3;

/**
 * LibreOffice headless. One conversion at a time per process (a promise queue of at most
 * PDF_QUEUE_LIMIT); each run has its own profile directory in the OS temp dir (deleted after) and
 * its whole process tree is killed on timeout.
 */
export class SofficeConverter implements PdfConverter {
  private readonly bin: string;
  private readonly timeoutMs: number;
  private readonly maxQueue: number;
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private availability: { value: boolean; at: number } | null = null;

  constructor(options: SofficeOptions = {}) {
    this.bin = options.bin?.trim() || 'soffice';
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxQueue = options.maxQueue ?? PDF_QUEUE_LIMIT;
  }

  async available(): Promise<boolean> {
    const now = Date.now();
    if (this.availability && now - this.availability.at < 5 * 60_000) {
      return this.availability.value;
    }
    const value = await run(this.bin, ['--version'], 15_000).then(
      (r) => r.code === 0,
      () => false,
    );
    this.availability = { value, at: now };
    return value;
  }

  convert(docx: Uint8Array): Promise<Buffer> {
    if (this.pending >= this.maxQueue) return Promise.reject(new PdfBusyError());
    this.pending++;
    const next = this.queue
      .then(() => this.convertNow(docx))
      .finally(() => {
        this.pending--;
      });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async convertNow(docx: Uint8Array): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'krosa-pdf-'));
    try {
      const input = join(dir, 'transcript.docx');
      await writeFile(input, docx);
      const profile = pathToFileURL(join(dir, 'profile')).href;
      const result = await run(
        this.bin,
        [
          `-env:UserInstallation=${profile}`,
          '--headless',
          '--norestore',
          '--nolockcheck',
          '--convert-to',
          'pdf',
          '--outdir',
          dir,
          input,
        ],
        this.timeoutMs,
      ).catch((error: unknown) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'EACCES') throw new PdfUnavailableError();
        throw new PdfConversionError('soffice could not run');
      });
      if (result.timedOut) throw new PdfConversionError('PDF conversion timed out');
      if (result.code !== 0) throw new PdfConversionError(`soffice exited with ${result.code}`);
      return await readFile(join(dir, 'transcript.pdf')).catch(() => {
        throw new PdfConversionError('soffice wrote no PDF');
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Kills the child and everything it started: soffice forks `soffice.bin`, so killing the parent
 * alone could leave the converter running. POSIX: the child leads its own process group
 * (`detached`), killed with a negative pid. Windows: `taskkill /T /F`. Falls back to the child.
 */
export function killTree(child: Pick<ChildProcess, 'pid' | 'kill'>, platform = process.platform) {
  const pid = child.pid;
  try {
    if (pid === undefined) throw new Error('no pid');
    if (platform === 'win32') {
      // If taskkill itself cannot start, fall back to the child instead of an unhandled 'error'.
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      }).on('error', () => child.kill('SIGKILL'));
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    child.kill('SIGKILL');
  }
}

function run(
  bin: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number | null; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: 'ignore',
      windowsHide: true,
      // Its own process group on POSIX, so a timeout kills the whole tree.
      detached: process.platform !== 'win32',
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut });
    });
  });
}
