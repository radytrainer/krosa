import {
  FOLLOWUP_LINK_PROTOCOLS,
  FOLLOWUP_MARKDOWN_DISABLED,
  FOLLOWUP_MARKDOWN_NODES,
} from '@ssrs/shared';
import { fromMarkdown } from 'mdast-util-from-markdown';

type MarkdownNode = ReturnType<typeof fromMarkdown> | { type: string; url?: string };

const NODES = new Set<string>(FOLLOWUP_MARKDOWN_NODES);
const PROTOCOLS = new Set<string>(FOLLOWUP_LINK_PROTOCOLS);

/**
 * Text no person writes, but which would take the parser seconds, checked before parsing: more than
 * 10 list markers at the start of a line, or too many of one mark. The time of an open `[` or `*`
 * grows with the text after it, that of a line with the depth of the list it is in.
 */
const MARKER_CHAIN = /^[ \t]*(?:(?:[*+-]|\d{1,9}[.)])[ \t]+){11}/m;
const MAX_MARKS: readonly (readonly [RegExp, number])[] = [
  [/[*_]/g, 1000],
  [/\[/g, 100],
  [/\r\n?|\n/g, 500],
];
/** Deeper text would be a very deep page in the browser. */
const MAX_DEPTH = 50;

/** An absolute link of an allowed protocol; a relative one has no protocol and is refused. */
function linkAllowed(url: string): boolean {
  const protocol = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1];
  return protocol !== undefined && PROTOCOLS.has(protocol.toLowerCase());
}

/** Whether a comment holds only what the browser shows: bold, italic, lists, breaks and links. */
export function isAllowedMarkdown(body: string): boolean {
  if (MARKER_CHAIN.test(body)) return false;
  if (MAX_MARKS.some(([mark, max]) => (body.match(mark)?.length ?? 0) > max)) return false;
  const tree = fromMarkdown(body, {
    extensions: [{ disable: { null: [...FOLLOWUP_MARKDOWN_DISABLED] } }],
  });
  // A stack, not recursion: the depth comes from the text.
  const stack: { node: MarkdownNode; depth: number }[] = [{ node: tree, depth: 0 }];
  for (let item = stack.pop(); item; item = stack.pop()) {
    const { node, depth } = item;
    if (!NODES.has(node.type) || depth > MAX_DEPTH) return false;
    if (node.type === 'link' && !('url' in node && node.url && linkAllowed(node.url))) return false;
    if ('children' in node) {
      for (const child of node.children) stack.push({ node: child, depth: depth + 1 });
    }
  }
  return true;
}
