import { randomBytes } from 'node:crypto';
import type { HttpException } from '@nestjs/common';
import { FOLLOWUP_FILE_MAX_BYTES } from '@ssrs/shared';
import sharp from 'sharp';
import {
  contentTypes,
  docx,
  DOCX,
  macroDocx,
  office,
  pdf,
  relationship,
  XLSX,
  zip,
} from '../../test/support/office-files.js';
import { checkFile, cleanFileName } from './followup-file-check.js';

const check = (bytes: Buffer, kind: 'PHOTO' | 'FILE' = 'FILE', name = 'invented.bin') =>
  checkFile(bytes, name, kind);
const refusal = async (bytes: Buffer, kind: 'PHOTO' | 'FILE' = 'FILE') => {
  try {
    await check(bytes, kind);
  } catch (err) {
    return ((err as HttpException).getResponse() as { code: string }).code;
  }
  return null;
};
const override = (type: string) => `<Override PartName="/m" ContentType="${type}"/>`;
const decode = (png: Buffer) => sharp(png).removeAlpha().raw().toBuffer();
const rels = (data: string) => refusal(docx({ name: 'word/_rels/document.xml.rels', data }));
const picture = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 4, background: { r: 200, g: 20, b: 20, alpha: 1 } } });
const rgb = async (bytes: Buffer, left: number, top: number) => [
  ...(await sharp(bytes)
    .extract({ left, top, width: 1, height: 1 })
    .removeAlpha()
    .raw()
    .toBuffer()),
];

describe('checkFile: images', () => {
  it('writes a photo again as an upright JPEG of at most 1200 px without metadata', async () => {
    // Stored lying down (orientation 6), with a place, a comment and a colour profile.
    const original = await picture(2400, 1000)
      .withExif({
        IFD0: { ImageDescription: 'SECRET-PLACE' },
        IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '11/1 33/1 0/1' },
      })
      .withMetadata({ orientation: 6 })
      .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/">SECRET-XMP</x:xmpmeta>')
      .jpeg()
      .toBuffer();
    expect(original.includes('SECRET-XMP')).toBe(true);
    expect((await sharp(original).metadata()).exif).toBeDefined();

    const { bytes, contentType, name } = await check(original, 'PHOTO', 'me.JPEG');
    expect([contentType, name]).toEqual(['image/jpeg', 'me.jpg']);
    const meta = await sharp(bytes).metadata();
    expect(meta).toMatchObject({ format: 'jpeg', width: 500, height: 1200 });
    expect([meta.exif, meta.icc, meta.xmp, meta.iptc, meta.orientation]).toEqual(
      Array.from({ length: 5 }),
    );
    expect(bytes.includes('SECRET')).toBe(false);
  });

  it('makes a photo of a PNG a JPEG, with white behind it', async () => {
    const png = await sharp({
      create: { width: 20, height: 10, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();
    const { bytes, contentType, name } = await check(png, 'PHOTO', 'me.png');
    expect([contentType, name]).toEqual(['image/jpeg', 'me.jpg']);
    expect(await rgb(bytes, 5, 5)).toEqual([255, 255, 255]);
    // Never made bigger.
    expect(await sharp(bytes).metadata()).toMatchObject({ width: 20, height: 10 });
  });

  it('keeps the format of an image file, at most 6000 px, and drops text and what follows', async () => {
    const png = await picture(7000, 70).png().toBuffer();
    const text = Buffer.from('tEXtComment\0SECRET-TEXT');
    const chunk = Buffer.concat([Buffer.alloc(4), text, Buffer.alloc(4)]);
    chunk.writeUInt32BE(text.length - 4, 0);
    const { crc32 } = await import('node:zlib');
    chunk.writeUInt32BE(crc32(text), chunk.length - 4);
    const dirty = Buffer.concat([
      png.subarray(0, 33),
      chunk,
      png.subarray(33),
      Buffer.from('SECRET-TAIL'),
    ]);
    const { bytes, contentType } = await check(dirty);
    expect(contentType).toBe('image/png');
    expect(await sharp(bytes).metadata()).toMatchObject({ format: 'png', width: 6000, height: 60 });
    expect(bytes.includes('SECRET')).toBe(false);
  });

  it('refuses a damaged image and one with too many pixels', async () => {
    const jpeg = await picture(400, 400).jpeg().toBuffer();
    expect(await refusal(jpeg.subarray(0, jpeg.length / 2), 'PHOTO')).toBe('FILE_INVALID');
    expect(await refusal(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]))).toBe('FILE_INVALID');
    const huge = await picture(9000, 8000).png().toBuffer();
    expect(await refusal(huge)).toBe('FILE_TOO_LARGE');
    // 60 MP: too much memory with transparency (4 bytes a pixel), or with 16 bits a channel.
    const alpha = await picture(10_000, 6_000).png().toBuffer();
    expect(await refusal(alpha)).toBe('FILE_TOO_LARGE');
    const deep = await picture(7_000, 6_000).removeAlpha().toColourspace('rgb16').png().toBuffer();
    expect((await sharp(deep).metadata()).depth).toBe('ushort');
    expect(await refusal(deep)).toBe('FILE_TOO_LARGE');
    // Progressive: held in memory a second time while it is read.
    const progressive = await picture(6_000, 4_500).jpeg({ progressive: true }).toBuffer();
    expect(await refusal(progressive)).toBe('FILE_TOO_LARGE');
  }, 60_000);

  it('accepts a 50 MP photo of a phone', async () => {
    const phone = await picture(8_160, 6_144).jpeg().toBuffer();
    const { bytes } = await check(phone, 'PHOTO');
    expect(await sharp(bytes).metadata()).toMatchObject({ width: 1200, height: 904 });
  }, 60_000);

  it('keeps the palette of a PNG, so it stays small and looks the same', async () => {
    const raw = Buffer.from(Array.from({ length: 300 * 300 }, (_, i) => (i * 7919) % 11));
    const pixels = Buffer.from([...raw].flatMap((v) => [v * 20, 255 - v * 20, v]));
    const original = await sharp(pixels, { raw: { width: 300, height: 300, channels: 3 } })
      .png({ palette: true })
      .toBuffer();
    const { bytes } = await check(original);
    expect((await sharp(bytes).metadata()).isPalette).toBe(true);
    expect(bytes.length).toBeLessThan(original.length * 1.1);
    expect((await decode(bytes)).equals(await decode(original))).toBe(true);
  });

  it('says when an image is too large only after processing', async () => {
    const noise = randomBytes(2_200 * 2_200 * 3);
    const rewritten = vi.spyOn(sharp.prototype as { toBuffer(): Promise<Buffer> }, 'toBuffer');
    const small = await sharp(noise, { raw: { width: 2_200, height: 2_200, channels: 3 } })
      .jpeg()
      .toBuffer();
    rewritten.mockResolvedValueOnce(Buffer.alloc(FOLLOWUP_FILE_MAX_BYTES + 1));
    await expect(check(small)).rejects.toMatchObject({
      status: 413,
      response: {
        code: 'FILE_TOO_LARGE',
        message: expect.stringMatching(/after processing.*JPEG/),
      },
    });
    rewritten.mockRestore();
  });
});

