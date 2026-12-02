import { readFile } from 'node:fs/promises';
import {
  TRANSCRIPT_PAGE_BREAK_BEFORE_TERM,
  type TranscriptModel,
  type TranscriptTerm,
} from '@ssrs/shared';
import JSZip from 'jszip';
import {
  childBlocks,
  fillPlaceholders,
  placeholdersIn,
  spliceBlocks,
  stripParagraphIds,
  must,
  type Block,
} from './xml.js';

/**
 * Fills the committed template (`template/transcript.base.docx`) with one student's transcript.
 * Layout: packages/transcript/README in docs/plan-transcript-export.md §9 and the brief's
 * "Template" section. The two terms tables are rebuilt from their prototype rows; every value goes
 * through `escapeXml` (xml.ts).
 */

export const TEMPLATE_URL = new URL('../template/transcript.base.docx', import.meta.url);
export const DOCUMENT_PART = 'word/document.xml';
export const SIGNATURE_PART = 'word/media/image1.png';
/** The signature box in the template (EMU); a signature is scaled to fit, keeping its aspect. */
export const SIGNATURE_BOX = { cx: 1180611, cy: 885712 } as const;

export interface SignatureImage {
  /** PNG bytes (signature.ts re-encodes every upload to PNG). */
  png: Uint8Array;
  width: number;
  height: number;
}

export interface RenderOptions {
  signature: SignatureImage | null;
  /** Template bytes; defaults to the committed template. */
  template?: Uint8Array;
}

let cachedTemplate: Promise<Buffer> | null = null;

export function loadTemplate(): Promise<Buffer> {
  cachedTemplate ??= readFile(TEMPLATE_URL).catch((error: unknown) => {
    cachedTemplate = null;
    throw error;
  });
  return cachedTemplate;
}

export async function renderTranscriptDocx(
  model: TranscriptModel,
  options: RenderOptions,
): Promise<Buffer> {
  const zip = await JSZip.loadAsync(options.template ?? (await loadTemplate()));
  const part = zip.file(DOCUMENT_PART);
  if (!part) throw new Error('template has no word/document.xml');
  let xml = await part.async('string');

  xml = fillDocument(xml, model);
  xml = options.signature ? scaleSignature(xml, options.signature) : removeSignature(xml);
  const left = placeholdersIn(xml);
  if (left.length)
    throw new Error(`template placeholders not filled: ${[...new Set(left)].join(', ')}`);

  zip.file(DOCUMENT_PART, xml);
  if (options.signature) zip.file(SIGNATURE_PART, options.signature.png);
  return zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}

/** Rebuilds the terms tables and the grade table, then fills the remaining placeholders. */
export function fillDocument(xml: string, model: TranscriptModel): string {
  const bodyStart = xml.indexOf('<w:body>');
  const tables = childBlocks(xml.slice(bodyStart), 'w:tbl').map((b) => ({
    ...b,
    start: b.start + bodyStart,
    end: b.end + bodyStart,
  }));
  const termTables = tables.filter((t) => t.xml.includes('TERM {term}'));
  const gradeTable = tables.find((t) => t.xml.includes('{range}'));
  if (termTables.length !== 2 || !gradeTable) throw new Error('template tables not found');

  const firstPage = model.terms.filter((t) => t.number < TRANSCRIPT_PAGE_BREAK_BEFORE_TERM);
  const secondPage = model.terms.filter((t) => t.number >= TRANSCRIPT_PAGE_BREAK_BEFORE_TERM);
  xml = spliceBlocks(xml, [
    ...[firstPage, secondPage].map((terms, i) => {
      const block = must(termTables[i], `terms table ${i + 1}`);
      return { block, xml: renderTermsTable(block.xml, terms) };
    }),
    { block: gradeTable, xml: renderGradeTable(gradeTable.xml, model) },
  ]);

  return fillPlaceholders(xml, {
    firstName: model.firstName,
    lastName: model.lastName,
    academicPeriod: model.academicPeriod,
    batch: model.batch,
    generationYear: model.generationYear,
    place: model.place,
    date: model.date,
    signerName: model.signerName,
    signerTitle: model.signerTitle,
  });
}

interface TermsProtos {
  /** Everything before the first row, and after the last. */
  head: string;
  tail: string;
  headerRowPrefix: string;
  courseRowPrefix: string;
  totalRow: string;
  termStart: string;
  termContinue: string;
  categoryStart: string;
  headerCategory: string;
  categoryContinue: string;
  headerCells: string[];
  dataCells: string[];
}

function cellsOf(tr: Block): Block[] {
  return childBlocks(tr.xml, 'w:tc');
}

function prefixOf(tr: Block): string {
  const first = must(cellsOf(tr)[0], 'row cells');
  return tr.xml.slice(0, first.start);
}

