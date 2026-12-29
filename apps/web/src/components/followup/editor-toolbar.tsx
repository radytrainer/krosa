'use client';

import { FOLLOWUP_TEXT_COLORS } from '@ssrs/shared';
import { useEditorState, type Editor } from '@tiptap/react';
import {
  Baseline,
  Bold,
  Check,
  Highlighter,
  Italic,
  Link2,
  List,
  ListOrdered,
  Redo2,
  RemoveFormatting,
  Strikethrough,
  Underline,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import { useId, useState, type KeyboardEvent } from 'react';
import { typedHref } from '@/components/followup/comment-doc';
import { TEXT_COLORS } from '@/components/followup/comment-doc-view';
import { NativeSelect } from '@/components/app/form';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

/** Escape closes what is inside a dialog, and not the dialog as well. */
export function keepEscape(e: KeyboardEvent) {
  e.preventDefault();
  e.stopPropagation();
  // The dialog listens on the document too, as React does.
  e.nativeEvent.stopImmediatePropagation();
}

const MARKS = [
  { mark: 'bold', label: 'Bold', icon: Bold },
  { mark: 'italic', label: 'Italic', icon: Italic },
  { mark: 'underline', label: 'Underline', icon: Underline },
  { mark: 'strike', label: 'Strikethrough', icon: Strikethrough },
  { mark: 'highlight', label: 'Highlight', icon: Highlighter },
] as const;

function Tool({
  label,
  icon: Icon,
  pressed,
  disabled,
  onClick,
}: {
  label: string;
  icon: LucideIcon;
  /** Left out for a button that is not on or off. */
  pressed?: boolean;
  disabled?: boolean;
  onClick(): void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      className={cn(pressed && 'bg-accent text-accent-foreground')}
      // The selection stays in the text.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      <Icon aria-hidden />
    </Button>
  );
}

function useFormats(editor: Editor) {
  return useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      marks: MARKS.filter((m) => e.isActive(m.mark)).map((m) => m.mark as string),
      heading: ([1, 2, 3] as const).find((level) => e.isActive('heading', { level })) ?? 0,
      bulletList: e.isActive('bulletList'),
      orderedList: e.isActive('orderedList'),
      link: e.isActive('link'),
      color: String(e.getAttributes('textColor')['color'] ?? ''),
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
    }),
  });
}

function MarkTools({ editor, marks }: { editor: Editor; marks: string[] }) {
  return MARKS.map((m) => (
    <Tool
      key={m.mark}
      label={m.label}
      icon={m.icon}
      pressed={marks.includes(m.mark)}
      onClick={() => editor.chain().focus().toggleMark(m.mark).run()}
    />
  ));
}