describe('checkFile: types', () => {
  it('knows PDF, Word and Excel by their content', async () => {
    const cases = [
      [pdf(), 'application/pdf', 'invented.pdf'],
      [office(DOCX), DOCX, 'invented.docx'],
      [office(XLSX), XLSX, 'invented.xlsx'],
      [zip([contentTypes(`${DOCX}.main+xml`)], { comment: 'x' }), DOCX, 'invented.docx'],
    ] as const;
    for (const [bytes, contentType, name] of cases) {
      const file = await check(bytes, 'FILE', 'invented.exe');
      expect(file).toEqual({ bytes, contentType, name });
    }
  });

  it('refuses everything else, whatever its name', async () => {
    const cases = {
      text: Buffer.from('hello'),
      empty: Buffer.alloc(0),
      svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      'PDF later in the file': Buffer.from('x%PDF-1.4'),
      // Old .doc and .xls, and Office files with a password.
      'compound file': Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      'plain ZIP': zip([{ name: 'a.txt', data: 'x' }]),
      PowerPoint: office(
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ),
      'Word template': office(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
      ),
    };
    for (const [what, bytes] of Object.entries(cases)) {
      expect([what, await refusal(bytes)]).toEqual([what, 'FILE_TYPE_NOT_ALLOWED']);
    }
    expect(await refusal(pdf(), 'PHOTO')).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(await refusal(docx(), 'PHOTO')).toBe('FILE_TYPE_NOT_ALLOWED');
  });

  it('refuses more than 10 MB', async () => {
    const big = Buffer.alloc(FOLLOWUP_FILE_MAX_BYTES + 1);
    pdf().copy(big);
    expect(await refusal(big)).toBe('FILE_TOO_LARGE');
    expect(await refusal(big.subarray(1).fill('%PDF-', 0, 5))).toBeNull();
  });
});

