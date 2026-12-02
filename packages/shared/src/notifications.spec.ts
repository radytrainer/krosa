import {
  HIDE_NOTICE_MIN_INTERVAL_MS,
  LINK_CODE_ALPHABET,
  NOTICE_MIN_INTERVAL_MS,
  NOTIFY_JOB_ATTEMPTS,
  TELEGRAM_MESSAGE_MAX,
  escapeTelegramHtml,
  isLinkCodeShape,
  noticeProgramLabel,
  normalizeLinkCode,
  notifyJobOptions,
  renderNotice,
  type NoticeInput,
  type NoticeTermProgram,
} from './notifications.js';

const url = 'https://scores.example.edu/student/results';
const link = `<a href="${url}">View your results</a>`;

function termInput(kind: NoticeInput['kind'], programs: NoticeTermProgram[]): NoticeInput {
  return {
    kind,
    generationName: 'Generation 2026',
    term: { number: 2, name: 'Term 2', programs },
    resultsUrl: url,
  };
}

const p = (code: string, classes: string[], name = code): NoticeTermProgram => ({
  code,
  name,
  classes,
});

/** Only b, i and a tags, each opened and closed in order. */
function expectBalancedTags(html: string): void {
  const stack: string[] = [];
  const problems: string[] = [];
  for (const m of html.matchAll(/<(\/?)([a-z]+)(?:\s[^>]*)?>/g)) {
    const [, closing, tag = ''] = m;
    if (!['b', 'i', 'a'].includes(tag)) problems.push(`tag ${tag}`);
    if (!closing) stack.push(tag);
    else if (stack.pop() !== tag) problems.push(`unbalanced ${tag}`);
  }
  expect(problems).toEqual([]);
  expect(stack).toEqual([]);
}

describe('renderNotice', () => {
  const programs = [
    p('GENERAL', ['B', 'A'], 'General'),
    p('WEP', ['A', 'B', 'C'], 'Work Experience Program'),
    p('SNAC', ['D'], 'Software and Network'),
  ];

  it('renders the release notice exactly (plan §5)', () => {
    expect(renderNotice(termInput('TERM_RELEASED', programs))).toBe(
      [
        '<b>Generation 2026</b>',
        '<b>Term 2 results are now available.</b>',
        '<i>Term 2 · Classes A, B · General</i>',
        '<i>Term 2 · Class D · SNAC</i>',
        '<i>Term 2 · Classes A, B, C · WEP</i>',
        link,
      ].join('\n'),
    );
  });

  it('renders the update notice', () => {
    expect(renderNotice(termInput('TERM_UPDATED', [p('WEP', ['A'])]))).toBe(
      [
        '<b>Generation 2026</b>',
        '<b>Term 2 results have been updated.</b>',
        '<i>Term 2 · Class A · WEP</i>',
        link,
      ].join('\n'),
    );
  });

  it('renders the hide notice without a link or programs', () => {
    expect(renderNotice(termInput('TERM_HIDDEN', programs))).toBe(
      [
        '<b>Generation 2026</b>',
        '<b>Term 2 results are temporarily unavailable.</b>',
        '<i>We are reviewing them and will let you know when they are back.</i>',
      ].join('\n'),
    );
  });

  it('renders the test message', () => {
    const text = renderNotice({ kind: 'TEST', generationName: 'Generation 2026', resultsUrl: url });
    expect(text).toBe(
      '<b>Generation 2026</b>\nTest message. Results notices for this generation will be posted here.',
    );
  });

  it('never names the product', () => {
    for (const kind of ['TERM_RELEASED', 'TERM_UPDATED', 'TERM_HIDDEN', 'TEST'] as const) {
      expect(renderNotice(termInput(kind, programs))).not.toMatch(/krosa/i);
    }
  });

  it('shows a program without classes as "Term N · Label"', () => {
    const text = renderNotice(termInput('TERM_RELEASED', [p('GENERAL', [], 'General')]));
    expect(text.split('\n')[2]).toBe('<i>Term 2 · General</i>');
  });

  it('labels a program by name only when it matches the code ignoring case', () => {
    expect(noticeProgramLabel({ code: 'GENERAL', name: 'General' })).toBe('General');
    expect(noticeProgramLabel({ code: 'WEP', name: 'wep' })).toBe('wep');
    expect(noticeProgramLabel({ code: 'SNAC', name: 'Software and Network' })).toBe('SNAC');
    expect(noticeProgramLabel({ code: 'WEP', name: '' })).toBe('WEP');
  });

  it('sorts programs by label and classes by name, naturally, without duplicates', () => {
    const text = renderNotice(
      termInput('TERM_RELEASED', [p('WEP', ['C', 'A', 'B', 'A']), p('SNAC', ['D10', 'D2'])]),
    );
    expect(text.split('\n').slice(2, 4)).toEqual([
      '<i>Term 2 · Classes D2, D10 · SNAC</i>',
      '<i>Term 2 · Classes A, B, C · WEP</i>',
    ]);
  });

  it("does not reorder the caller's arrays", () => {
    const input = [p('WEP', ['B', 'A']), p('SNAC', ['D'])];
    renderNotice(termInput('TERM_RELEASED', input));
    expect(input.map((x) => x.code)).toEqual(['WEP', 'SNAC']);
    expect(input[0]?.classes).toEqual(['B', 'A']);
  });

  it('keeps every value on one line (no injected lines)', () => {
    const text = renderNotice({
      kind: 'TERM_RELEASED',
      generationName: 'Generation\n2026\r\nextra',
      term: { number: 2, name: 'Term 2', programs: [p('WEP\nX', ['A\nB'])] },
      resultsUrl: url,
    });
    expect(text.split('\n')).toEqual([
      '<b>Generation 2026 extra</b>',
      '<b>Term 2 results are now available.</b>',
      '<i>Term 2 · Class A B · WEP X</i>',
      link,
    ]);
  });

  it('escapes every stored value for Telegram HTML', () => {
    const text = renderNotice({
      kind: 'TERM_RELEASED',
      generationName: `Gen <b>"2026" & 'x'</b>`,
      term: { number: 2, name: 'Term 2', programs: [p('W<i>', ['A&B', '"C"'])] },
      resultsUrl: 'https://x.example/student/results?a=1&b="2"',
    });
    expect(text.split('\n')[0]).toBe(
      `<b>Gen &lt;b&gt;&quot;2026&quot; &amp; 'x'&lt;/b&gt;</b>`,
    );
    expect(text).toContain('<i>Term 2 · Classes &quot;C&quot;, A&amp;B · W&lt;i&gt;</i>');
    expect(text).toContain(
      '<a href="https://x.example/student/results?a=1&amp;b=&quot;2&quot;">View your results</a>',
    );
    expectBalancedTags(text);
    for (const kind of ['TERM_HIDDEN', 'TEST'] as const) {
      const other = renderNotice({ ...termInput(kind, []), generationName: `<b>"x"</b> &` });
      expect(other.split('\n')[0]).toBe('<b>&lt;b&gt;&quot;x&quot;&lt;/b&gt; &amp;</b>');
      expectBalancedTags(other);
    }
  });

  it('caps long values with "…"', () => {
    const text = renderNotice(termInput('TERM_RELEASED', [p('W'.repeat(500), ['C'.repeat(500)])]));
    const line = text.split('\n')[2]!;
    expect(line).toBe(`<i>Term 2 · Class ${'C'.repeat(119)}… · ${'W'.repeat(119)}…</i>`);
    const long = renderNotice({ ...termInput('TEST', []), generationName: 'G'.repeat(500) });
    expect(long.split('\n')[0]).toBe(`<b>${'G'.repeat(119)}…</b>`);
  });

  it('stays one message of at most 4096 characters with ~200 programs × 30 classes', () => {
    const many = Array.from({ length: 200 }, (_, i) =>
      p(
        `P<&>${i}`,
        Array.from({ length: 30 }, (__, j) => `Class & "${j}" ${'x'.repeat(40)}`),
      ),
    );
    const text = renderNotice({
      ...termInput('TERM_RELEASED', many),
      generationName: `"&<>`.repeat(100),
    });
    expect(text.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX);
    const lines = text.split('\n');
    expect(lines.at(-1)).toBe(link);
    expect(lines.at(-2)).toMatch(/^<i>…and \d+ more<\/i>$/);
    const shown = lines.filter((l) => l.startsWith('<i>Term 2 · ')).length;
    expect(shown).toBeGreaterThan(0);
    expect(shown + Number(/and (\d+) more/.exec(lines.at(-2)!)?.[1])).toBe(200);
    expectBalancedTags(text);
  });

  it('needs a term for term notices', () => {
    for (const kind of ['TERM_UPDATED', 'TERM_HIDDEN'] as const) {
      expect(() =>
        renderNotice({ kind, generationName: 'Generation 2026', resultsUrl: url }),
      ).toThrow(/needs a term/);
    }
  });
});

