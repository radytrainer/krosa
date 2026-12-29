import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FOLLOWUP_COMMENT_MAX,
  FOLLOWUP_DOC_LIMITS,
  FOLLOWUP_REASON_DOC_LIMITS,
  FOLLOWUP_REASON_MAX,
  type FollowupBlock,
  type FollowupCardEvent,
  type FollowupComment,
  type FollowupDoc,
} from '@ssrs/shared';
import { Editor, getSchema } from '@tiptap/react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  cleanDoc,
  docProblem,
  docText,
  isAllowedHref,
  plainDoc,
  typedHref,
} from '@/components/followup/comment-doc';
import { CommentDoc } from '@/components/followup/comment-doc-view';
import { clearSent, COMMENT_EXTENSIONS } from '@/components/followup/editor-extensions';
import { markdownToDoc } from '@/components/followup/markdown-doc';
import { thread } from '@/components/followup/thread';

const text = (value: string, ...marks: object[]) =>
  marks.length ? { type: 'text', text: value, marks } : { type: 'text', text: value };
const p = (...content: object[]) => ({ type: 'paragraph', content }) as FollowupBlock;
const item = (...content: object[]) => ({ type: 'listItem', content });
const doc = (...content: object[]) => ({ type: 'doc', content }) as FollowupDoc;
const html = (value: unknown) =>
  renderToStaticMarkup(<CommentDoc doc={value as FollowupDoc} />).replace(/ class="[^"]*"/g, '');

const EVERYTHING = doc(
  { type: 'heading', attrs: { level: 1 }, content: [text('Title')] },
  p(
    text('all', { type: 'bold' }, { type: 'italic' }, { type: 'underline' }, { type: 'strike' }),
    text('seen', { type: 'highlight' }, { type: 'textColor', attrs: { color: 'red' } }),
    { type: 'hardBreak' },
    text('site', { type: 'link', attrs: { href: 'https://example.org/' } }),
  ),
  {
    type: 'orderedList',
    attrs: { start: 3 },
    content: [item(p(text('three')), { type: 'bulletList', content: [item(p(text('in')))] })],
  },
);

test('the editor knows every node and mark of the contract, and nothing else', () => {
  const schema = getSchema(COMMENT_EXTENSIONS);
  assert.deepEqual(Object.keys(schema.nodes).sort(), [
    ...['bulletList', 'doc', 'hardBreak', 'heading', 'listItem', 'orderedList', 'paragraph'],
    'text',
  ]);
  assert.deepEqual(Object.keys(schema.marks).sort(), [
    ...['bold', 'highlight', 'italic', 'link', 'strike', 'textColor', 'underline'],
  ]);
  // There and back: what the editor adds (link target, list type) is taken off again.
  const node = schema.nodeFromJSON(EVERYTHING);
  node.check();
  assert.match(JSON.stringify(node.toJSON()), /"target"/);
  const back = cleanDoc(node.toJSON());
  // The editor keeps marks in its own order.
  const sorted = (d: FollowupDoc) =>
    JSON.parse(JSON.stringify(d), (key, value) =>
      key === 'marks'
        ? (value as { type: string }[]).toSorted((a, b) => a.type.localeCompare(b.type))
        : value,
    ) as unknown;
  assert.deepEqual(sorted(back), sorted(EVERYTHING));
});

test('a heading inside a list item is not possible in the editor', () => {
  const schema = getSchema(COMMENT_EXTENSIONS);
  const list = doc({
    type: 'bulletList',
    content: [item(p(text('a')), { type: 'heading', attrs: { level: 2 }, content: [text('b')] })],
  });
  assert.throws(() => schema.nodeFromJSON(list).check());
  assert.deepEqual(cleanDoc(list).content, [
    { type: 'bulletList', content: [item(p(text('a')), p(text('b')))] },
  ]);
});