describe('checkFile: Office files', () => {
  it('refuses macros and templates from elsewhere', async () => {
    const cases = {
      'macro project': macroDocx(),
      'other case and separator': docx({ name: 'word\\VBAPROJECT.BIN', data: 'x' }),
      'macro type': zip([
        contentTypes('application/vnd.ms-word.document.macroEnabled.main+xml'),
        { name: 'main.xml', data: '<x/>' },
      ]),
      'macro type beside the plain one': zip([
        contentTypes(`${DOCX}.main+xml`, override('application/vnd.ms-office.vbaProject')),
      ]),
      'Excel 4 macro sheet': zip([
        contentTypes(`${XLSX}.main+xml`, override('application/vnd.ms-excel.macrosheet+xml')),
      ]),
      'macro type in character references': zip([
        contentTypes(
          `${DOCX}.main+xml`,
          override('application/vnd.ms-word.document.macro&#x45;nabled.12'),
        ),
      ]),
      'external template': docx(relationship('attachedTemplate', 'External')),
      'external template in character references': docx(
        relationship('attached&#84;emplate', 'Extern&#x61;l'),
      ),
    };
    for (const [what, bytes] of Object.entries(cases)) {
      expect([what, await refusal(bytes)]).toEqual([what, 'FILE_HAS_MACROS']);
    }
  });

  it.each([
    ['hyperlink', 'https://example.org/x'],
    ['image', 'https://example.org/x.png'],
    ['video', 'https://example.org/x.mp4'],
    ['externalLinkPath', 'file:///C:\\marks\\other.xlsx'],
    ['xlExternalLinkPath/xlPathMissing', 'other.xlsx'],
    ['externalLinkLongPath', 'file:///C:\\marks\\other.xlsx'],
    ['attachedTemplate', 'file:///C:\\Users\\x\\Templates\\School%20letter.dotx'],
    ['attachedTemplate', 'file:///S:/Templates/letter.dotx'],
    ['attachedTemplate', 'C:\\Templates\\letter.dotx'],
    ['attachedTemplate', 'Normal.dotm'],
    ['attachedTemplate', '..\\Templates\\letter.dotx'],
  ])('allows an external %s to %s', async (type, target) => {
    expect(await refusal(docx(relationship(type, 'External', target)))).toBeNull();
  });

  it.each([
    ['attachedTemplate', 'http://example.org/x.dotm'],
    ['attachedTemplate', 'file://server/share/x.dotm'],
    ['attachedTemplate', 'file:////server/share/x.dotm'],
    ['attachedTemplate', 'file:///\\\\server\\share\\x.dotm'],
    ['attachedTemplate', '\\\\server\\share\\x.dotm'],
    ['attachedTemplate', '//server/share/x.dotm'],
    ['attachedTemplate', '\\\\?\\UNC\\server\\x.dotm'],
    ['attachedTemplate', '%5C%5Cserver%5Cx.dotm'],
    ['attachedTemplate', '%255C%255Cserver'],
    ['attachedTemplate', 'file:///%E0%A4%A'],
    ['attachedTemplate', 'http&#58;//example.org/x.dotm'],
    ['attachedTemplate', ''],
    ['oleObject', 'https://example.org/x'],
    ['frame', 'https://example.org/x'],
    ['subDocument', 'file:///C:/x.docx'],
    ['somethingNew', 'x'],
    ['xlExternalLinkPath/xlStartup', 'x.xlam'],
    ['xlExternalLinkPath/xlAlternateStartup', 'x.xlam'],
    ['xlExternalLinkPath/xlLibrary', 'x.xlam'],
    ['', 'x'],
  ])('refuses an external %s to %s', async (type, target) => {
    expect(await refusal(docx(relationship(type, 'External', target)))).toBe('FILE_HAS_MACROS');
  });

  it('reads relationships however they are written', async () => {
    const type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    expect(
      await rels(
        `<Relationships><Relationship Type="${type}/oleObject" Target="a.bin"/></Relationships>`,
      ),
    ).toBeNull();
    expect(
      await rels(
        `<Relationships><Relationship Type="${type}/hyperlink" Target="https://example.org/?a=1&amp;b=&gt;" TargetMode="External"></Relationship></Relationships>`,
      ),
    ).toBeNull();
    const refused = [
      `<Relationship Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="x.bin"/>`,
      `<r:Relationship\n Target='>' TargetMode='External' Type='${type}/frame' />`,
      `<Relationship x:TargetMode="Internal" TargetMode="External" Type="${type}/frame"/>`,
      `<Relationship Type="${type}/attachedTemplate" Target="https://example.org/x"/>`,
      `<Relationship Type="${type}/fra&#109;e" TargetMode="Extern&#x61;l"/>`,
    ];
    for (const xml of refused) expect([xml, await rels(xml)]).toEqual([xml, 'FILE_HAS_MACROS']);
    // One that hides in the quotes of a comment.
    const hidden = `<!-- <Relationship a=" --><Relationship TargetMode="External" Type="${type}/frame"/>`;
    expect(await rels(hidden)).toBe('FILE_INVALID');
  });

  it('refuses a ZIP that is damaged, ambiguous or a bomb', async () => {
    const types = contentTypes(`${DOCX}.main+xml`);
    const good = docx();
    const utf16 = Buffer.from(
      `\ufeff${String(relationship('attachedTemplate', 'External').data)}`,
      'utf16le',
    );
    const cases = {
      cut: good.subarray(0, good.length - 30),
      'wrong count': zip([types], { count: 2 }),
      'two lists of types': zip([types, types]),
      'names that disagree': zip([{ ...types, localName: '[Content_Types].xmx' }]),
      encrypted: zip([{ ...types, encrypted: true }]),
      'types too big': zip([contentTypes(`${DOCX}.main+xml`, ' '.repeat(2 * 1024 * 1024))]),
      'relationships too big together': docx(
        ...Array.from({ length: 12 }, (_, i) => ({
          name: `word/_rels/${i}.rels`,
          data: ' '.repeat(1_000_000),
        })),
      ),
      'relationships in UTF-16': docx({ name: 'word/_rels/settings.xml.rels', data: utf16 }),
      'relationships in UTF-7': docx({
        name: 'word/_rels/settings.xml.rels',
        data: '<?xml version="1.0" encoding="UTF-7"?><Relationships/>',
      }),
      'relationships with a DTD': docx({
        name: 'word/_rels/settings.xml.rels',
        data: '<!DOCTYPE x [<!ENTITY e "External">]><Relationships/>',
      }),
    };
    for (const [what, bytes] of Object.entries(cases)) {
      expect([what, await refusal(bytes)]).toEqual([what, 'FILE_INVALID']);
    }
  });

  it('never inflates the other parts', async () => {
    const bomb = docx({ name: 'word/media/image1.png', data: Buffer.alloc(200 * 1024 * 1024) });
    expect(bomb.length).toBeLessThan(FOLLOWUP_FILE_MAX_BYTES);
    const before = process.memoryUsage().arrayBuffers;
    expect(await refusal(bomb)).toBeNull();
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(20 * 1024 * 1024);
  }, 30_000);
});