function ColorTool({ editor, color }: { editor: Editor; color: string }) {
  const [open, setOpen] = useState(false);
  const choose = (next: string) => {
    setOpen(false);
    const chain = editor.chain().focus();
    if (next) chain.setMark('textColor', { color: next }).run();
    else chain.unsetMark('textColor').run();
  };
  const choices = [
    { value: '', label: 'Normal colour', className: '' },
    ...FOLLOWUP_TEXT_COLORS.map((value) => ({ value, ...TEXT_COLORS[value] })),
  ];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Text colour"
            title="Text colour"
            className={cn(color && 'bg-accent text-accent-foreground')}
          />
        }
      >
        <Baseline aria-hidden />
      </PopoverTrigger>
      {/* Choosing puts the cursor back in the text; Escape goes back to the button. */}
      <PopoverContent
        className="w-44 p-1"
        finalFocus={(type) => (type === 'keyboard' && !editor.isFocused ? true : false)}
      >
        <PopoverTitle className="px-2 py-1 text-xs text-muted-foreground">Text colour</PopoverTitle>
        {choices.map((c) => (
          <button
            key={c.value}
            type="button"
            aria-pressed={c.value === color}
            className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50"
            onClick={() => choose(c.value)}
          >
            <span className={cn('font-medium', c.className)}>{c.label}</span>
            {c.value === color ? <Check className="size-4" aria-hidden /> : null}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** Everything a comment can have, in a row above the text. */
export function EditorToolbar({
  editor,
  linking,
  onLink,
}: {
  editor: Editor;
  linking: boolean;
  /** Opens or closes the field for a link's address. */
  onLink(open: boolean): void;
}) {
  const on = useFormats(editor);
  const run = () => editor.chain().focus();
  return (
    <div role="group" aria-label="Text format" className="flex flex-wrap items-center gap-0.5">
      <NativeSelect
        aria-label="Text style"
        className="h-7 w-28"
        value={on.heading}
        disabled={on.bulletList || on.orderedList}
        onChange={(e) => {
          const level = Number(e.target.value);
          if (level === 1 || level === 2 || level === 3) run().setHeading({ level }).run();
          else run().setParagraph().run();
        }}
      >
        <option value={0}>Normal</option>
        <option value={1}>Heading 1</option>
        <option value={2}>Heading 2</option>
        <option value={3}>Heading 3</option>
      </NativeSelect>
      <MarkTools editor={editor} marks={on.marks} />
      <ColorTool editor={editor} color={on.color} />
      <Tool
        label="Bulleted list"
        icon={List}
        pressed={on.bulletList}
        onClick={() => run().toggleBulletList().run()}
      />
      <Tool
        label="Numbered list"
        icon={ListOrdered}
        pressed={on.orderedList}
        onClick={() => run().toggleOrderedList().run()}
      />
      <Tool
        label="Link"
        icon={Link2}
        pressed={on.link || linking}
        onClick={() => onLink(!linking)}
      />
      <Tool
        label="Clear formatting"
        icon={RemoveFormatting}
        onClick={() => run().unsetAllMarks().clearNodes().run()}
      />
      <Tool label="Undo" icon={Undo2} disabled={!on.canUndo} onClick={() => run().undo().run()} />
      <Tool label="Redo" icon={Redo2} disabled={!on.canRedo} onClick={() => run().redo().run()} />
    </div>
  );
}

/** The main formats, beside selected text. */
export function SelectionTools({ editor, onLink }: { editor: Editor; onLink(): void }) {
  const on = useFormats(editor);
  return (
    <div
      role="group"
      aria-label="Format the selected text"
      className="flex gap-0.5 rounded-lg bg-popover p-1 shadow-md ring-1 ring-foreground/10"
    >
      <MarkTools editor={editor} marks={on.marks} />
      <Tool label="Link" icon={Link2} pressed={on.link} onClick={onLink} />
    </div>
  );
}

/** The address of the link at the cursor or of the selected text. */
export function LinkField({ editor, onClose }: { editor: Editor; onClose(): void }) {
  const [address, setAddress] = useState(() => String(editor.getAttributes('link')['href'] ?? ''));
  const [problem, setProblem] = useState(false);
  const problemId = useId();
  const isLink = editor.isActive('link');
  const close = () => {
    onClose();
    editor.commands.focus();
  };
  const apply = () => {
    const href = typedHref(address);
    if (!href) {
      setProblem(true);
      return;
    }
    if (editor.state.selection.empty && !isLink) {
      const text = address.trim();
      editor.commands.insertContent([
        { type: 'text', text, marks: [{ type: 'link', attrs: { href } }] },
      ]);
    } else {
      editor.chain().extendMarkRange('link').setLink({ href }).run();
    }
    close();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    if (e.key === 'Enter') {
      e.preventDefault(); // not the comment's own form
      apply();
    } else {
      keepEscape(e);
      close();
    }
  };
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap gap-1.5">
        <Input
          autoFocus
          aria-label="Link address"
          placeholder="https://"
          inputMode="url"
          className="h-7 min-w-32 flex-1"
          value={address}
          aria-invalid={problem || undefined}
          aria-describedby={problem ? problemId : undefined}
          onChange={(e) => {
            setAddress(e.target.value);
            setProblem(false);
          }}
          onKeyDown={onKeyDown}
        />
        <Button type="button" size="sm" disabled={!address.trim()} onClick={apply}>
          Set link
        </Button>
        {isLink ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              editor.chain().extendMarkRange('link').unsetLink().run();
              close();
            }}
          >
            Remove link
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="outline" onClick={close}>
          Cancel
        </Button>
      </div>
      {problem ? (
        <p id={problemId} role="alert" className="text-xs text-destructive">
          Use a web address (https:// or http://) or an email address.
        </p>
      ) : null}
    </div>
  );
}
