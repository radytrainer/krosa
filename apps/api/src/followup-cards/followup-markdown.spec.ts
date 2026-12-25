import { isAllowedMarkdown } from './followup-markdown.js';

const fill = (unit: string) => unit.repeat(Math.ceil(10_000 / unit.length)).slice(0, 10_000);

describe('isAllowedMarkdown', () => {
  it.each([
    'Plain text\nwith a line break  \nand a hard one',
    '**bold**, _italic_ and ***both***',
    '- one\n- two\n  1. nested',
    '[site](https://example.org "title"), [http](HTTP://example.org), <mailto:a@example.org>',
    'សិស្ស **សាកល្បង**',
    // Switched off, so ordinary text.
    '# not a heading',
    '> not a quote',
    '<script>alert(1)</script> <img src=x onerror=alert(1)>',
    '`code`\n\n```\nfence\n```\n\n    indented',
    '---',
    '- - - -',
    `Text ${'- '.repeat(20)}and more`,
    'Marks: 12. 14. 9. 15. 11. 8. 17. 13. 10. 16. 12. 14. 9.',
    '[a]: javascript:alert(1)\n\n[a]',
  ])('allows %j', (body) => expect(isAllowedMarkdown(body)).toBe(true));

  it.each([
    '[x](javascript:alert(1))',
    '[x](JaVaScRiPt:alert(1))',
    '[x](java&#10;script:alert(1))',
    '[x](&#x6A;avascript:alert(1))',
    '<javascript:alert(1)>',
    '[x](data:text/html,hi)',
    '[x](file:///etc/passwd)',
    '![x](data:image/png;base64,AA)',
    '- **[x](vbscript:x)**',
    '[x](/admin/users)',
    '[x](//example.org)',
    '[x](#top)',
    '[x]()',
  ])('refuses the link in %j', (body) => expect(isAllowedMarkdown(body)).toBe(false));

  it.each([
    ['list markers', fill('* ')],
    ['numbered markers', fill('1. ')],
    ['emphasis marks', fill('*a_')],
    ['deep emphasis', `${'*'.repeat(499)}a${'*'.repeat(499)}`],
    ['open link titles', fill('[](b (')],
    ['brackets', '['.repeat(5000) + ']'.repeat(5000)],
    ['images', fill('![](')],
    ['emphasis and links', fill('*a [b](c) _')],
    ['lines in a deep list', `${'- '.repeat(10)}a\n${fill('a\n')}`],
    ['list items', fill('- a\n')],
  ])('refuses a flood of %s quickly', (_name, body) => {
    const start = performance.now();
    expect(isAllowedMarkdown(body)).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  // Just inside the limits, or of marks that are cheap: allowed or not, it must not take long.
  it.each([
    ['open link titles', '[](b ('.repeat(100) + '*a_'.repeat(500) + 'a'.repeat(7900)],
    ['titles over lines', '[](b (\n'.repeat(100) + `${'a'.repeat(20)}\n`.repeat(390)],
    ['ten markers a line', `${'- '.repeat(10)}\n`.repeat(476)],
    ['lines in a deep list', `${'- '.repeat(10)}a\n${'a\n'.repeat(490)}`],
    ['tags', fill('<a ')],
    ['ampersands', fill('&')],
    ['backslashes', fill('\\')],
  ])('checks a flood of %s in time', (_name, body) => {
    const start = performance.now();
    isAllowedMarkdown(body);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