describe('cleanFileName', () => {
  it.each([
    ['report.docx', 'docx', 'report.docx'],
    ['C:\\Users\\x\\my report.PDF', 'pdf', 'my report.pdf'],
    ['../../etc/passwd', 'pdf', 'passwd.pdf'],
    ['invoice.pdf.exe', 'pdf', 'invoice.pdf'],
    ['plan v1.2', 'pdf', 'plan v1.2.pdf'],
    ['a\u202egnp.exe', 'png', 'agnp.png'],
    ['line\r\nbreak\u0000.pdf', 'pdf', 'linebreak.pdf'],
    ['លិខិតអញ្ជើញ.docx', 'docx', 'លិខិតអញ្ជើញ.docx'],
    ['cafe\u0301.pdf', 'pdf', 'caf\u00e9.pdf'],
    ['\ud800.pdf', 'pdf', 'file.pdf'],
    ['', 'pdf', 'file.pdf'],
    ['...', 'pdf', 'file.pdf'],
    ['.pdf', 'pdf', 'file.pdf'],
  ])('%j as %s is %j', (original, extension, expected) => {
    expect(cleanFileName(original, extension)).toBe(expected);
  });

  it('keeps at most 200 characters, never half of one', () => {
    expect(cleanFileName(`${'a'.repeat(300)}.pdf`, 'pdf')).toBe(`${'a'.repeat(196)}.pdf`);
    const emoji = cleanFileName(`a${'😀'.repeat(200)}`, 'pdf');
    expect(emoji.length).toBeLessThanOrEqual(200);
    expect(encodeURIComponent(emoji)).toContain('.pdf');
  });
});
