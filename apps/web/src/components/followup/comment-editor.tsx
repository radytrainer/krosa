'use client';

import type { FollowupDoc } from '@ssrs/shared';
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import { useQueryClient } from '@tanstack/react-query';
import { BubbleMenu } from '@tiptap/react/menus';
import { SendHorizontal } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  cleanDoc,
  docProblem,
  docText,
  plainDoc,
  TEXT_LIMITS,
  type TextKind,
} from '@/components/followup/comment-doc';
import { COMMENT_CLASS } from '@/components/followup/comment-doc-view';
import { getDraft, setDraft, useDraftState } from '@/components/followup/comment-draft';
import { clearSent, COMMENT_EXTENSIONS } from '@/components/followup/editor-extensions';
import {
  EditorToolbar,
  keepEscape,
  LinkField,
  SelectionTools,
} from '@/components/followup/editor-toolbar';
import { markdownToDoc } from '@/components/followup/markdown-doc';
import { pastedHtml } from '@/components/followup/paste';
import { charCount } from '@/components/followup/text';
import { onSubmit } from '@/components/app/form';
import { Spinner } from '@/components/app/loading';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

/** What differs between the texts written here. */
const KINDS = {
  comment: {
    hint: 'Ctrl+Enter sends. Students never see comments.',
    /** The counter shows from this length on. */
    countFrom: TEXT_LIMITS.comment.max * 0.9,
    fromOld: markdownToDoc,
  },
  reason: { hint: 'Students never see the reason.', countFrom: 0, fromOld: plainDoc },
} as const;
const EMPTY: FollowupDoc = { type: 'doc', content: [] };

export interface CommentEditorProps {
  /** A comment, or the reason of a card (in a dialog, whose buttons it brings). */
  kind?: TextKind;
  /**
   * The API path a comment goes to; its unsent text is kept under it. Left out: the text is gone
   * when the editor closes, and the cursor is in it when it opens.
   */
  path?: string;
  label: string;
  /** The text being edited; `doc` null: one from before this editor. */
  initial?: { doc: FollowupDoc | null; body: string };
  submitLabel: string;
  pending: boolean;
  error: ReactNode;
  onSave(doc: FollowupDoc): void;
  onCancel?: () => void;
}

/**
 * Writes or edits a comment or a reason. In a chunk of its own (LazyCommentEditor): import it from nowhere else.
 * The text stays when saving fails and, with a `path`, when the page is left; the box empties when its
 * draft is cleared.
 */
export function CommentEditor({ kind = 'comment', path, initial, ...props }: CommentEditorProps) {
  const id = useId();
  const queryClient = useQueryClient();
  const [start] = useState(() =>
    initial ? cleanDoc(initial.doc ?? KINDS[kind].fromOld(initial.body)) : EMPTY,
  );
  const [editorProps] = useState(() => ({
    transformPastedHTML: pastedHtml,
    attributes: {
      role: 'textbox',
      'aria-multiline': 'true',
      'aria-label': props.label,
      ...(kind === 'reason' ? { 'aria-required': 'true' } : {}),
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
      const draft = path ? getDraft(queryClient, path) : { doc: null, focus: true };
      const doc = draft?.doc ?? start;
      if (doc.content.length) {
        // Not a step that Undo takes back.
        created.chain().setMeta('addToHistory', false).setContent(doc, { emitUpdate: false }).run();
      }
      if (!draft?.focus) return;
      if (path) setDraft(queryClient, path, { ...draft, focus: false });
      created.commands.focus('end');
    },
    onUpdate: ({ editor: changed }) => {
      if (!path) return;
      setDraft(queryClient, path, { doc: changed.getJSON() as FollowupDoc, focus: false });
    },
  });
  if (!editor) return <div className="min-h-44" />;
  return <EditorForm {...props} kind={kind} path={path} id={id} editor={editor} start={start} />;
}

function EditorForm({
  kind,
  path,
  id,
  editor,
  start,
  submitLabel,
  pending,
  error,
  onSave,
  onCancel,
}: Omit<CommentEditorProps, 'kind' | 'label' | 'initial'> & {
  kind: TextKind;
  id: string;
  editor: Editor;
  /** What the box held at first: sending the same again is not possible. */
  start: FollowupDoc;
}) {
  const [linking, setLinking] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      const doc = cleanDoc(e.getJSON());
      const text = docText(doc);
      return {
        empty: !text,
        length: charCount(text),
        problem: docProblem(doc, kind),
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
      // A dialog closes once its text is saved, and then puts the focus back itself.
      if (sending.current === editor && (path || error)) editor.commands.focus();
      sending.current = null;
    }
  }, [editor, pending, path, error]);

  const canSend = !pending && !state.empty && !state.problem && state.changed;
  const send = () => {
    if (canSend) onSave(cleanDoc(editor.getJSON()));
  };
  const problem = state.problem ?? error;
  const { hint, countFrom } = KINDS[kind];
  const { max } = TEXT_LIMITS[kind];

  const hintText = (
    <p id={`${id}-hint`} className="mr-auto text-xs text-muted-foreground">
      {hint}
      {state.length >= countFrom ? (
        <span className="block tabular-nums">
          {state.length} of {max} characters
        </span>
      ) : null}
    </p>
  );
  const buttons = (
    <>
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
        {pending ? <Spinner /> : kind === 'comment' ? <SendHorizontal aria-hidden /> : null}
        {submitLabel}
      </Button>
    </>
  );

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
      onKeyDown={(e) => {
        // The toolbar beside a selection goes first.
        if (e.key !== 'Escape' || editor.state.selection.empty) return;
        if (!(e.target instanceof Node && box.current?.contains(e.target))) return;
        keepEscape(e);
        editor.chain().focus().setTextSelection(editor.state.selection.to).run();
      }}
    >
      <EditorToolbar editor={editor} linking={linking} onLink={setLinking} />
      {linking ? <LinkField editor={editor} onClose={() => setLinking(false)} /> : null}
      <div
        ref={box}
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
      {kind === 'reason' ? (
        <>
          {hintText}
          <DialogFooter className="mt-4">{buttons}</DialogFooter>
        </>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {hintText}
          {buttons}
        </div>
      )}
    </form>
  );
}
