import type { TranscriptSkipReason } from '@ssrs/shared';
import JSZip from 'jszip';

export interface SkippedStudent {
  studentCode: string;
  reason: TranscriptSkipReason;
}

/**
 * The generation export ZIP: one file per student plus README.txt (skipped students by ID and
 * reason, and counts; never names).
 */
export class TranscriptZip {
  private readonly zip = new JSZip();
  private readonly names = new Set<string>();
  private readonly skippedList: SkippedStudent[] = [];
  private exportedCount = 0;

  add(fileName: string, bytes: Uint8Array): string {
    let name = fileName;
    const dot = fileName.lastIndexOf('.');
    for (let n = 2; this.names.has(name.toLowerCase()) || name === 'README.txt'; n++) {
      name = `${fileName.slice(0, dot)}-${n}${fileName.slice(dot)}`;
    }
    this.names.add(name.toLowerCase());
    this.zip.file(name, bytes, { binary: true });
    this.exportedCount++;
    return name;
  }

  skip(student: SkippedStudent): void {
    this.skippedList.push(student);
  }

  get exported(): number {
    return this.exportedCount;
  }

  get skipped(): readonly SkippedStudent[] {
    return this.skippedList;
  }

  readme(): string {
    const lines = [
      `Transcripts exported: ${this.exportedCount}`,
      `Students skipped: ${this.skippedList.length}`,
    ];
    if (this.skippedList.length) {
      lines.push('', 'Skipped (student ID, reason):');
      for (const s of this.skippedList) lines.push(`${s.studentCode}\t${s.reason}`);
    }
    return `${lines.join('\r\n')}\r\n`;
  }

  async finish(): Promise<Buffer> {
    this.zip.file('README.txt', this.readme());
    return this.zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });
  }
}
