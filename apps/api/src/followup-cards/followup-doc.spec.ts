import { HttpException } from '@nestjs/common';
import { FOLLOWUP_DOC_LIMITS, FOLLOWUP_REASON_DOC_LIMITS, type FollowupDoc } from '@ssrs/shared';
import { followupPlainText } from '@ssrs/sync';
import { docOf, parseFollowupDoc } from './followup-doc.js';

const text = (value: string, marks?: unknown[]) => ({
  type: 'text',
  text: value,
  ...(marks && { marks }),
});
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const doc = (...content: unknown[]) => ({ type: 'doc', content });
const item = (...content: unknown[]) => ({ type: 'listItem', content });
const ul = (...content: unknown[]) => ({ type: 'bulletList', content });
const linked = (href: unknown) => doc(p(text('x', [{ type: 'link', attrs: { href } }])));
const marked = (...marks: unknown[]) => doc(p(text('x', marks)));
/** Lists inside each other. */
const nested = (depth: number) => {
  let block: unknown = p(text('deep'));
  for (let i = 0; i < depth; i++) {
    block = ul(i === 0 ? item(block) : item({ type: 'paragraph' }, block));
  }
  return doc(block);
};
/** The answer to a refused document; null when it is allowed. */
const refusal = (input: unknown): { code: string } | null => {
  try {
    parseFollowupDoc(input);
    return null;
  } catch (err) {
    if (!(err instanceof HttpException)) throw err;
    return err.getResponse() as { code: string };
  }
};
const codeOf = (input: unknown) => refusal(input)?.code ?? null;
const plain = (input: unknown) => followupPlainText(parseFollowupDoc(input));
const parseReason = (input: unknown) => parseFollowupDoc(input, FOLLOWUP_REASON_DOC_LIMITS);
const REFUSED = 'COMMENT_FORMAT_NOT_ALLOWED';

/** Every node and mark of the contract. */
const FULL = doc(
  { type: 'heading', attrs: { level: 1 }, content: [text('Plan')] },
  p(
    text('all', [
      { type: 'bold' },
      { type: 'italic' },
      { type: 'underline' },
      { type: 'strike' },
      { type: 'highlight' },
      { type: 'textColor', attrs: { color: 'red' } },
      { type: 'link', attrs: { href: 'https://example.org/a?b=c#d' } },
    ]),
    { type: 'hardBreak' },
    text('ខ្មែរ 😀'),
  ),
  { type: 'paragraph' },
  ul(item(p(text('one')), p(text('more'))), item(p(text('two')), ul(item(p(text('in')))))),
  {
    type: 'orderedList',
    attrs: { start: 9 },
    content: [item(p(text('nine'))), item(p(text('ten')))],
  },
);

