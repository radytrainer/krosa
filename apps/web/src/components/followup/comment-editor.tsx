'use client';

import { FOLLOWUP_COMMENT_MAX, type FollowupDoc } from '@ssrs/shared';
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import { useQueryClient } from '@tanstack/react-query';
import { BubbleMenu } from '@tiptap/react/menus';
import { SendHorizontal } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { cleanDoc, docProblem, docText } from '@/components/followup/comment-doc';
import { COMMENT_CLASS } from '@/components/followup/comment-doc-view';
import { getDraft, setDraft, useDraftState } from '@/components/followup/comment-draft';
import { clearSent, COMMENT_EXTENSIONS } from '@/components/followup/editor-extensions';
import { EditorToolbar, LinkField, SelectionTools } from '@/components/followup/editor-toolbar';
import { markdownToDoc } from '@/components/followup/markdown-doc';
import { pastedHtml } from '@/components/followup/paste';
import { charCount } from '@/components/followup/text';
import { onSubmit } from '@/components/app/form';
import { Spinner } from '@/components/app/loading';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** The counter shows from this length on. */
const NEAR_LIMIT = FOLLOWUP_COMMENT_MAX * 0.9;
const EMPTY: FollowupDoc = { type: 'doc', content: [] };

export interface CommentEditorProps {
  /** The API path the comment goes to; its unsent text is kept under it. */
  path: string;
  label: string;
  /** The comment being edited; `doc` null: one from before this editor. */
  initial?: { doc: FollowupDoc | null; body: string };
  submitLabel: string;
  pending: boolean;
  error: string | null;
  onSave(doc: FollowupDoc): void;
  onCancel?: () => void;
}

/**
 * Writes or edits a comment. In a chunk of its own (LazyCommentEditor): import it from nowhere else.
 * The text stays when saving fails and when the page is left; the box empties when its draft is
 * cleared.
 */
export function CommentEditor({ path, initial, ...props }: CommentEditorProps) {
  const id = useId();
  const queryClient = useQueryClient();
  const [start] = useState(() =>
    initial ? cleanDoc(initial.doc ?? markdownToDoc(initial.body)) : EMPTY,
  );
  const [editorProps] = useState(() => ({
    transformPastedHTML: pastedHtml,
    attributes: {
      role: 'textbox',
      'aria-multiline': 'true',
      'aria-label': props.label,
      'aria-describedby': `${id}-hint ${id}-problem`,
      class: cn(COMMENT_CLASS, 'max-h-60 min-h-20 overflow-y-auto px-2.5 py-2 outline-none'),
    },
  }));
  // Null while its page is hidden (Next.js keeps a page that was left), then made anew.
  const editor: Editor | null = useEditor({
    immediatelyRender: true, // never on the server: this chunk loads after a click
    extensions: COMMENT_EXTENSIONS,
    editorProps,
    onCreate: ({ editor: created }) => {
      const draft = getDraft(queryClient, path);
      const doc = draft?.doc ?? start;
      if (doc.content.length) {
        // Not a step that Undo takes back.
        created.chain().setMeta('addToHistory', false).setContent(doc, { emitUpdate: false }).run();
      }
      if (!draft?.focus) return;
      setDraft(queryClient, path, { ...draft, focus: false });
      created.commands.focus('end');
    },
    onUpdate: ({ editor: changed }) =>
      setDraft(queryClient, path, { doc: changed.getJSON() as FollowupDoc, focus: false }),
  });
  if (!editor) return <div className="min-h-44" />;
  return <EditorForm {...props} path={path} id={id} editor={editor} start={start} />;
}

function EditorForm({
  path,
  id,
  editor,
  start,
  submitLabel,
  pending,
  error,
  onSave,
  onCancel,
}: Omit<CommentEditorProps, 'label' | 'initial'> & {
  id: string;
  editor: Editor;
  /** What the box held at first: sending the same again is not possible. */
  start: FollowupDoc;
}) {
  const [linking, setLinking] = useState(false);
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      const doc = cleanDoc(e.getJSON());
      const text = docText(doc);
      return {
        empty: !text,
        length: charCount(text),
        problem: docProblem(doc),
        changed: JSON.stringify(doc) !== JSON.stringify(start),
      };
    },
  });

  const { typed } = useDraftState(path);
  const wasTyped = useRef(typed);
  useEffect(() => {
    if (wasTyped.current && !typed) {
      clearSent(editor);
      setLinking(false);
    }
    wasTyped.current = typed;
  }, [editor, typed]);

  // Nothing is typed into a comment that is on its way; afterwards the cursor is back in it, but
  // not in an editor made anew because someone came back to the page.
  const sending = useRef<Editor | null>(null);
  useEffect(() => {
    if (editor.isEditable === pending) editor.setEditable(!pending, false);
    if (pending) {
      sending.current = editor;
    } else if (sending.current) {
      if (sending.current === editor) editor.commands.focus();
      sending.current = null;
    }
  }, [editor, pending]);

  const canSend = !pending && !state.empty && !state.problem && state.changed;
  const send = () => {
    if (canSend) onSave(cleanDoc(editor.getJSON()));
  };
  const problem = state.problem ?? error;

  return (
    <form
      className="space-y-2"
      onSubmit={onSubmit(send)}
      onKeyDownCapture={(e) => {
        if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
        // Before the editor, where it would be a line break.
        e.preventDefault();
        e.stopPropagation();
        send();
      }}
    >
      <EditorToolbar editor={editor} linking={linking} onLink={setLinking} />
      {linking ? <LinkField editor={editor} onClose={() => setLinking(false)} /> : null}
      <div
        className={cn(
          'relative rounded-lg border border-input bg-card focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50',
          pending && 'opacity-60',
          problem && 'border-destructive',
        )}
      >
        <EditorContent editor={editor} />
        <BubbleMenu editor={editor} className="z-10">
          <SelectionTools editor={editor} onLink={() => setLinking(true)} />
        </BubbleMenu>
      </div>
      <p id={`${id}-problem`} role="alert" className="text-xs text-destructive empty:hidden">
        {problem}
      </p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <p id={`${id}-hint`} className="mr-auto text-xs text-muted-foreground">
          Ctrl+Enter sends. Students never see comments.
          {state.length >= NEAR_LIMIT ? (
            <span className="block tabular-nums">
              {state.length} of {FOLLOWUP_COMMENT_MAX} characters
            </span>
          ) : null}
        </p>
        {onCancel ? (
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            focusableWhenDisabled
            className="aria-disabled:opacity-50"
            onClick={onCancel}
          >
            Cancel
          </Button>
        ) : null}
        <Button
          type="submit"
          disabled={!canSend}
          focusableWhenDisabled={pending}
          className="aria-disabled:opacity-50"
          aria-busy={pending || undefined}
        >
          {pending ? <Spinner /> : <SendHorizontal aria-hidden />}
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
