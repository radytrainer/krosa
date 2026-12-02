import { createHash } from 'node:crypto';
import { SIGNATURE_MAX_BYTES, SIGNATURE_MAX_SIDE } from '@ssrs/shared';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';

/** Any upload that is not a PNG or JPEG within the limits (HTTP 422 `SIGNATURE_INVALID`). */
export class SignatureInvalidError extends Error {
  readonly code = 'SIGNATURE_INVALID';
  constructor(readonly reason: string) {
    super(`signature rejected: ${reason}`);
  }
}

export interface ImageHeader {
  type: 'png' | 'jpeg';
  width: number;
  height: number;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// Start-of-frame markers carry the size (not DHT C4, JPG C8, DAC CC).
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** Type by magic bytes and size from the header, before anything is decoded. */
export function readImageHeader(bytes: Uint8Array): ImageHeader | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24 && PNG_MAGIC.every((b, i) => bytes[i] === b)) {
    // IHDR is the first chunk: length(4) "IHDR"(4) width(4) height(4).
    if (String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR') return null;
    return { type: 'png', width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let at = 2;
    while (at + 4 <= bytes.length) {
      if (bytes[at] !== 0xff) return null;
      let marker = bytes[at + 1] ?? 0;
      while (marker === 0xff && at + 2 < bytes.length) marker = bytes[++at + 1] ?? 0;
      at += 2;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0xd9 || marker === 0xda) return null; // image data before any frame header
      if (at + 2 > bytes.length) return null;
      const length = view.getUint16(at);
      if (length < 2) return null;
      if (SOF.has(marker)) {
        if (at + 7 > bytes.length) return null;
        return { type: 'jpeg', height: view.getUint16(at + 3), width: view.getUint16(at + 5) };
      }
      at += length;
    }
  }
  return null;
}

export interface NormalizedSignature {
  /** Re-encoded PNG (drops any metadata the upload carried). */
  png: Buffer;
  width: number;
  height: number;
  sha256: string;
}

/**
 * Validates an uploaded signature (PNG or JPEG by magic bytes, at most 1 MB, at most
 * 3000 × 3000 read from the header before decoding) and re-encodes it to PNG.
 */
export function normalizeSignature(bytes: Uint8Array): NormalizedSignature {
  if (bytes.length === 0) throw new SignatureInvalidError('empty');
  if (bytes.length > SIGNATURE_MAX_BYTES) throw new SignatureInvalidError('too large');
  const header = readImageHeader(bytes);
  if (!header) throw new SignatureInvalidError('not a PNG or JPEG');
  const { width, height } = header;
  if (width < 1 || height < 1 || width > SIGNATURE_MAX_SIDE || height > SIGNATURE_MAX_SIDE) {
    throw new SignatureInvalidError('dimensions out of range');
  }
  let rgba: Uint8Array;
  try {
    if (header.type === 'png') {
      const decoded = PNG.sync.read(Buffer.from(bytes));
      if (decoded.width !== width || decoded.height !== height) throw new Error('size mismatch');
      rgba = decoded.data;
    } else {
      const decoded = jpeg.decode(bytes, {
        useTArray: true,
        formatAsRGBA: true,
        maxResolutionInMP: (SIGNATURE_MAX_SIDE * SIGNATURE_MAX_SIDE) / 1e6,
        maxMemoryUsageInMB: 128,
      });
      if (decoded.width !== width || decoded.height !== height) throw new Error('size mismatch');
      rgba = decoded.data;
    }
  } catch {
    throw new SignatureInvalidError('cannot decode');
  }
  const png = new PNG({ width, height });
  png.data = Buffer.from(rgba.buffer, rgba.byteOffset, width * height * 4);
  const out = PNG.sync.write(png, { colorType: 6 });
  return { png: out, width, height, sha256: createHash('sha256').update(out).digest('hex') };
}
