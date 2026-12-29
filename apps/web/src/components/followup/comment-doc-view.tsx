import type {
  FollowupBlock,
  FollowupDoc,
  FollowupInline,
  FollowupMark,
  FollowupTextColor,
} from '@ssrs/shared';
import type { ReactNode } from 'react';
import { isAllowedHref } from '@/components/followup/comment-doc';
import { cn } from '@/lib/utils';

/** Each at least 4.5:1 on white, on the tint of an own comment and on the highlight. */
export const TEXT_COLORS: Record<FollowupTextColor, { label: string; className: string }> = {
  red: { label: 'Red', className: 'text-red-700' },
  orange: { label: 'Orange', className: 'text-orange-800' },
  green: { label: 'Green', className: 'text-green-800' },
  blue: { label: 'Blue', className: 'text-blue-700' },
  purple: { label: 'Purple', className: 'text-purple-700' },
  gray: { label: 'Gray', className: 'text-gray-600' },
};

export const HIGHLIGHT_CLASS = 'rounded-xs bg-yellow-200 text-inherit';
export const LINK_CLASS = 'font-medium underline underline-offset-4';

/** How a comment looks, the same while it is written and once it is sent. */
export const COMMENT_CLASS =
  'space-y-1.5 text-sm leading-relaxed wrap-anywhere [&_li>*+*]:mt-1 [&_ol]:list-decimal [&_ol]:space-y-1 [&_ol]:pl-6 [&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:pl-6';
export const HEADING_CLASS = {
  1: 'text-lg leading-snug font-semibold',
  2: 'text-base leading-snug font-semibold',
  3: 'text-sm font-semibold',
} as const;

function marked(children: ReactNode, mark: FollowupMark): ReactNode {
  switch (mark.type) {
    case 'bold':
      return <strong>{children}</strong>;
    case 'italic':
      return <em>{children}</em>;
    case 'underline':
      return <u>{children}</u>;
    case 'strike':
      return <s>{children}</s>;
    case 'highlight':
      return <mark className={HIGHLIGHT_CLASS}>{children}</mark>;
    case 'textColor':
      return <span className={TEXT_COLORS[mark.attrs.color]?.className}>{children}</span>;
    case 'link':
      return isAllowedHref(mark.attrs.href) ? (
        <a
          href={mark.attrs.href}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className={LINK_CLASS}
        >
          {children}
        </a>
      ) : (
        children
      );
    default:
      return children;
  }
}

function Inline({ node }: { node: FollowupInline }) {
  switch (node.type) {
    case 'text':
      return <>{(node.marks ?? []).reduce<ReactNode>(marked, node.text)}</>;
    case 'hardBreak':
      return <br />;
    default:
      return null;
  }
}

/** A blank line stays one line high. */
function Line({ content }: { content: FollowupInline[] | undefined }) {
  return content?.length ? content.map((n, i) => <Inline key={i} node={n} />) : <br />;
}

/** Headings of a comment lie under the page's own "Comments" heading. */
const HEADING_TAG = { 1: 'h3', 2: 'h4', 3: 'h5' } as const;

function Block({ block }: { block: FollowupBlock }) {
  switch (block.type) {
    case 'paragraph':
      return (
        <p className="whitespace-pre-wrap">
          <Line content={block.content} />
        </p>
      );
    case 'heading': {
      const Tag = HEADING_TAG[block.attrs.level] ?? 'p';
      return (
        <Tag className={cn('whitespace-pre-wrap', HEADING_CLASS[block.attrs.level])}>
          <Line content={block.content} />
        </Tag>
      );
    }
    case 'bulletList':
    case 'orderedList': {
      const items = block.content.map((item, i) => (
        <li key={i}>
          <Blocks blocks={item.content} />
        </li>
      ));
      return block.type === 'bulletList' ? (
        <ul>{items}</ul>
      ) : (
        <ol start={block.attrs?.start}>{items}</ol>
      );
    }
    default:
      return null;
  }
}

function Blocks({ blocks }: { blocks: FollowupBlock[] }) {
  return blocks.map((b, i) => <Block key={i} block={b} />);
}

/** A formatted comment as React elements: known nodes only, anything else is left out. Never HTML. */
export function CommentDoc({ doc, className }: { doc: FollowupDoc; className?: string }) {
  return (
    <div className={cn(COMMENT_CLASS, className)}>
      <Blocks blocks={doc.content} />
    </div>
  );
}
