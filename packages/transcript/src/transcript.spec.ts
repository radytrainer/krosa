import { readFile } from 'node:fs/promises';
import { OFFICIAL_GRADE_BANDS, buildTranscript, type TranscriptCourseInput } from '@ssrs/shared';
import jpeg from 'jpeg-js';
import JSZip from 'jszip';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import {
  childBlocks,
  escapeXml,
  fillPlaceholders,
  fitSignature,
  normalizeSignature,
  readImageHeader,
  renderTranscriptDocx,
  SignatureInvalidError,
  SIGNATURE_BOX,
  TEMPLATE_URL,
  TranscriptZip,
} from './index.js';

const bands = OFFICIAL_GRADE_BANDS.map((b) => ({ letter: b.letter, minTotal: b.minTotal }));

function course(
  id: string,
  termNumber: number,
  over: Partial<TranscriptCourseInput> = {},
): TranscriptCourseInput {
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
    finalScoreExact: '84.5',
    ...over,
  };
}

function model(courses: TranscriptCourseInput[], names = { first: 'Dara', last: 'Example' }) {
  return buildTranscript({
    student: {
      studentCode: 'T-001',
      firstName: names.first,
      lastName: names.last,
      studyStatus: 'ACTIVE',
    },
    generation: {
      code: 'GEN2027',
      startDate: '2025-01-06',
      endDate: '2027-07-31',
      batchNumber: 20,
    },
    bands,
    courses,
    settings: {
      signerName: 'Test Signer',
      signerTitle: 'Manager',
      place: 'Phnom Penh',
      hasSignature: true,
    },
    issueDate: '2026-12-01',
  });
}

async function documentXml(docx: Buffer): Promise<string> {
  return (await JSZip.loadAsync(docx)).file('word/document.xml')!.async('string');
}

function texts(xml: string): string[] {
  return [...xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]!);
}

function tinyPng(width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  png.data.fill(200);
  return PNG.sync.write(png);
}

/** A well-formedness check: every element closes in order. */
function assertBalanced(xml: string) {
  const stack: string[] = [];
  const mismatched: string[] = [];
  for (const m of xml.matchAll(/<(\/?)([\w:]+)[^>]*?(\/?)>/g)) {
    if (m[0].startsWith('<?') || m[3] === '/') continue;
    const name = m[2] ?? '';
    if (m[1] !== '/') stack.push(name);
    else if (stack.pop() !== name) mismatched.push(name);
  }
  expect(mismatched).toEqual([]);
  expect(stack).toEqual([]);
  expect(xml).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/);
}

describe('escapeXml / fillPlaceholders', () => {
  it('escapes & < > " \' and drops control characters', () => {
    expect(escapeXml(`a&b<c>d"e'f\u0001\ng`)).toBe('a&amp;b&lt;c&gt;d&quot;e&apos;f g');
  });

  it('fills once: a value that looks like a placeholder is not filled again', () => {
    const out = fillPlaceholders('<w:t>{a}</w:t><w:t>x {b}</w:t>', { a: '{b}', b: 'B' });
    expect(out).toBe('<w:t xml:space="preserve">{b}</w:t><w:t xml:space="preserve">x B</w:t>');
  });
});