test('sending takes off what the contract does not have', () => {
  const sent = cleanDoc({
    type: 'doc',
    content: [
      { type: 'paragraph' },
      {
        type: 'paragraph',
        attrs: { textAlign: 'left' },
        content: [
          text('a\0', { type: 'code' }, { type: 'textColor', attrs: { color: '#f00' } }),
          text('b', { type: 'link', attrs: { href: 'javascript:alert(1)', target: '_blank' } }),
          { type: 'hardBreak', marks: [{ type: 'bold' }] },
          { type: 'image', attrs: { src: 'x' } },
        ],
      },
      { type: 'heading', attrs: { level: 4 }, content: [text('c')] },
      { type: 'orderedList', attrs: { start: 1, type: 'a' }, content: [item(p(text('d')))] },
      { type: 'codeBlock', content: [text('gone')] },
      { type: 'bulletList', content: [] },
      { type: 'paragraph', content: [text('  ')] },
    ],
  });
  assert.deepEqual(
    sent,
    doc(p(text('a'), text('b'), { type: 'hardBreak' }), p(text('c')), {
      type: 'orderedList',
      content: [item(p(text('d')))],
    }),
  );
  assert.deepEqual(cleanDoc({ content: [{ type: 'paragraph' }] }), doc());
});

test('links: absolute, and only http, https and mailto', () => {
  for (const ok of ['https://example.org/a?b=1', 'HTTP://example.org', 'mailto:a@example.org']) {
    assert.ok(isAllowedHref(ok), ok);
  }
  for (const bad of [
    ...['javascript:alert(1)', 'java\nscript:alert(1)', '/admin', '//example.org', 'ftp://a.b'],
    ...['data:text/html,x', ' https://example.org', `https://example.org/${'x'.repeat(2_000)}`, 7],
  ]) {
    assert.ok(!isAllowedHref(bad), String(bad));
  }
  assert.ok(!isAllowedHref('https://exam\u200bple.org'));
  assert.ok(!isAllowedHref('https:example.org'));
  assert.equal(typedHref(' example.org/a '), 'https://example.org/a');
  assert.equal(typedHref('example.org:8080/a'), 'https://example.org:8080/a');
  assert.equal(typedHref('someone@example.org'), 'mailto:someone@example.org');
  for (const bad of ['javascript:alert(1)', 'javascript:a.b', 'hello', '/admin', '']) {
    assert.equal(typedHref(bad), null, bad);
  }
});

test('limits are told before sending', () => {
  assert.equal(docProblem(EVERYTHING), null);
  assert.equal(docProblem(doc(p(text('ខ'.repeat(FOLLOWUP_COMMENT_MAX))))), null);
  assert.match(docProblem(doc(p(text('x'.repeat(FOLLOWUP_COMMENT_MAX + 1)))))!, /Too long: 10001/);
  let list = p(text('deep')) as object;
  for (let i = 0; i <= FOLLOWUP_DOC_LIMITS.listDepth; i++) {
    list = { type: 'bulletList', content: [i ? item(p(text('x')), list) : item(list)] };
  }
  assert.match(docProblem(doc(list))!, /at most 6 deep/);
  const many = Array.from({ length: FOLLOWUP_DOC_LIMITS.nodes }, () => p(text('x')));
  assert.match(docProblem(doc(...many))!, /Too much formatting/);
  assert.equal(docText(EVERYTHING), 'Title\nallseen\nsite\n3. three\n  - in');
  assert.equal(docText(doc({ type: 'bulletList', content: [item(p(text(' ')))] })), '');
});

test('a comment is shown as elements, never as HTML', () => {
  assert.equal(
    html(EVERYTHING),
    '<div><h3>Title</h3><p><s><u><em><strong>all</strong></em></u></s>' +
      '<span><mark>seen</mark></span><br/>' +
      '<a href="https://example.org/" target="_blank" rel="noopener noreferrer nofollow">site</a></p>' +
      '<ol start="3"><li><p>three</p><ul><li><p>in</p></li></ul></li></ol></div>',
  );
  assert.equal(html(doc(p(text('<img src=x onerror=alert(1)>')))).includes('<img'), false);
  assert.equal(html(doc({ type: 'paragraph' })), '<div><p><br/></p></div>');
});

test('what a comment should not hold is left out when shown', () => {
  const odd = doc(
    { type: 'iframe', attrs: { src: 'https://example.org' }, content: [text('x')] },
    p(
      text('a', { type: 'link', attrs: { href: 'javascript:alert(1)' } }),
      text('b', { type: 'script' }),
      text('c', { type: 'textColor', attrs: { color: 'url(x)' } }),
      { type: 'image', attrs: { src: 'x' } },
    ),
  );
  assert.equal(html(odd), '<div><p>ab<span>c</span></p></div>');
});

