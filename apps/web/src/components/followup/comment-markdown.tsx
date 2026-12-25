import {
  FOLLOWUP_LINK_PROTOCOLS,
  FOLLOWUP_MARKDOWN_DISABLED,
  type FOLLOWUP_MARKDOWN_NODES,
} from '@ssrs/shared';
import Markdown, { type Options } from 'react-markdown';
import rehypeSanitize from 'rehype-sanitize';

/** The tags of each allowed node; a node added to the shared list fails the typecheck here. */
const TAGS: Record<(typeof FOLLOWUP_MARKDOWN_NODES)[number], string[]> = {
  root: [],
  text: [],
  paragraph: ['p'],
  strong: ['strong'],
  emphasis: ['em'],
  list: ['ul', 'ol'],
  listItem: ['li'],
  break: ['br'],
  link: ['a'],
};

const SCHEMA = {
  tagNames: Object.values(TAGS).flat(),
  attributes: { a: ['href'], ol: ['start'] },
  protocols: { href: [...FOLLOWUP_LINK_PROTOCOLS] },
};

/** Switches off the constructs the server switches off too, so `# x` or `<b>` is ordinary text. */
function allowedConstructs(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: unknown[] };
  data.micromarkExtensions = [
    ...(data.micromarkExtensions ?? []),
    { disable: { null: [...FOLLOWUP_MARKDOWN_DISABLED] } },
  ];
}

const COMPONENTS: Options['components'] = {
  // Only an address with an allowed protocol is a link: a relative one would lead into this app.
  a: ({ href, children }) =>
    href && FOLLOWUP_LINK_PROTOCOLS.some((p) => href.toLowerCase().startsWith(`${p}:`)) ? (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer nofollow"
        className="font-medium underline underline-offset-4"
      >
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
};

/** Two spaces before a line's end make it a hard break, so every typed line break is shown. */
function keepLineBreaks(body: string): string {
  return body.replace(/([^\\\r\n])\r?\n/g, '$1  \n');
}

/** A follow-up comment: bold, italic, lists, line breaks and links. Never HTML. */
export function CommentMarkdown({ body }: { body: string }) {
  return (
    <div className="space-y-2 text-sm break-words [&_ol]:list-decimal [&_ol]:pl-6 [&_ul]:list-disc [&_ul]:pl-6">
      <Markdown
        remarkPlugins={[allowedConstructs]}
        rehypePlugins={[[rehypeSanitize, SCHEMA]]}
        components={COMPONENTS}
      >
        {keepLineBreaks(body)}
      </Markdown>
    </div>
  );
}