describe('parseFollowupDoc', () => {
  it('keeps every node and mark of the contract, as new objects', () => {
    const checked = parseFollowupDoc(FULL);
    expect(checked).toEqual(FULL);
    expect(checked).not.toBe(FULL);
    expect(checked.content[0]).not.toBe(FULL.content[0]);
  });

  it('writes the same document the same way, whatever the order of its keys', () => {
    const turned = {
      content: [{ content: [{ text: 'a', type: 'text' }], type: 'paragraph' }],
      type: 'doc',
    };
    expect(JSON.stringify(parseFollowupDoc(turned))).toBe(
      JSON.stringify(parseFollowupDoc(doc(p(text('a'))))),
    );
    expect(parseFollowupDoc(doc(p(), p(text('a', []))))).toEqual(
      doc({ type: 'paragraph' }, p(text('a'))),
    );
  });

  it.each([
    'http://example.org',
    'HTTPS://example.org/x',
    'https://example.org/ខ្មែរ',
    'mailto:someone@example.org',
  ])('allows the link %s', (href) => expect(codeOf(linked(href))).toBeNull());

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\nscript:alert(1)',
    ' https://example.org',
    'https://example.org/a b',
    'https://example.org/\u0001',
    'https://example.org/\u202Egpj',
    'https://example.org/\ud83d',
    'data:text/html,x',
    'vbscript:x',
    'file:///c:/x',
    'ftp://example.org',
    '//example.org',
    '/admin/users',
    'example.org',
    'https:example.org',
    'https://',
    'https:///x',
    'mailto:',
    '',
    `https://example.org/${'a'.repeat(FOLLOWUP_DOC_LIMITS.href)}`,
    5,
    null,
    undefined,
  ])('refuses the link %j', (href) => expect(codeOf(linked(href))).toBe(REFUSED));

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['an array', [doc(p(text('x')))]],
    ['no content', { type: 'doc' }],
    ['content that is no list', { type: 'doc', content: {} }],
    ['another root', { type: 'paragraph', content: [] }],
    ['a key on the document', { ...doc(p(text('x'))), version: 1 }],
    ['an unknown node', doc({ type: 'image', attrs: { src: 'https://example.org/x.png' } })],
    ['a code block', doc({ type: 'codeBlock', content: [text('x')] })],
    ['a node named like an inherited key', doc({ type: 'constructor' })],
    ['an own __proto__ key', JSON.parse('{"type":"doc","content":[],"__proto__":{}}')],
    ['a type list', doc({ type: ['paragraph'] })],
    ['a null block', doc(null)],
    ['text outside a paragraph', doc(text('x'))],
    ['a block inside a paragraph', doc(p(p(text('x'))))],
    ['attributes on a paragraph', doc({ type: 'paragraph', attrs: {} })],
    ['paragraph content that is no list', doc({ type: 'paragraph', content: 'x' })],
    ['heading level 4', doc({ type: 'heading', attrs: { level: 4 } })],
    ['heading level "1"', doc({ type: 'heading', attrs: { level: '1' } })],
    ['a heading without a level', doc({ type: 'heading' })],
    ['a heading with another attribute', doc({ type: 'heading', attrs: { level: 1, id: 'x' } })],
    ['an empty text', doc(p(text('')))],
    ['a text that is no string', doc(p({ type: 'text', text: 1 }))],
    ['a NUL', doc(p(text('a\u0000b')))],
    ['half of a surrogate pair', doc(p(text('a\ud83d')))],
    ['a key on a text', doc(p({ ...text('x'), style: 'x' }))],
    ['a key on a break', doc(p({ type: 'hardBreak', marks: [] }))],
    ['an empty list', doc(ul())],
    ['a list with a paragraph', doc(ul(p(text('x'))))],
    ['an empty list item', doc(ul(item()))],
    ['a list item that starts with a list', doc(ul(item(ul(item(p(text('x')))))))],
    [
      'a heading in a list item',
      doc(ul(item(p(text('x')), { type: 'heading', attrs: { level: 1 } }))),
    ],
    ['a start on a bullet list', doc({ ...ul(item(p())), attrs: { start: 1 } })],
    ...[-1, 1.5, '1', null, 1e10].map((start): [string, unknown] => [
      `an ordered list from ${JSON.stringify(start)}`,
      doc({ type: 'orderedList', attrs: { start }, content: [item(p())] }),
    ]),
    [
      'an ordered list with a type',
      doc({ type: 'orderedList', attrs: { start: 1, type: 'a' }, content: [item(p())] }),
    ],
    ['an unknown mark', marked({ type: 'code' })],
    ['marks that are no list', doc(p({ type: 'text', text: 'x', marks: {} }))],
    ['an attribute on bold', marked({ type: 'bold', attrs: {} })],
    ['the same mark twice', marked({ type: 'bold' }, { type: 'bold' })],
    [
      'two colours',
      marked(
        { type: 'textColor', attrs: { color: 'red' } },
        { type: 'textColor', attrs: { color: 'blue' } },
      ),
    ],
    ['a colour value', marked({ type: 'textColor', attrs: { color: '#ff0000' } })],
    [
      'a colour named like an inherited key',
      marked({ type: 'textColor', attrs: { color: 'toString' } }),
    ],
    [
      'a link target',
      marked({ type: 'link', attrs: { href: 'https://example.org', target: '_blank' } }),
    ],
  ])('refuses %s', (_, input) => expect(codeOf(input)).toBe(REFUSED));

  it('does not read inherited values', () => {
    const inherited: unknown = Object.create(doc(p(text('x'))));
    expect(codeOf(inherited)).toBe(REFUSED);
    const mark: unknown = Object.create({ type: 'bold' });
    expect(codeOf(marked(mark))).toBe(REFUSED);
    const withMarks = Object.assign(Object.create({ marks: [{ type: 'code' }] }), text('x'));
    expect(parseFollowupDoc(doc(p(withMarks)))).toEqual(doc(p(text('x'))));
  });

  it('never quotes the comment in the refusal', () => {
    expect(JSON.stringify(refusal(linked('javascript:Zq-text')))).not.toContain('Zq-text');
  });

  it('allows lists up to the depth limit, and refuses very deep input without recursion', () => {
    expect(codeOf(nested(FOLLOWUP_DOC_LIMITS.listDepth))).toBeNull();
    expect(codeOf(nested(FOLLOWUP_DOC_LIMITS.listDepth + 1))).toBe(REFUSED);
    expect(codeOf(nested(100_000))).toBe(REFUSED);
  });

  it('counts nodes and marks together', () => {
    const { nodes } = FOLLOWUP_DOC_LIMITS;
    const bold = text('a', [{ type: 'bold' }]);
    // One paragraph, then a text and a mark each.
    const half = Math.floor((nodes - 1) / 2);
    expect(codeOf(doc(p(...Array.from({ length: half }, () => bold))))).toBeNull();
    expect(codeOf(doc(p(...Array.from({ length: half + 1 }, () => bold))))).toBe(REFUSED);
  });

  it('counts the size in bytes', () => {
    const empty = Buffer.byteLength(JSON.stringify(doc(p(text('')))));
    const room = FOLLOWUP_DOC_LIMITS.bytes - empty;
    expect(codeOf(doc(p(text('a'.repeat(room)))))).toBeNull();
    expect(codeOf(doc(p(text('a'.repeat(room + 1)))))).toBe(REFUSED);
    expect(codeOf(doc(p(text('ក'.repeat(room / 3 + 1)))))).toBe(REFUSED);
  });

  it('takes smaller limits for a reason', () => {
    const { nodes, bytes } = FOLLOWUP_REASON_DOC_LIMITS;
    const texts = (n: number) => doc(p(...Array.from({ length: n }, () => text('a'))));
    expect(parseReason(texts(nodes - 1))).toEqual(texts(nodes - 1));
    expect(() => parseReason(texts(nodes))).toThrow('Only headings');
    expect(codeOf(texts(nodes))).toBeNull();
    const large = doc(p(text('a'.repeat(bytes))));
    expect(() => parseReason(large)).toThrow('Only headings');
    expect(codeOf(large)).toBeNull();
  });

  it('takes a body with the document only', () => {
    const input = doc(p(text('x')));
    expect(docOf({ doc: input })).toBe(input);
    for (const body of [{}, { body: 'x' }, { doc: input, body: 'x' }, [], null, undefined]) {
      expect(() => docOf(body)).toThrow('Only headings');
    }
  });
});

describe('followupPlainText', () => {
  it('gives one line per block and marks list items', () => {
    expect(plain(FULL)).toBe(
      'Plan\nall\nខ្មែរ 😀\n\n- one\n  more\n- two\n  - in\n9. nine\n10. ten',
    );
  });

  it('is trimmed, and empty without any text', () => {
    expect(plain(doc(p(), p(text('  a ')), p()))).toBe('a');
    const empty: FollowupDoc[] = [
      parseFollowupDoc(doc()),
      parseFollowupDoc(doc(p(text(' ')), p({ type: 'hardBreak' }))),
      parseFollowupDoc(doc(ul(item(p()), item(p(text(' ')))))),
    ];
    for (const input of empty) expect(followupPlainText(input)).toBe('');
  });
});
