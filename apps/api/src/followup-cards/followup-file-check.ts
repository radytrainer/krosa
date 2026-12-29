import {
  HttpException,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  FOLLOWUP_FILE_MAX_BYTES,
  FOLLOWUP_FILE_NAME_MAX,
  FOLLOWUP_FILE_TYPES,
  type FollowupFileKind,
  type FollowupFileType,
} from '@ssrs/shared';
import sharp, { type Metadata } from 'sharp';
import { ZipError, ZipReader } from './zip-reader.js';

// The server has little memory: no image stays in a cache, and one image uses one thread.
sharp.cache(false);
sharp.concurrency(1);

const MAX_PIXELS = 64_000_000;
/** The pixels in memory: a 50 MP photo of a phone needs 150 MB. */
const MAX_DECODED_BYTES = 200 * 1024 * 1024;
const PHOTO_SIDE = 1_200;
const IMAGE_SIDE = 6_000;
const MAX_PART_BYTES = 1024 * 1024;
/** All the parts read from one document together. */
const MAX_READ_BYTES = 8 * MAX_PART_BYTES;

export interface CheckedFile {
  bytes: Buffer;
  name: string;
  contentType: FollowupFileType;
}

export const fileTooLarge = (message = 'The file is larger than 10 MB.') =>
  new PayloadTooLargeException({ code: 'FILE_TOO_LARGE', message });

const notAllowed = () =>
  new UnprocessableEntityException({
    code: 'FILE_TYPE_NOT_ALLOWED',
    message: 'Only Word .docx, Excel .xlsx, PDF, JPEG and PNG files are allowed.',
  });
const hasMacros = () =>
  new UnprocessableEntityException({
    code: 'FILE_HAS_MACROS',
    message: 'The document contains macros or loads a template from elsewhere.',
  });
const invalid = () =>
  new UnprocessableEntityException({
    code: 'FILE_INVALID',
    message: 'The file is damaged or cannot be read.',
  });

const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PDF = Buffer.from('%PDF-');
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const startsWith = (bytes: Buffer, magic: Buffer) => bytes.subarray(0, magic.length).equals(magic);

/** Decides the type from the content, never from the name, and cleans images and the name. */
export async function checkFile(
  bytes: Buffer,
  originalName: string,
  kind: FollowupFileKind,
): Promise<CheckedFile> {
  if (bytes.length > FOLLOWUP_FILE_MAX_BYTES) throw fileTooLarge();
  const checked = await checkContent(bytes, kind);
  return {
    ...checked,
    name: cleanFileName(originalName, FOLLOWUP_FILE_TYPES[checked.contentType]),
  };
}

async function checkContent(
  bytes: Buffer,
  kind: FollowupFileKind,
): Promise<Omit<CheckedFile, 'name'>> {
  const jpeg = startsWith(bytes, JPEG);
  if (jpeg || startsWith(bytes, PNG)) {
    const contentType = jpeg || kind === 'PHOTO' ? 'image/jpeg' : 'image/png';
    const side = kind === 'PHOTO' ? PHOTO_SIDE : IMAGE_SIDE;
    return { contentType, bytes: await rewriteImage(bytes, contentType, side) };
  }
  if (kind === 'PHOTO') throw notAllowed();
  if (startsWith(bytes, PDF)) return { contentType: 'application/pdf', bytes };
  if (startsWith(bytes, ZIP)) return { contentType: officeType(bytes), bytes };
  throw notAllowed();
}

/** Written again from its pixels, turned upright: EXIF, GPS, XMP, ICC and text do not survive. */
async function rewriteImage(
  bytes: Buffer,
  contentType: 'image/jpeg' | 'image/png',
  side: number,
): Promise<Buffer> {
  const image = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'error' });
  let written: Buffer;
  try {
    // Reads the header only, so it needs no pixel limit of its own.
    const meta = await sharp(bytes, { limitInputPixels: false }).metadata();
    if (meta.width * meta.height > MAX_PIXELS || decodedBytes(meta) > MAX_DECODED_BYTES) {
      throw fileTooLarge('The image has too many pixels. Make it smaller.');
    }
    image
      .autoOrient()
      .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true });
    written = await (
      contentType === 'image/jpeg'
        ? image.flatten({ background: '#ffffff' }).jpeg({ quality: 85 })
        : // A picture with a palette would grow many times without one.
          image.png({ palette: meta.isPalette === true })
    ).toBuffer();
  } catch (error) {
    throw error instanceof HttpException ? error : invalid();
  }
  if (written.length > FOLLOWUP_FILE_MAX_BYTES) {
    throw fileTooLarge(
      'The image is larger than 10 MB after processing. Save it as a JPEG or make it smaller.',
    );
  }
  return written;
}

const THUMBNAIL_SIDE = 192;
/** A stored photo (already checked and written by `checkFile`) as a small square for the board. */
export const thumbnail = (photo: Buffer): Promise<Buffer> =>
  sharp(photo)
    .resize({ width: THUMBNAIL_SIDE, height: THUMBNAIL_SIDE, fit: 'cover' })
    .jpeg({ quality: 80 })
    .toBuffer();

const SAMPLE_BYTES: Partial<Record<string, number>> = { uchar: 1, char: 1, ushort: 2, short: 2 };
/** A progressive image is also held as two-byte values until its last pass has been read. */
const decodedBytes = (meta: Metadata) =>
  meta.width *
  meta.height *
  meta.channels *
  ((SAMPLE_BYTES[meta.depth] ?? 8) + (meta.isProgressive ? 2 : 0));

