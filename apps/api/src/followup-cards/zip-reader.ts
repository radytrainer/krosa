import { inflateRawSync } from 'node:zlib';

/** Not a ZIP this reader accepts. The message never holds content of the file. */
export class ZipError extends Error {}

interface ZipEntry {
  rawName: Buffer;
  encrypted: boolean;
  method: number;
  compressedSize: number;
  offset: number;
}

const END = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const END_SIZE = 22;
const MAX_COMMENT = 0xffff;
const MAX_ENTRIES = 5_000;

/** Lower case, `/` separators, no leading `/`: how Office compares part names. */
const partName = (raw: Buffer) =>
  raw.toString('utf8').replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();

/**
 * Reads the list of a small ZIP and single entries of it. Only what is asked for is inflated, and
 * never beyond the given size, so a zip bomb costs nothing. ZIP64, archives in parts, two entries
 * of one name and a list that disagrees with the entries are refused: another program could read
 * such a file in another way.
 */
export class ZipReader {
  readonly entries = new Map<string, ZipEntry>();

  constructor(private readonly bytes: Buffer) {
    const end = this.findEnd();
    const count = bytes.readUInt16LE(end + 10);
    const size = bytes.readUInt32LE(end + 12);
    let at = bytes.readUInt32LE(end + 16);
    if (
      bytes.readUInt32LE(end + 4) !== 0 ||
      bytes.readUInt16LE(end + 8) !== count ||
      count > MAX_ENTRIES ||
      at + size !== end
    ) {
      throw new ZipError('unsupported list');
    }
    for (let i = 0; i < count; i++) {
      if (at + 46 > end || bytes.readUInt32LE(at) !== CENTRAL) throw new ZipError('broken list');
      const nameEnd = at + 46 + bytes.readUInt16LE(at + 28);
      const next = nameEnd + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
      if (next > end) throw new ZipError('broken list');
      const rawName = bytes.subarray(at + 46, nameEnd);
      const name = partName(rawName);
      if (this.entries.has(name)) throw new ZipError('two entries of one name');
      this.entries.set(name, {
        rawName,
        encrypted: (bytes.readUInt16LE(at + 8) & 1) === 1,
        method: bytes.readUInt16LE(at + 10),
        compressedSize: bytes.readUInt32LE(at + 20),
        offset: bytes.readUInt32LE(at + 42),
      });
      at = next;
    }
    if (at !== end) throw new ZipError('broken list');
  }

  private findEnd(): number {
    const { bytes } = this;
    const last = bytes.length - END_SIZE;
    for (let at = last; at >= Math.max(0, last - MAX_COMMENT); at--) {
      if (bytes.readUInt32LE(at) === END && bytes.readUInt16LE(at + 20) === last - at) return at;
    }
    throw new ZipError('no list');
  }

  /** One entry, at most `maxBytes` of it: a bigger one is refused, not cut. */
  read(name: string, maxBytes: number): Buffer {
    const { bytes } = this;
    const entry = this.entries.get(name);
    if (!entry || entry.encrypted) throw new ZipError('missing or encrypted entry');
    const { offset, rawName, compressedSize, method } = entry;
    if (offset + 30 > bytes.length || bytes.readUInt32LE(offset) !== LOCAL) {
      throw new ZipError('broken entry');
    }
    const nameEnd = offset + 30 + bytes.readUInt16LE(offset + 26);
    const start = nameEnd + bytes.readUInt16LE(offset + 28);
    if (
      start + compressedSize > bytes.length ||
      !bytes.subarray(offset + 30, nameEnd).equals(rawName) ||
      bytes.readUInt16LE(offset + 8) !== method
    ) {
      throw new ZipError('broken entry');
    }
    const data = bytes.subarray(start, start + compressedSize);
    if (method === 0 && data.length <= maxBytes) return data;
    if (method !== 8) throw new ZipError('unsupported entry');
    try {
      return inflateRawSync(data, { maxOutputLength: maxBytes });
    } catch {
      throw new ZipError('broken or too big entry');
    }
  }
}
