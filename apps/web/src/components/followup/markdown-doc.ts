import type { FollowupDoc } from '@ssrs/shared';
import Markdown from 'react-markdown';
import { cleanDoc, isAllowedHref, type LooseNode } from '@/components/followup/comment-doc';
import { allowedConstructs, keepLineBreaks } from '@/components/followup/comment-markdown';

/** The parts of the parsed Markdown used here. */
interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  ordered?: boolean | null;
  start?: number | null;
  children?: MarkdownNode[];
}

/** The parsed text as `CommentMarkdown` shows it: the same parser with the same constructs. */
function parse(body: string): MarkdownNode {
  let root: MarkdownNode = { type: 'root' };
  const capture = () => (tree: unknown) => {
    root = tree as MarkdownNode;
  };
  // A plain function without hooks; only the tree it hands to its plugins is used.
  Markdown({ children: keepLineBreaks(body), remarkPlugins: [allowedConstructs, capture] });
  return root;
}

function inline(nodes: MarkdownNode[] = [], marks: LooseNode[] = []): LooseNode[] {
  return nodes.flatMap((node): LooseNode[] => {
    switch (node.type) {
      case 'text':
        return [{ type: 'text', text: node.value, marks }];
      case 'break':
        return [{ type: 'hardBreak' }];
      case 'strong':
        return inline(node.children, [...marks, { type: 'bold' }]);
      case 'emphasis':
        return inline(node.children, [...marks, { type: 'italic' }]);
      case 'link':
        return inline(
          node.children,
          isAllowedHref(node.url) ? [...marks, { type: 'link', attrs: { href: node.url } }] : marks,
        );
      default:
        return [];
    }
  });
}

function blocks(nodes: MarkdownNode[] = []): LooseNode[] {
  return nodes.flatMap((node): LooseNode[] => {
    switch (node.type) {
      case 'paragraph':
        return [{ type: 'paragraph', content: inline(node.children) }];
      case 'list':
        return [
          {
            type: node.ordered ? 'orderedList' : 'bulletList',
            attrs: { start: node.start ?? 1 },
            content: blocks(node.children),
          },
        ];
      case 'listItem':
        return [{ type: 'listItem', content: blocks(node.children) }];
      default:
        return [];
    }
  });
}

/** A comment from before the formatted editor, as a document the editor can open. */
export function markdownToDoc(body: string): FollowupDoc {
  return cleanDoc({ content: blocks(parse(body).children) });
}
