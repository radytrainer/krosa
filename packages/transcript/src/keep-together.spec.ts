import { OFFICIAL_GRADE_BANDS, buildTranscript, type TranscriptCourseInput } from '@ssrs/shared';
import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';
import {
  PdfBusyError,
  PdfUnavailableError,
  SHORT_TERM_TOTAL_HEIGHT,
  SofficeConverter,
  childBlocks,
  killTree,
  renderTranscriptDocx,
} from './index.js';

const bands = OFFICIAL_GRADE_BANDS.map((b) => ({ letter: b.letter, minTotal: b.minTotal }));

function course(id: string, termNumber: number): TranscriptCourseInput {
  return {
    offeringId: id,
    termNumber,
    sheetTitle: `Course ${id}`,
    transcriptTitle: `Course ${id}`,
    credits: '2',
    creditsConfirmed: true,
    category: 'IT_TRAINING',
    visible: true,
    status: 'COMPLETE',
    finalScoreExact: '70',
  };
}

interface RowShape {
  kind: 'header' | 'course' | 'total';
  keepNext: boolean;
  cantSplit: boolean;
  height: number | null;
}

/** Each row of the first terms table: what it is and its keep-together marks. */
async function tableARows(courses: TranscriptCourseInput[]): Promise<RowShape[]> {
  const model = buildTranscript({
    student: { studentCode: 'K-1', firstName: 'Test', lastName: 'Person', studyStatus: 'ACTIVE' },
    generation: { code: 'GEN2099', startDate: '2097-01-01', endDate: '2099-07-01', batchNumber: 1 },
    bands,
    courses,
    settings: { signerName: 'S', signerTitle: 'T', place: 'Phnom Penh', hasSignature: false },
    issueDate: '2099-08-01',
  });
  const docx = await renderTranscriptDocx(model, { signature: null });
  const xml = await (await JSZip.loadAsync(docx)).file('word/document.xml')?.async('string');
  const body = (xml ?? '').slice((xml ?? '').indexOf('<w:body>'));
  const table = childBlocks(body, 'w:tbl').find((t) => t.xml.includes('>TERM 1<'));
  return childBlocks(table?.xml ?? '', 'w:tr').map((r) => ({
    kind: r.xml.includes('>TOTAL<') ? 'total' : r.xml.includes('>Credits<') ? 'header' : 'course',
    keepNext: r.xml.includes('<w:keepNext/>'),
    cantSplit: r.xml.includes('<w:cantSplit/>'),
    height: Number(/<w:trHeight w:val="(\d+)"/.exec(r.xml)?.[1] ?? Number.NaN) || null,
  }));
}

describe('keep-together marks', () => {
  it('every row can’t split; TOTAL never keeps with the next term', async () => {
    const rows = await tableARows([course('a', 1), course('b', 2)]);
    expect(rows.every((r) => r.cantSplit)).toBe(true);
    expect(rows.filter((r) => r.kind === 'total').every((r) => !r.keepNext)).toBe(true);
  });

  it('a later term keeps all its course rows with TOTAL, so it moves whole', async () => {
    const rows = await tableARows([course('a', 1), course('b', 2), course('c', 2), course('d', 2)]);
    // Term 1: header, 1 course, TOTAL; Term 2: 3 courses, TOTAL; Term 3: blank row, TOTAL.
    const term2 = rows.slice(3, 7);
    expect(term2.map((r) => [r.kind, r.keepNext])).toEqual([
      ['course', true],
      ['course', true],
      ['course', true],
      ['total', false],
    ]);
  });

  it('the first term of a table may split: only its last course row keeps with TOTAL', async () => {
    const rows = await tableARows([course('a', 1), course('b', 1), course('c', 1), course('d', 2)]);
    expect(rows.slice(0, 5).map((r) => [r.kind, r.keepNext])).toEqual([
      ['header', true],
      ['course', false],
      ['course', false],
      ['course', true],
      ['total', false],
    ]);
  });

  it('a term of 0 or 1 rows gets a TOTAL tall enough for the vertical label', async () => {
    const rows = await tableARows([course('a', 1), course('b', 1), course('c', 2)]);
    const totals = rows.filter((r) => r.kind === 'total');
    // Term 1 has a header (3 rows already); Terms 2 (1 row) and 3 (empty) get the taller TOTAL.
    expect(totals.map((r) => (r.height ?? 0) >= SHORT_TERM_TOTAL_HEIGHT)).toEqual([
      false,
      true,
      true,
    ]);
  });
});

describe('SofficeConverter', () => {
  it('refuses a fourth waiting conversion with PDF_BUSY', async () => {
    const converter = new SofficeConverter({ bin: 'krosa-no-such-soffice-binary' });
    const running = [1, 2, 3].map(() => converter.convert(new Uint8Array([1])));
    await expect(converter.convert(new Uint8Array([1]))).rejects.toBeInstanceOf(PdfBusyError);
    for (const p of running) await expect(p).rejects.toBeInstanceOf(PdfUnavailableError);
    // The queue drains: a new conversion is accepted again.
    await expect(converter.convert(new Uint8Array([1]))).rejects.toBeInstanceOf(
      PdfUnavailableError,
    );
  });

  it('kills the process group on POSIX and falls back to the child', () => {
    const kill = vi.fn<(signal?: NodeJS.Signals | number) => boolean>(() => true);
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    killTree({ pid: 4242, kill }, 'linux');
    expect(spy).toHaveBeenCalledWith(-4242, 'SIGKILL');
    expect(kill).not.toHaveBeenCalled();
    spy.mockImplementation(() => {
      throw new Error('ESRCH');
    });
    killTree({ pid: 4242, kill }, 'linux');
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    spy.mockRestore();
  });
});
