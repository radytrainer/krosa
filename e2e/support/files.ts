import { crc32, deflateSync } from 'node:zlib';

/** Small made-up files for the Follow-up upload tests, built here so none is stored in Git. */

const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

/** A ZIP of uncompressed entries. */
function zip(entries: Record<string, string>): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const path = Buffer.from(name);
    const data = Buffer.from(text);
    // Flags, method (stored), time, date (1980-01-01), checksum, sizes, name length, extra length.
    const common = Buffer.concat([
      ...[u16(0), u16(0), u16(0), u16(0x21)],
      ...[u32(crc32(data)), u32(data.length), u32(data.length), u16(path.length), u16(0)],
    ]);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), u16(20), common, path, data]);
    directory.push(
      Buffer.concat([
        ...[Buffer.from('PK\x01\x02'), u16(20), u16(20), common],
        // Comment length, disk, internal and external attributes, where the entry starts.
        ...[u16(0), u16(0), u16(0), u32(0), u32(offset), path],
      ]),
    );
    files.push(local);
    offset += local.length;
  }
  const index = Buffer.concat(directory);
  const count = u16(files.length);
  const end = Buffer.concat([
    ...[Buffer.from('PK\x05\x06'), u16(0), u16(0), count, count],
    ...[u32(index.length), u32(offset), u16(0)],
  ]);
  return Buffer.concat([...files, index, end]);
}

/** A Word file; with `macros`, one that only calls itself .docx. */
export function docx({ macros = false } = {}): Buffer {
  const main = macros
    ? 'application/vnd.ms-word.document.macroEnabled.main+xml'
    : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  return zip({
    '[Content_Types].xml': `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${main}"/></Types>`,
    '_rels/.rels': `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/document.xml': `${head}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Made-up plan</w:t></w:r></w:p></w:body></w:document>`,
    ...(macros ? { 'word/vbaProject.bin': 'not a real macro' } : {}),
  });
}

/** A square PNG of one colour. */
export function png(size: number, [r, g, b]: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2], 8); // 8 bits, RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, Buffer.from([r, g, b]))]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: size }, () => row)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', pixels),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Starts as a PDF does; padded with spaces to exactly `bytes` when given. */
export function pdf({ text = 'made-up', bytes = 0 } = {}): Buffer {
  const body = Buffer.from(`%PDF-1.4\n% ${text}\n%%EOF\n`);
  return Buffer.concat([body, Buffer.alloc(Math.max(0, bytes - body.length), ' ')]);
}

/**
 * The EICAR test string: harmless, and every scanner reports it. In parts, so that a virus scanner
 * does not remove this source file.
 */
export const EICAR = [
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}',
  '$EICAR-STANDARD-',
  'ANTIVIRUS-TEST-FILE!$H+H*',
].join('');
