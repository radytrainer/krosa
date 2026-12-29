import { UnprocessableEntityException } from '@nestjs/common';
import {
  FOLLOWUP_DOC_LIMITS,
  FOLLOWUP_LINK_PROTOCOLS,
  FOLLOWUP_TEXT_COLORS,
  type FollowupBlock,
  type FollowupDoc,
  type FollowupInline,
  type FollowupListItem,
  type FollowupMark,
} from '@ssrs/shared';

export type FollowupDocLimits = Readonly<Record<keyof typeof FOLLOWUP_DOC_LIMITS, number>>;

/** For a comment or a reason; the message never quotes it. */
const refused = () =>
  new UnprocessableEntityException({
    code: 'COMMENT_FORMAT_NOT_ALLOWED',
    message:
      'Only headings, lists, text formatting and http, https or mailto links are allowed, up to the size limits.',
  });

/** The object's own values, when it has exactly these keys (`optional` may be missing). */
function fields(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw refused();
  if (!required.every((key) => Object.hasOwn(value, key))) throw refused();
  // Without a prototype: a missing optional key reads as undefined, whatever the input inherits.
  const own = Object.create(null) as Record<string, unknown>;
  for (const [key, v] of Object.entries(value)) {
    if (!required.includes(key) && !optional.includes(key)) throw refused();
    own[key] = v;
  }
  return own;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw refused();
  return value;
}

const typeOf = (value: unknown): unknown =>
  typeof value === 'object' && value !== null && Object.hasOwn(value, 'type')
    ? (value as { type: unknown }).type
    : undefined;

/** Whitespace, control and invisible formatting characters, and half of a surrogate pair. */
const NOT_IN_HREF = /[\s\p{Cc}\p{Cf}\p{Cs}]/u;
const ABSOLUTE = /^(?:https?:\/\/[^/\\]|mailto:[^/\\])/i;

function checkHref(href: unknown, maxLength: number): string {
  if (typeof href !== 'string' || href.length > maxLength) throw refused();
  if (NOT_IN_HREF.test(href) || !ABSOLUTE.test(href) || !URL.canParse(href)) throw refused();
  const protocol = new URL(href).protocol.slice(0, -1);
  if (!FOLLOWUP_LINK_PROTOCOLS.some((p) => p === protocol)) throw refused();
  return href;
}

function checkMark(value: unknown, limits: FollowupDocLimits): FollowupMark {
  const type = typeOf(value);
  switch (type) {
    case 'bold':
    case 'italic':
    case 'underline':
    case 'strike':
    case 'highlight':
      fields(value, ['type']);
      return { type };
    case 'textColor': {
      const { color } = fields(fields(value, ['type', 'attrs'])['attrs'], ['color']);
      const known = FOLLOWUP_TEXT_COLORS.find((c) => c === color);
      if (!known) throw refused();
      return { type, attrs: { color: known } };
    }
    case 'link': {
      const { href } = fields(fields(value, ['type', 'attrs'])['attrs'], ['href']);
      return { type, attrs: { href: checkHref(href, limits.href) } };
    }
    default:
      throw refused();
  }
}

/** PostgreSQL holds neither U+0000 nor half of a surrogate pair in JSON. */
const NOT_IN_TEXT = /[\0\p{Cs}]/u;

function checkInline(value: unknown, limits: FollowupDocLimits, count: () => void): FollowupInline {
  count();
  if (typeOf(value) === 'hardBreak') {
    fields(value, ['type']);
    return { type: 'hardBreak' };
  }
  if (typeOf(value) !== 'text') throw refused();
  const { text, marks } = fields(value, ['type', 'text'], ['marks']);
  if (typeof text !== 'string' || text === '' || NOT_IN_TEXT.test(text)) throw refused();
  if (marks === undefined) return { type: 'text', text };
  const checked = list(marks).map((mark) => {
    count();
    return checkMark(mark, limits);
  });
  if (new Set(checked.map((m) => m.type)).size !== checked.length) throw refused();
  return checked.length > 0 ? { type: 'text', text, marks: checked } : { type: 'text', text };
}

const HEADING_LEVELS = [1, 2, 3] as const;
/** As many digits as a list number can have in Markdown. */
const MAX_START = 999_999_999;

/**
 * The comment or reason a client sent, checked against FollowupDoc and the limits and built again
 * from the checked values, always with the keys in the same order. Anything else is refused (422
 * COMMENT_FORMAT_NOT_ALLOWED), never dropped.
 */