describe('escapeTelegramHtml', () => {
  it('escapes &, <, > and "', () => {
    expect(escapeTelegramHtml(`a & <b> "c" 'd'`)).toBe(`a &amp; &lt;b&gt; &quot;c&quot; 'd'`);
  });
});

describe('normalizeLinkCode', () => {
  it('trims, uppercases and strips spaces and dashes', () => {
    expect(normalizeLinkCode('  abcd-efgh 23 ')).toBe('ABCDEFGH23');
    expect(normalizeLinkCode('ab\tcd–ef')).toBe('ABCDEF');
    expect(normalizeLinkCode('ABCDEFGH23')).toBe('ABCDEFGH23');
  });

  it('checks the code shape', () => {
    expect(isLinkCodeShape('abcd-efgh-23')).toBe(true);
    expect(isLinkCodeShape('ABCDEFGH2')).toBe(false); // too short
    expect(isLinkCodeShape('ABCDEFGH20')).toBe(false); // 0 is not in the alphabet
    expect(isLinkCodeShape('ABCDEFGHIO')).toBe(false);
  });

  it('uses an unambiguous alphabet', () => {
    for (const ch of '01IO') expect(LINK_CODE_ALPHABET).not.toContain(ch);
    expect(new Set(LINK_CODE_ALPHABET).size).toBe(LINK_CODE_ALPHABET.length);
  });
});

describe('notice guards', () => {
  it('limits hide notices to one per 10 minutes, apart from the hourly release guard', () => {
    expect(HIDE_NOTICE_MIN_INTERVAL_MS).toBe(10 * 60_000);
    expect(NOTICE_MIN_INTERVAL_MS).toBe(60 * 60_000);
  });
});

describe('notifyJobOptions', () => {
  it('uses the notification id as the job id, with exponential retries', () => {
    expect(notifyJobOptions('n-1')).toMatchObject({
      jobId: 'n-1',
      attempts: NOTIFY_JOB_ATTEMPTS,
      backoff: { type: 'exponential', delay: 30_000 },
    });
  });
});