describe('renderTranscriptDocx', () => {
  it('escapes names and titles and the XML stays well formed', async () => {
    const tricky = `R&D <"Lab"> 'One'`;
    const docx = await renderTranscriptDocx(
      model([course('a', 1, { transcriptTitle: tricky })], { first: `A&<b>`, last: `O'"x` }),
      { signature: null },
    );
    const xml = await documentXml(docx);
    assertBalanced(xml);
    expect(xml).toContain('R&amp;D &lt;&quot;Lab&quot;&gt; &apos;One&apos;');
    expect(xml).toContain('A&amp;&lt;B&gt;');
    expect(xml).not.toMatch(/\{(\w+)\}/);
  });

  it('merges TERM and category cells vertically: one restart per term and per group', async () => {
    const docx = await renderTranscriptDocx(
      model([
        course('a', 1),
        course('b', 1),
        course('c', 1, { category: 'GENERAL_TRAINING' }),
        course('d', 2),
        course('e', 4),
        course('f', 5, { category: 'NONE' }),
      ]),
      { signature: null },
    );
    const xml = await documentXml(docx);
    const tables = childBlocks(xml.slice(xml.indexOf('<w:body>')), 'w:tbl').filter((t) =>
      t.xml.includes('>TERM '),
    );
    expect(tables).toHaveLength(2);
    const [a, b] = tables;
    expect(texts(a!.xml).filter((t) => t.startsWith('TERM '))).toEqual([
      'TERM 1',
      'TERM 2',
      'TERM 3',
    ]);
    expect(texts(b!.xml).filter((t) => t.startsWith('TERM '))).toEqual(['TERM 4', 'TERM 5']);
    const rowsA = childBlocks(a!.xml, 'w:tr');
    // Term 1: header + 3 courses + TOTAL; Term 2: 1 course + TOTAL; Term 3 (empty): blank + TOTAL.
    expect(rowsA).toHaveLength(5 + 2 + 2);
    const restarts = rowsA.filter((r) => firstCell(r).includes('w:vMerge w:val="restart"'));
    expect(restarts.map((r) => rowsA.indexOf(r))).toEqual([0, 5, 7]);
    const catRestarts = rowsA
      .slice(0, 5)
      .filter((r) => childBlocks(r.xml, 'w:tc')[1]!.xml.includes('w:val="restart"'));
    expect(catRestarts.map((r) => texts(childBlocks(r.xml, 'w:tc')[1]!.xml).join(''))).toEqual([
      'IT Training',
      'General Training',
    ]);
    // Keep-together marks and no duplicated paragraph ids.
    expect(rowsA.every((r) => r.xml.includes('<w:cantSplit/>'))).toBe(true);
    expect(rowsA[5]!.xml).toContain('<w:keepNext/>');
    expect(xml).not.toMatch(/w14:paraId/);
  });

  it('prints an empty term with no score and an empty total, and blank score/grade when unscored', async () => {
    const docx = await renderTranscriptDocx(
      model([course('a', 2, { status: 'INCOMPLETE', finalScoreExact: null, credits: '1.5' })]),
      { signature: null },
    );
    const t = texts(await documentXml(docx));
    expect(t).toContain('1.5');
    expect(t).not.toContain('85');
    expect(t.filter((x) => x === 'TOTAL')).toHaveLength(5);
  });

  it('rounds the printed score once and grades the rounded score', async () => {
    const t = texts(
      await documentXml(await renderTranscriptDocx(model([course('a', 1)]), { signature: null })),
    );
    expect(t).toContain('85');
    expect(t).toContain('A');
  });

  it('writes the grade scale rows from the bands', async () => {
    const t = texts(await documentXml(await renderTranscriptDocx(model([]), { signature: null })));
    for (const r of [
      '100 - 85',
      '85 - 80',
      '80 - 70',
      '70 - 65',
      '65 - 60',
      '60 - 50',
      '&lt; 50',
    ]) {
      expect(t).toContain(r);
    }
  });

  it('replaces the signature bytes and scales it; removes the picture without one', async () => {
    const png = tinyPng(400, 100);
    const signed = await JSZip.loadAsync(
      await renderTranscriptDocx(model([]), { signature: { png, width: 400, height: 100 } }),
    );
    expect(Buffer.from(await signed.file('word/media/image1.png')!.async('uint8array'))).toEqual(
      png,
    );
    const xml = await signed.file('word/document.xml')!.async('string');
    const { cx, cy } = fitSignature(400, 100);
    expect(cx).toBe(SIGNATURE_BOX.cx);
    expect(xml).toContain(`<wp:extent cx="${cx}" cy="${cy}"/>`);
    expect(xml).toContain(`<a:ext cx="${cx}" cy="${cy}"/>`);

    const unsigned = await documentXml(await renderTranscriptDocx(model([]), { signature: null }));
    expect(unsigned).not.toContain('name="SIGNATURE"');
  });
});