export function parseFollowupDoc(
  input: unknown,
  limits: FollowupDocLimits = FOLLOWUP_DOC_LIMITS,
): FollowupDoc {
  let nodes = 0;
  const count = () => {
    if (++nodes > limits.nodes) throw refused();
  };
  const inline = (content: unknown): { content?: FollowupInline[] } => {
    if (content === undefined) return {};
    const checked = list(content).map((node) => checkInline(node, limits, count));
    return checked.length > 0 ? { content: checked } : {};
  };

  const root = fields(input, ['type', 'content']);
  if (root['type'] !== 'doc') throw refused();
  const doc: FollowupDoc = { type: 'doc', content: [] };
  // The blocks still to check, not recursion: the depth comes from the input.
  const todo: { from: unknown; to: FollowupBlock[]; depth: number }[] = [
    { from: root['content'], to: doc.content, depth: 0 },
  ];
  for (let next = todo.pop(); next; next = todo.pop()) {
    const { from, to, depth } = next;
    const blocks = list(from);
    // A list item starts with a paragraph and holds no heading.
    if (depth > 0 && typeOf(blocks[0]) !== 'paragraph') throw refused();
    for (const block of blocks) {
      count();
      const type = typeOf(block);
      if (type === 'paragraph') {
        to.push({ type, ...inline(fields(block, ['type'], ['content'])['content']) });
      } else if (type === 'heading' && depth === 0) {
        const { attrs, content } = fields(block, ['type', 'attrs'], ['content']);
        const { level } = fields(attrs, ['level']);
        const known = HEADING_LEVELS.find((l) => l === level);
        if (!known) throw refused();
        to.push({ type, attrs: { level: known }, ...inline(content) });
      } else if (type === 'bulletList' || type === 'orderedList') {
        const ordered = type === 'orderedList';
        const { attrs, content } = fields(block, ['type', 'content'], ordered ? ['attrs'] : []);
        const items = list(content);
        if (items.length === 0 || depth >= limits.listDepth) throw refused();
        const checked: FollowupListItem[] = items.map((item) => {
          count();
          const { type: itemType, content: inside } = fields(item, ['type', 'content']);
          if (itemType !== 'listItem') throw refused();
          const listItem: FollowupListItem = { type: 'listItem', content: [] };
          todo.push({ from: inside, to: listItem.content, depth: depth + 1 });
          return listItem;
        });
        if (!ordered) {
          to.push({ type, content: checked });
        } else if (attrs === undefined) {
          to.push({ type, content: checked });
        } else {
          const { start } = fields(attrs, ['start']);
          if (typeof start !== 'number' || !Number.isInteger(start)) throw refused();
          if (start < 0 || start > MAX_START) throw refused();
          to.push({ type, attrs: { start }, content: checked });
        }
      } else {
        throw refused();
      }
    }
  }
  if (Buffer.byteLength(JSON.stringify(doc)) > limits.bytes) throw refused();
  return doc;
}

/** The document in a request body that is `{ doc }` and nothing else. */
export const docOf = (body: unknown): unknown => fields(body, ['doc'])['doc'];

const inlineText = (content: FollowupInline[] = []): string =>
  content.map((n) => (n.type === 'text' ? n.text : '\n')).join('');

/** Recursion is safe here: a checked document is at most `listDepth` lists deep. */
function textLines(blocks: FollowupBlock[]): string[] {
  return blocks.flatMap((block) => {
    if (block.type === 'paragraph' || block.type === 'heading') {
      return inlineText(block.content).split('\n');
    }
    const start = block.type === 'orderedList' ? (block.attrs?.start ?? 1) : null;
    return block.content.flatMap((item, i) =>
      textLines(item.content).map((line, n) => {
        if (n > 0) return `  ${line}`;
        return start === null ? `- ${line}` : `${start + i}. ${line}`;
      }),
    );
  });
}

const hasText = (blocks: FollowupBlock[]): boolean =>
  blocks.some((block) =>
    block.type === 'paragraph' || block.type === 'heading'
      ? inlineText(block.content).trim() !== ''
      : block.content.some((item) => hasText(item.content)),
  );

/** The plain text of a checked document; empty when it holds only spaces, breaks or list marks. */
export const followupPlainText = (doc: FollowupDoc): string =>
  hasText(doc.content) ? textLines(doc.content).join('\n').trim() : '';
