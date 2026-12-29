import {
  FOLLOWUP_COMMENT_MAX,
  FOLLOWUP_DOC_LIMITS,
  FOLLOWUP_LINK_PROTOCOLS,
  FOLLOWUP_REASON_DOC_LIMITS,
  FOLLOWUP_REASON_MAX,
  FOLLOWUP_TEXT_COLORS,
  type FollowupBlock,
  type FollowupDoc,
  type FollowupInline,
  type FollowupListItem,
  type FollowupMark,
  type FollowupTextColor,
} from '@ssrs/shared';

/** The two texts written in the editor, and how large each may be. */
export const TEXT_LIMITS = {
  comment: { max: FOLLOWUP_COMMENT_MAX, doc: FOLLOWUP_DOC_LIMITS },
  reason: { max: FOLLOWUP_REASON_MAX, doc: FOLLOWUP_REASON_DOC_LIMITS },
} as const;
export type TextKind = keyof typeof TEXT_LIMITS;

/** A node as the editor gives it: more attributes than the contract, and nothing certain. */
export interface LooseNode {
  type?: unknown;
  text?: unknown;
  attrs?: Record<string, unknown> | null;
  marks?: LooseNode[];
  content?: LooseNode[];
}

/** An absolute address with an allowed protocol; a relative one would lead into this app. */
export function isAllowedHref(href: unknown): href is string {
  if (typeof href !== 'string' || href.length > FOLLOWUP_DOC_LIMITS.href) return false;
  // Browsers drop control characters and spaces from an address, which can hide its protocol.
  if (/[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(href) || !URL.canParse(href)) return false;
  if (!/^(?:https?:\/\/[^/\\]|mailto:[^/\\])/i.test(href)) return false;
  return FOLLOWUP_LINK_PROTOCOLS.some((p) => new URL(href).protocol === `${p}:`);
}

export function isTextColor(value: unknown): value is FollowupTextColor {
  return (FOLLOWUP_TEXT_COLORS as readonly unknown[]).includes(value);
}

function cleanMark(mark: LooseNode): FollowupMark | null {
  switch (mark.type) {
    case 'bold':
    case 'italic':
    case 'underline':
    case 'strike':
    case 'highlight':
      return { type: mark.type };
    case 'textColor': {
      const color = mark.attrs?.['color'];
      return isTextColor(color) ? { type: 'textColor', attrs: { color } } : null;
    }
    case 'link': {
      const href = mark.attrs?.['href'];
      return isAllowedHref(href) ? { type: 'link', attrs: { href } } : null;
    }
    default:
      return null;
  }
}

function cleanInline(nodes: LooseNode[] = []): FollowupInline[] {
  return nodes.flatMap((node): FollowupInline[] => {
    if (node.type === 'hardBreak') return [{ type: 'hardBreak' }];
    if (node.type !== 'text' || typeof node.text !== 'string') return [];
    const text = node.text.replace(/[\0\p{Cs}]/gu, '');
    if (!text) return [];
    // Bold inside bold, from old Markdown: the server takes each mark once.
    const marks = (node.marks ?? [])
      .flatMap((m) => cleanMark(m) ?? [])
      .filter((m, i, all) => all.findIndex((other) => other.type === m.type) === i);
    return [marks.length ? { type: 'text', text, marks } : { type: 'text', text }];
  });
}

function paragraph(content: FollowupInline[]): FollowupBlock {
  return content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
}

function cleanItem(node: LooseNode): FollowupListItem {
  const content = cleanBlocks(node.content).map((b) =>
    b.type === 'heading' ? paragraph(b.content ?? []) : b,
  );
  if (content[0]?.type !== 'paragraph') content.unshift({ type: 'paragraph' });
  return { type: 'listItem', content };
}

/** The highest list number the server takes. */
const MAX_START = 999_999_999;

function cleanBlocks(nodes: LooseNode[] = []): FollowupBlock[] {
  return nodes.flatMap((node): FollowupBlock[] => {
    switch (node.type) {
      case 'paragraph':
        return [paragraph(cleanInline(node.content))];
      case 'heading': {
        const level = node.attrs?.['level'];
        const content = cleanInline(node.content);
        if (level !== 1 && level !== 2 && level !== 3) return [paragraph(content)];
        return [{ type: 'heading', attrs: { level }, ...(content.length ? { content } : {}) }];
      }
      case 'bulletList':
      case 'orderedList': {
        const content = (node.content ?? []).filter((n) => n.type === 'listItem').map(cleanItem);
        if (!content.length) return [];
        if (node.type === 'bulletList') return [{ type: 'bulletList', content }];
        const start = node.attrs?.['start'];
        const own = typeof start === 'number' && Number.isInteger(start) && start !== 1;
        return [
          own && start >= 0 && start <= MAX_START
            ? { type: 'orderedList', attrs: { start }, content }
            : { type: 'orderedList', content },
        ];
      }
      default:
        return [];
    }
  });
}

const isBlank = (block: FollowupBlock | undefined) =>
  (block?.type === 'paragraph' || block?.type === 'heading') &&
  !block.content?.some((n) => n.type === 'text' && n.text.trim());

/**
 * What the editor holds, in exactly the shape of the contract: attributes and marks it does not
 * have are left out, and so are blank lines at the start and the end.
 */
export function cleanDoc(json: LooseNode): FollowupDoc {
  const content = cleanBlocks(json.content);
  while (isBlank(content[0])) content.shift();
  while (isBlank(content.at(-1))) content.pop();
  return { type: 'doc', content };
}

function inlineText(content: FollowupInline[] = []): string {
  return content.map((n) => (n.type === 'text' ? n.text : '\n')).join('');
}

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

/** The plain text as the server makes it; empty for a list without any words. */
export function docText(doc: FollowupDoc): string {
  return hasText(doc.content) ? textLines(doc.content).join('\n').trim() : '';
}

/** Plain text as a document: a paragraph for each line, and no character with a meaning. */
export function plainDoc(text: string): FollowupDoc {
  return cleanDoc({
    content: text
      .split(/\r\n?|\n/)
      .map((line) => ({ type: 'paragraph', content: [{ type: 'text', text: line }] })),
  });
}

/** Nodes and marks together, and how deep lists lie inside lists. */
function measure(blocks: FollowupBlock[], depth = 0): { nodes: number; depth: number } {
  let nodes = 0;
  let deepest = depth;
  for (const block of blocks) {
    nodes += 1;
    if (block.type === 'paragraph' || block.type === 'heading') {
      for (const n of block.content ?? []) {
        nodes += 1 + (n.type === 'text' ? (n.marks?.length ?? 0) : 0);
      }
      continue;
    }
    for (const item of block.content) {
      const inner = measure(item.content, depth + 1);
      nodes += 1 + inner.nodes;
      deepest = Math.max(deepest, inner.depth);
    }
  }
  return { nodes, depth: deepest };
}

/** Why the server would refuse this document, in words, or null. */
export function docProblem(doc: FollowupDoc, kind: TextKind = 'comment'): string | null {
  const { max, doc: limits } = TEXT_LIMITS[kind];
  const length = [...docText(doc)].length;
  if (length > max) {
    return `Too long: ${length} of at most ${max} characters.`;
  }
  const { nodes, depth } = measure(doc.content);
  if (depth > limits.listDepth) {
    return `Lists can lie at most ${limits.listDepth} deep. Move the deepest items up.`;
  }
  const bytes = new TextEncoder().encode(JSON.stringify(doc)).length;
  if (nodes + 1 > limits.nodes || bytes > limits.bytes) {
    return `Too much formatting for one ${kind}. Clear some of it.`;
  }
  return null;
}

/** What someone typed as a link: a missing `https://` or `mailto:` is added. Null: not a link. */
export function typedHref(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  if (isAllowedHref(text)) return text;
  if (/^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/.test(text)) return `mailto:${text}`;
  // "example.org:8080" has no protocol either, but "javascript:x" must not become a link.
  if (/^[a-z][a-z0-9+-]*:(?!\d)/i.test(text) || !/^[^\s/]+\.[^\s/]+/.test(text)) return null;
  const href = `https://${text}`;
  return isAllowedHref(href) ? href : null;
}