describe('committed template', () => {
  it('has no picture descriptions, no author and an empty signature slot', async () => {
    const zip = await JSZip.loadAsync(await readFile(TEMPLATE_URL));
    for (const name of Object.keys(zip.files).filter((n) => n.endsWith('.xml'))) {
      const xml = await zip.file(name)!.async('string');
      expect({ name, descr: /\sdescr="/.test(xml) }).toEqual({ name, descr: false });
    }
    const core = (await zip.file('docProps/core.xml')?.async('string')) ?? '';
    expect(core).not.toMatch(/<dc:creator>[^<]+</);
    expect(core).not.toMatch(/<cp:lastModifiedBy>[^<]+</);
    const app = (await zip.file('docProps/app.xml')?.async('string')) ?? '';
    expect(app).not.toMatch(/<Company>[^<]+</);
    expect(
      (await zip.file('word/media/image1.png')!.async('uint8array')).length,
    ).toBeLessThanOrEqual(100);
  });
});

function firstCell(tr: { xml: string }): string {
  return childBlocks(tr.xml, 'w:tc')[0]?.xml ?? '';
}

function rejectSignature(bytes: Uint8Array) {
  expect(() => normalizeSignature(bytes)).toThrow(SignatureInvalidError);
}

describe('normalizeSignature', () => {
  it('accepts a PNG and re-encodes it', () => {
    const out = normalizeSignature(tinyPng(30, 10));
    expect([out.width, out.height]).toEqual([30, 10]);
    expect(readImageHeader(out.png)?.type).toBe('png');
    expect(out.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts a JPEG and re-encodes it to PNG', () => {
    const data = Buffer.alloc(16 * 8 * 4, 128);
    const jpg = jpeg.encode({ data, width: 16, height: 8 }, 80).data;
    expect(readImageHeader(jpg)).toEqual({ type: 'jpeg', width: 16, height: 8 });
    const out = normalizeSignature(jpg);
    expect(readImageHeader(out.png)).toEqual({ type: 'png', width: 16, height: 8 });
  });

  it('rejects GIF, text, truncated files, oversize and huge dimensions', () => {
    expect.assertions(5);
    rejectSignature(Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1'));
    rejectSignature(Buffer.from('not an image at all'));
    rejectSignature(tinyPng(10, 10).subarray(0, 40));
    rejectSignature(Buffer.alloc(1024 * 1024 + 1));
    const huge = tinyPng(1, 1);
    huge.writeUInt32BE(5000, 16);
    rejectSignature(huge);
  });
});

describe('TranscriptZip', () => {
  it('holds one file per student and a README with IDs and reasons only', async () => {
    const z = new TranscriptZip();
    z.add('T-001_EXAMPLE_DARA.docx', Buffer.from('a'));
    expect(z.add('T-001_EXAMPLE_DARA.docx', Buffer.from('b'))).toBe('T-001_EXAMPLE_DARA-2.docx');
    z.skip({ studentCode: 'T-002', reason: 'WITHDRAWN' });
    z.skip({ studentCode: 'T-003', reason: 'NAME_NOT_SPLIT' });
    const zip = await JSZip.loadAsync(await z.finish());
    expect(Object.keys(zip.files).toSorted()).toEqual([
      'README.txt',
      'T-001_EXAMPLE_DARA-2.docx',
      'T-001_EXAMPLE_DARA.docx',
    ]);
    const readme = await zip.file('README.txt')!.async('string');
    expect(readme).toContain('Transcripts exported: 2');
    expect(readme).toContain('Students skipped: 2');
    expect(readme).toContain('T-002\tWITHDRAWN');
    expect(readme).toContain('T-003\tNAME_NOT_SPLIT');
  });
});
