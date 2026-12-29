import Highlight from '@tiptap/extension-highlight';
import { Mark, type AnyExtension, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { isAllowedHref, isTextColor } from '@/components/followup/comment-doc';
import {
  HEADING_CLASS,
  HIGHLIGHT_CLASS,
  LINK_CLASS,
  TEXT_COLORS,
} from '@/components/followup/comment-doc-view';

/** A colour by its name, never a free value. */
const TextColor = Mark.create({
  name: 'textColor',
  addAttributes() {
    return { color: { parseHTML: (el: HTMLElement) => el.dataset['textColor'] ?? null } };
  },
  parseHTML() {
    return [
      {
        tag: 'span[data-text-color]',
        getAttrs: (el: HTMLElement) => (isTextColor(el.dataset['textColor']) ? null : false),
      },
    ];
  },
  renderHTML({ mark }) {
    const color: unknown = mark.attrs['color'];
    return isTextColor(color)
      ? ['span', { 'data-text-color': color, class: TEXT_COLORS[color].className }, 0]
      : ['span', 0];
  },
});

/** Exactly the nodes and marks of FollowupDoc; what is pasted loses everything else. */
export const COMMENT_EXTENSIONS: AnyExtension[] = [
  StarterKit.extend({
    addExtensions() {
      return (this.parent?.() ?? []).map((extension) => {
        // A list item starts with a paragraph; after it, paragraphs and lists only.
        if (extension.name === 'listItem') {
          return extension.extend({ content: 'paragraph (paragraph | bulletList | orderedList)*' });
        }
        if (extension.name === 'heading') {
          return extension.extend({
            renderHTML({ node }: { node: { attrs: Record<string, unknown> } }) {
              const level = node.attrs['level'] as keyof typeof HEADING_CLASS;
              return [`h${level}`, { class: HEADING_CLASS[level] }, 0];
            },
          });
        }
        return extension;
      });
    },
  }).configure({
    blockquote: false,
    code: false,
    codeBlock: false,
    horizontalRule: false,
    trailingNode: false,
    dropcursor: false,
    gapcursor: false,
    heading: { levels: [1, 2, 3] },
    link: {
      autolink: false,
      linkOnPaste: false,
      openOnClick: false,
      isAllowedUri: (href) => isAllowedHref(href),
      HTMLAttributes: { class: LINK_CLASS },
    },
  }),
  Highlight.configure({ HTMLAttributes: { class: HIGHLIGHT_CLASS } }),
  TextColor,
];

const EMPTY = { type: 'doc', content: [{ type: 'paragraph' }] };

/**
 * Empties the editor after its comment was sent, for the next one. The undo history starts anew:
 * otherwise Undo would bring the sent text back, to be sent twice.
 */
export function clearSent(editor: Editor) {
  const { plugins } = editor.state;
  const setPlugins = (next: typeof plugins) =>
    editor.view.updateState(editor.state.reconfigure({ plugins: next }));
  // A plugin that is taken out and put back starts empty.
  setPlugins(plugins.filter((p) => !(p as unknown as { key: string }).key.startsWith('history$')));
  editor.commands.setContent(EMPTY, { emitUpdate: false });
  setPlugins([...plugins]);
  // The Undo and Redo buttons look again.
  editor.view.dispatch(editor.state.tr);
}