const DOCX_MAIN =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const XLSX_MAIN = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';

function officeType(bytes: Buffer): FollowupFileType {
  try {
    const zip = new ZipReader(bytes);
    let left = MAX_READ_BYTES;
    const read = (name: string) => {
      const part = zip.read(name, Math.min(left, MAX_PART_BYTES));
      left -= part.length;
      return xmlText(part);
    };
    const names = [...zip.entries.keys()];
    if (!names.includes('[content_types].xml')) throw notAllowed();
    const types = resolveReferences(read('[content_types].xml'));
    if (
      names.some((n) => /vba(?:project|data)/.test(n)) ||
      /macroenabled|macrosheet|vbaproject/.test(types)
    ) {
      throw hasMacros();
    }
    const [docx, xlsx] = [types.includes(DOCX_MAIN), types.includes(XLSX_MAIN)];
    if (docx === xlsx) throw notAllowed();
    for (const name of names) {
      if (!name.endsWith('.rels')) continue;
      if (!relationshipsOf(read(name)).every(isSafeRelationship)) throw hasMacros();
    }
    return docx
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  } catch (err) {
    if (err instanceof ZipError) throw invalid();
    throw err;
  }
}

interface Relationship {
  /** The last part of the type, such as `hyperlink`. */
  type: string;
  target: string;
  external: boolean;
}

/** What a document may load or link from outside itself. Everything else can bring code with it. */
const EXTERNAL_TYPES = new Set([
  'hyperlink',
  'image',
  'audio',
  'video',
  'media',
  'externallink',
  'externallinkpath',
  // The same link when Excel cannot find the workbook, or its path is long. Links to Excel's
  // start-up and add-in folders (`xlStartup`, `xlLibrary`) stay refused: add-ins are code.
  'xlpathmissing',
  'externallinklongpath',
]);

function isSafeRelationship({ type, target, external }: Relationship): boolean {
  if (/vba|macrosheet/.test(type)) return false;
  // Whatever its mode says. A school template on the author's own disk is normal.
  if (type === 'attachedtemplate') return isLocalPath(target);
  return !external || EXTERNAL_TYPES.has(type);
}

/** `file:///c:/x`, `c:\\x` or `x`. Not a web address, and not another computer (`//server/x`). */
function isLocalPath(target: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(target).replaceAll('\\', '/').trim();
  } catch {
    return false;
  }
  if (/%[0-9a-f]{2}|\p{Cc}/u.test(path)) return false;
  return /^(?:file:\/\/\/)?[a-z]:\/(?!\/)/.test(path) || /^[^/:][^:]*$/.test(path);
}

function relationshipsOf(xml: string): Relationship[] {
  const found = [
    ...xml.matchAll(/<(?:[^\s<>/:"'=]+:)?relationship(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/g),
  ];
  // One that cannot be read, or that hides in the quotes of another, must not pass unseen.
  const all = xml.match(/<(?:[^\s<>/:"'=]+:)?relationship(?=[\s/>])/g) ?? [];
  if (found.length !== all.length) throw new ZipError('unreadable relationships');
  return found.map(([, attributes = '']) => {
    const values = new Map(
      [...attributes.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(
        ([, name, double, single]) => [name, resolveReferences(double ?? single ?? '').trim()],
      ),
    );
    return {
      type: values.get('type')?.split('/').at(-1) ?? '',
      target: values.get('target') ?? '',
      external: !['internal', undefined].includes(values.get('targetmode')),
    };
  });
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** `&#x41;`, `&#65;` and `&amp;`, in lower case. */
function resolveReferences(text: string): string {
  return text
    .replace(
      /&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|(amp|lt|gt|quot|apos));/g,
      (reference, hex?: string, decimal?: string, name?: string) => {
        if (name !== undefined) return ENTITIES[name] ?? reference;
        const code = hex === undefined ? Number(decimal) : parseInt(hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : reference;
      },
    )
    .toLowerCase();
}

/**
 * The XML of a part in lower case. Office writes UTF-8 without a DTD; anything else could hide a
 * word from the checks above, so it is refused.
 */
function xmlText(part: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(part).toLowerCase();
  } catch {
    throw new ZipError('not UTF-8');
  }
  const encoding = /^\s*<\?xml[^>]*\sencoding\s*=\s*["']([^"']*)/.exec(text)?.[1];
  if (
    text.includes('\0') ||
    text.includes('<!doctype') ||
    (encoding !== undefined && !['utf-8', 'us-ascii'].includes(encoding))
  ) {
    throw new ZipError('unexpected XML');
  }
  return text;
}

/** Control characters, lone surrogates, and the marks that can turn "fdp.exe" around. */
const UNSAFE = /[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/gu;

/** The last part of a path, safe to show and to save, ending with the real type. Khmer stays. */
export function cleanFileName(original: string, extension: string): string {
  const suffix = `.${extension}`;
  let base = (original.split(/[\\/]/).at(-1) ?? '')
    .normalize('NFC')
    .replace(UNSAFE, '')
    .replace(/\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,5}\s*$/, '');
  if (base.toLowerCase().endsWith(suffix)) base = base.slice(0, -suffix.length);
  base = base.replace(/^[\s.]+|[\s.]+$/g, '');
  let short = '';
  for (const char of base) {
    if (short.length + char.length + suffix.length > FOLLOWUP_FILE_NAME_MAX) break;
    short += char;
  }
  return `${short.trimEnd() || 'file'}${suffix}`;
}