/** Reads the prototype rows of a terms table (see the brief's "Template" section). */
export function termsProtos(tableXml: string): TermsProtos {
  const rows = childBlocks(tableXml, 'w:tr');
  const header = rows[0];
  const course = rows[1];
  if (!header || !course) throw new Error('terms table needs a header row and a course row');
  const headerCells = cellsOf(header);
  const courseCells = cellsOf(course);
  const categoryStartRow = rows.slice(1).find((r) => cellsOf(r)[1]?.xml.includes('{category}'));
  const totalRow = rows.find((r) => r.xml.includes('>TOTAL<'));
  if (!categoryStartRow || !totalRow) throw new Error('terms table prototypes missing');
  const termStart = must(headerCells[0], 'TERM cell').xml;
  const headerCategory = must(headerCells[1], 'category cell').xml;
  if (!termStart.includes('TERM {term}') || !headerCategory.includes('{category}')) {
    throw new Error('terms table header row is not the TERM / category start');
  }
  return {
    head: tableXml.slice(0, header.start),
    tail: tableXml.slice(must(rows.at(-1), 'last row').end),
    headerRowPrefix: prefixOf(header),
    courseRowPrefix: prefixOf(course),
    totalRow: totalRow.xml,
    termStart,
    termContinue: must(courseCells[0], 'TERM continue cell').xml,
    categoryStart: must(cellsOf(categoryStartRow)[1], 'category start cell').xml,
    headerCategory,
    categoryContinue: must(courseCells[1], 'category continue cell').xml,
    headerCells: headerCells.slice(2).map((c) => c.xml),
    dataCells: courseCells.slice(2).map((c) => c.xml),
  };
}

/** Row can't split across pages (Word and LibreOffice). */
function cantSplit(prefix: string): string {
  if (prefix.includes('<w:cantSplit')) return prefix;
  if (prefix.includes('<w:trHeight'))
    return prefix.replace('<w:trHeight', '<w:cantSplit/><w:trHeight');
  if (prefix.includes('</w:trPr>')) return prefix.replace('</w:trPr>', '<w:cantSplit/></w:trPr>');
  if (prefix.includes('<w:trPr/>'))
    return prefix.replace('<w:trPr/>', '<w:trPr><w:cantSplit/></w:trPr>');
  return prefix.replace(
    /^(<w:tr\b[^>]*>(?:<w:tblPrEx>.*?<\/w:tblPrEx>)?)/s,
    '$1<w:trPr><w:cantSplit/></w:trPr>',
  );
}

/** Every paragraph keeps with the next one, so a term's rows stay on one page with its TOTAL. */
export function keepWithNext(rowXml: string): string {
  return rowXml.replace(
    /<w:p\b([^>]*?)(\/?)>(<w:pPr>(?:<w:pStyle\b[^>]*\/>)?)?/g,
    (whole, attrs: string, self: string, pPrOpen: string | undefined) => {
      if (self === '/') return `<w:p${attrs}><w:pPr><w:keepNext/></w:pPr></w:p>`;
      if (pPrOpen) return pPrOpen.includes('<w:keepNext') ? whole : `${whole}<w:keepNext/>`;
      return `<w:p${attrs}><w:pPr><w:keepNext/></w:pPr>`;
    },
  );
}

function row(prefix: string, cells: string[], keep: boolean): string {
  const xml = `${cantSplit(prefix)}${cells.join('')}</w:tr>`;
  return keep ? keepWithNext(xml) : xml;
}

