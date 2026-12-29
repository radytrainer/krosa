import { crc32, deflateRawSync } from 'node:zlib';

/** Small invented Office files for the upload tests. */

export interface ZipPart {
  name: string;
  data: string | Buffer;
  /** Name in the entry itself, when it should disagree with the list. */
  localName?: string;
  encrypted?: boolean;
}

export function zip(parts: ZipPart[], end: { count?: number; comment?: string } = {}): Buffer {
  const locals: Buffer[] = [];
  const list: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const raw = Buffer.from(part.data);
    const data = deflateRawSync(raw);
    const flags = part.encrypted ? 1 : 0;
    const name = Buffer.from(part.name);
    const localName = Buffer.from(part.localName ?? part.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(localName.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, localName, data);
    list.push(central, name);
    offset += local.length + localName.length + data.length;
  }
  const directory = Buffer.concat(list);
  const comment = Buffer.from(end.comment ?? '');
  const tail = Buffer.alloc(22);
  tail.writeUInt32LE(0x06054b50, 0);
  tail.writeUInt16LE(end.count ?? parts.length, 8);
  tail.writeUInt16LE(end.count ?? parts.length, 10);
  tail.writeUInt32LE(directory.length, 12);
  tail.writeUInt32LE(offset, 16);
  tail.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...locals, directory, tail, comment]);
}

export const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export const contentTypes = (mainType: string, more = ''): ZipPart => ({
  name: '[Content_Types].xml',
  data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types><Default Extension="xml" ContentType="application/xml"/><Override PartName="/main.xml" ContentType="${mainType}"/>${more}</Types>`,
});
export const relationship = (
  type: string,
  mode: string,
  target = 'https://example.org/x',
): ZipPart => ({
  name: 'word/_rels/settings.xml.rels',
  data: `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}" TargetMode="${mode}"/></Relationships>`,
});

export const office = (type: string, ...more: ZipPart[]): Buffer =>
  zip([contentTypes(`${type}.main+xml`), { name: 'main.xml', data: '<x/>' }, ...more]);
export const docx = (...more: ZipPart[]) => office(DOCX, ...more);
export const macroDocx = () => docx({ name: 'word/vbaProject.bin', data: 'x' });
export const pdf = (text = 'invented') => Buffer.from(`%PDF-1.4\n${text}\n%%EOF\n`);