test('an old Markdown comment opens in the editor as it was shown', () => {
  assert.deepEqual(
    markdownToDoc(
      '**First** *line*\n# no heading <b>x</b>\n\n- one\n- [two](https://example.org/)\n\n3. three\n\n[in](/admin)',
    ),
    doc(
      p(
        text('First', { type: 'bold' }),
        text(' '),
        text('line', { type: 'italic' }),
        { type: 'hardBreak' },
        text('# no heading <b>x</b>'),
      ),
      {
        type: 'bulletList',
        content: [
          item(p(text('one'))),
          item(p(text('two', { type: 'link', attrs: { href: 'https://example.org/' } }))),
        ],
      },
      { type: 'orderedList', attrs: { start: 3 }, content: [item(p(text('three')))] },
      p(text('in')),
    ),
  );
});

test('after a comment is sent, nothing of it can be undone', () => {
  const editor = new Editor({
    element: null,
    extensions: COMMENT_EXTENSIONS,
    content: doc(p()),
  });
  // Without a page the editor leaves its plugins out, and the history is one of them.
  for (const plugin of editor.extensionManager.plugins) editor.registerPlugin(plugin);
  const write = (value: string) => editor.commands.insertContent({ type: 'text', text: value });
  write('Sent ');
  write('text');
  assert.ok(editor.can().undo());
  assert.ok(editor.commands.undo());
  assert.ok(editor.can().redo());
  write('text');
  clearSent(editor);
  assert.equal(editor.getText(), '');
  assert.equal(editor.can().undo(), false);
  assert.equal(editor.can().redo(), false);
  editor.commands.undo();
  assert.equal(editor.getText(), '');
  // The next comment has its own history, and it ends at the empty box.
  write('Next');
  assert.ok(editor.commands.undo());
  assert.equal(editor.getText(), '');
  assert.equal(editor.can().undo(), false);
  assert.ok(editor.commands.redo());
  assert.equal(editor.getText(), 'Next');
});

test('emphasis inside the same emphasis: each mark once, or the server refuses', () => {
  const bold = { type: 'bold' };
  const italic = { type: 'italic' };
  const only = (body: string) => markdownToDoc(body).content;
  for (const [body, words, mark] of [
    ['****important****', 'important', bold],
    ['**a **b** c**', 'a b c', bold],
    ['*a *b* c*', 'a b c', italic],
  ] as const) {
    const content = only(body);
    assert.equal(docText({ type: 'doc', content }).replaceAll('*', ''), words, body);
    const marks = content.flatMap((b) => (b.type === 'paragraph' ? (b.content ?? []) : []));
    for (const n of marks) {
      if (n.type === 'text' && n.marks) assert.deepEqual(n.marks, [mark], body);
    }
  }
});

test('a list that starts at 0 stays so', () => {
  const zero = doc({ type: 'orderedList', attrs: { start: 0 }, content: [item(p(text('a')))] });
  assert.deepEqual(markdownToDoc('0. a'), zero);
  assert.deepEqual(cleanDoc(getSchema(COMMENT_EXTENSIONS).nodeFromJSON(zero).toJSON()), zero);
  assert.match(html(zero), /<ol start="0">/);
});

test('an old reason opens as plain lines, whatever characters it has', () => {
  const old = '# not a *heading*\r\n\n- no list <b>x</b>\n  **indented**';
  const opened = plainDoc(old);
  assert.deepEqual(
    opened,
    doc(p(text('# not a *heading*')), { type: 'paragraph' }, p(text('- no list <b>x</b>')), {
      type: 'paragraph',
      content: [text('  **indented**')],
    }),
  );
  assert.equal(docText(opened), old.replace('\r\n', '\n'));
  // Through the editor unchanged, so nothing can be saved before something was changed.
  const schema = getSchema(COMMENT_EXTENSIONS);
  assert.deepEqual(cleanDoc(schema.nodeFromJSON(opened).toJSON()), opened);
});

test('a reason has smaller limits than a comment', () => {
  const words = (n: number) => doc(p(text('x'.repeat(n))));
  assert.equal(docProblem(words(FOLLOWUP_REASON_MAX), 'reason'), null);
  assert.match(docProblem(words(FOLLOWUP_REASON_MAX + 1), 'reason')!, /1001 of at most 1000/);
  assert.equal(docProblem(words(FOLLOWUP_REASON_MAX + 1)), null);
  const many = doc(...Array.from({ length: FOLLOWUP_REASON_DOC_LIMITS.nodes }, () => p()));
  assert.match(docProblem(many, 'reason')!, /Too much formatting for one reason/);
  assert.equal(docProblem(many), null);
});