/** One term's rows: header (first term of a table), course rows by category group, TOTAL. */
function termRows(p: TermsProtos, term: TranscriptTerm, withHeader: boolean): string[] {
  const rows: string[] = [];
  const termCell = () =>
    rows.length === 0
      ? fillPlaceholders(p.termStart, { term: String(term.number) })
      : p.termContinue;
  const categoryStart = (label: string) => fillPlaceholders(p.categoryStart, { category: label });

  const firstLabel = term.groups[0]?.label ?? '';
  if (withHeader) {
    // The header row's category cell starts the first group (as in the sample).
    rows.push(
      row(
        p.headerRowPrefix,
        [
          termCell(),
          fillPlaceholders(p.headerCategory, { category: firstLabel }),
          ...p.headerCells,
        ],
        true,
      ),
    );
  }

  const courseRows = term.groups.flatMap((group, g) =>
    group.rows.map((r, i) => ({
      r,
      groupStart: i === 0 && !(withHeader && g === 0),
      label: group.label,
    })),
  );
  // Keep-together: a term's rows keep with the next one, so a term that does not fit moves to
  // the next page whole. The first term of a table starts its page already (header block or page
  // break), so moving it gains nothing: it may split, but its last course row stays with TOTAL.
  const keepAt = (i: number, count: number) => !withHeader || i === count - 1;
  if (courseRows.length === 0) {
    // An empty term: one blank course row keeps the vertical TERM label readable.
    const cells = p.dataCells.map((c) =>
      fillPlaceholders(c, { title: '', credits: '', score: '', grade: '' }),
    );
    rows.push(
      row(
        p.courseRowPrefix,
        [termCell(), withHeader ? p.categoryContinue : categoryStart(''), ...cells],
        true,
      ),
    );
  }
  courseRows.forEach(({ r, groupStart, label }, i) => {
    const values = {
      title: r.title,
      credits: r.credits,
      score: r.score ?? '',
      grade: r.grade ?? '',
    };
    const cells = p.dataCells.map((c) => fillPlaceholders(c, values));
    rows.push(
      row(
        p.courseRowPrefix,
        [termCell(), groupStart ? categoryStart(label) : p.categoryContinue, ...cells],
        keepAt(i, courseRows.length),
      ),
    );
  });
  let total = cantSplit(fillPlaceholders(p.totalRow, { total: term.total ?? '' }));
  // With one course row (or none) the vertical "TERM n" needs more height than two rows give.
  if (courseRows.length <= 1 && !withHeader) total = minRowHeight(total, SHORT_TERM_TOTAL_HEIGHT);
  rows.push(total);
  return rows;
}

/** TOTAL row height (twips) under a term of one row, so "TERM n" fits vertically (sample: 625). */
export const SHORT_TERM_TOTAL_HEIGHT = 720;

function minRowHeight(rowXml: string, twips: number): string {
  return rowXml.replace(/<w:trHeight w:val="(\d+)"\/>/, (whole, v: string) =>
    Number(v) >= twips ? whole : `<w:trHeight w:val="${twips}"/>`,
  );
}

export function renderTermsTable(tableXml: string, terms: readonly TranscriptTerm[]): string {
  const p = termsProtos(tableXml);
  const rows = terms.flatMap((term, i) => termRows(p, term, i === 0));
  return stripParagraphIds(p.head + rows.join('') + p.tail);
}

/** Grade scale: the header row, then one row per band (the last prototype row for the last). */
export function renderGradeTable(tableXml: string, model: TranscriptModel): string {
  const rows = childBlocks(tableXml, 'w:tr');
  const header = rows[0];
  const protos = rows.slice(1);
  if (!header || protos.length === 0) throw new Error('grade table prototypes missing');
  const first = must(protos[0], 'grade row').xml;
  const last = must(protos.at(-1), 'grade row').xml;
  const middle = protos.at(-2)?.xml ?? last;
  const body = model.gradeScale.map((band, i) => {
    const proto = i === model.gradeScale.length - 1 ? last : i === 0 ? first : middle;
    return fillPlaceholders(proto, { range: band.range, letter: band.letter });
  });
  return stripParagraphIds(
    tableXml.slice(0, header.end) +
      body.join('') +
      tableXml.slice(must(protos.at(-1), 'grade row').end),
  );
}

function signatureDrawing(xml: string): Block {
  const name = xml.indexOf('name="SIGNATURE"');
  if (name < 0) throw new Error('template has no SIGNATURE picture');
  const start = xml.lastIndexOf('<w:drawing>', name);
  const close = xml.indexOf('</w:drawing>', name);
  if (start < 0 || close < 0) throw new Error('SIGNATURE picture is not a drawing');
  const end = close + '</w:drawing>'.length;
  return { start, end, xml: xml.slice(start, end) };
}

/** Fits width × height into the signature box, keeping the aspect ratio. */
export function fitSignature(width: number, height: number): { cx: number; cy: number } {
  const scale = Math.min(SIGNATURE_BOX.cx / width, SIGNATURE_BOX.cy / height);
  return {
    cx: Math.max(1, Math.round(width * scale)),
    cy: Math.max(1, Math.round(height * scale)),
  };
}

export function scaleSignature(
  xml: string,
  signature: Pick<SignatureImage, 'width' | 'height'>,
): string {
  const drawing = signatureDrawing(xml);
  const { cx, cy } = fitSignature(signature.width, signature.height);
  const scaled = drawing.xml
    .replace(/<wp:extent cx="\d+" cy="\d+"\/>/, `<wp:extent cx="${cx}" cy="${cy}"/>`)
    .replace(/<a:ext cx="\d+" cy="\d+"\/>/, `<a:ext cx="${cx}" cy="${cy}"/>`);
  return spliceBlocks(xml, [{ block: drawing, xml: scaled }]);
}

export function removeSignature(xml: string): string {
  return spliceBlocks(xml, [{ block: signatureDrawing(xml), xml: '' }]);
}