test('the thread: reading order, days, groups, and no comment twice', () => {
  const at = (id: string, author: string, createdAt: string) =>
    ({ id, author: { id: author, name: author }, createdAt }) as FollowupComment;
  const now = new Date(2027, 0, 5, 12);
  const time = (day: number, hour: number) => new Date(2027, 0, day, hour).toISOString();
  const newestFirst = [
    at('4', 'b', time(5, 9)),
    at('3', 'a', time(5, 8)),
    at('3', 'a', time(5, 8)),
    at('2', 'a', time(4, 11)),
    at('1', 'a', time(4, 10)),
  ];
  const shown = thread(newestFirst, [], true, now).filter((i) => 'comment' in i);
  assert.deepEqual(
    shown.map(({ comment, day, first, last }) => [comment.id, day, first, last]),
    [
      ['1', '04 Jan 2027', true, false],
      ['2', null, false, true],
      ['3', 'Today', true, true],
      ['4', null, true, true],
    ],
  );
  assert.equal(shown[0]!.tone, shown[2]!.tone);
});

test('the thread: moves lie between the comments by time', () => {
  const now = new Date(2027, 0, 5, 12);
  const time = (day: number, hour: number) => new Date(2027, 0, day, hour).toISOString();
  const comment = (id: string, day: number, hour: number) =>
    ({ id, author: { id: 'a', name: 'a' }, createdAt: time(day, hour) }) as FollowupComment;
  const move = (id: string, day: number, hour: number) =>
    ({ id, type: 'MOVED_OUT', createdAt: time(day, hour) }) as FollowupCardEvent;
  const shown = (...[comments, moves, complete]: Parameters<typeof thread>) =>
    thread(comments, moves, complete, now).map((i) =>
      'move' in i ? [i.move.id, i.day] : [i.comment.id, i.day, i.first, i.last],
    );
  const comments = [comment('c3', 4, 12), comment('c2', 4, 10), comment('c1', 4, 9)];
  const moves = [move('m3', 5, 8), move('m2', 4, 11), move('m1', 3, 8)];
  const later = [
    // The move in between ends the run of one person's comments.
    ['c2', null, false, true],
    ['m2', null],
    ['c3', null, true, true],
    ['m3', 'Today'],
  ];
  assert.deepEqual(shown(comments, moves, true), [
    ['m1', '03 Jan 2027'],
    ['c1', '04 Jan 2027', true, false],
    ...later,
  ]);
  // Earlier comments are left to load: the move from before them waits.
  assert.deepEqual(shown(comments, moves, false), [['c1', '04 Jan 2027', true, false], ...later]);
  assert.deepEqual(shown([], moves, true), [
    ['m1', '03 Jan 2027'],
    ['m2', '04 Jan 2027'],
    ['m3', 'Today'],
  ]);
  // Not loaded, or refused: the comments alone.
  assert.equal(shown(comments, undefined, true).length, 3);
});

test('the thread: System has its own tone, and its move comes before the comment it explains', () => {
  const at = (hour: number) => new Date(2027, 0, 5, hour).toISOString();
  const comment = (id: string, author: string | null, hour: number) =>
    ({
      id,
      author: author && { id: author, name: author },
      createdAt: at(hour),
    }) as FollowupComment;
  const back = { id: 'm', type: 'MOVED_BACK', actor: null, createdAt: at(10) } as FollowupCardEvent;
  const items = thread(
    [
      comment('s3', null, 12),
      comment('s2', null, 11),
      comment('s1', null, 10),
      comment('p', 'a', 9),
    ],
    [back],
  );
  assert.deepEqual(
    items.map((i) => ('move' in i ? 'm' : [i.comment.id, i.first, i.last])),
    [['p', true, true], 'm', ['s1', true, false], ['s2', false, false], ['s3', false, true]],
  );
  const tones = items.flatMap((i) => ('move' in i ? [] : [i.tone]));
  assert.notEqual(tones[0]?.avatar, tones[1]?.avatar);
  assert.equal(tones[1], tones[2]);
});
