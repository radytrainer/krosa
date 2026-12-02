/**
 * Minimal WordprocessingML helpers. The template's placeholders are each one whole `<w:t>`
 * text (never split across runs), so filling them is a text replacement inside `<w:t>` only.
 * Every value goes through `escapeXml`.
 */

// XML 1.0 forbids most C0 control characters; drop them rather than produce a broken file.
// eslint-disable-next-line no-control-regex
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

/** Escapes `& < > " '` and drops characters XML cannot hold. Newlines and tabs become spaces. */
export function escapeXml(value: string): string {
  return value
    .replace(INVALID_XML_CHARS, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const TEXT_ELEMENT = /<w:t(\s[^>]*)?>([^<]*)<\/w:t>/g;
const PLACEHOLDER = /\{(\w+)\}/g;

/**
 * Replaces `{key}` inside every `<w:t>` of `fragment` with the escaped value, in one pass (a
 * value that itself looks like `{key}` is never filled again). Unknown keys are left as they are.
 * A filled text keeps its spaces (`xml:space="preserve"`).
 */
export function fillPlaceholders(
  fragment: string,
  values: Readonly<Record<string, string | null | undefined>>,
): string {
  return fragment.replace(TEXT_ELEMENT, (whole, attrs: string | undefined, text: string) => {
    let changed = false;
    const filled = text.replace(PLACEHOLDER, (match, key: string) => {
      if (!Object.hasOwn(values, key)) return match;
      changed = true;
      return escapeXml(values[key] ?? '');
    });
    if (!changed) return whole;
    const keepAttrs = (attrs ?? '').replace(/\s*xml:space="[^"]*"/, '');
    return `<w:t${keepAttrs} xml:space="preserve">${filled}</w:t>`;
  });
}

/** Placeholders left anywhere in `xml` (for tests and a final check). */
export function placeholdersIn(xml: string): string[] {
  const found: string[] = [];
  for (const m of xml.matchAll(TEXT_ELEMENT)) {
    for (const p of (m[2] ?? '').matchAll(PLACEHOLDER)) found.push(p[1] ?? '');
  }
  return found;
}

/** A value the template must have; a missing one is a broken template. */
export function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`template: ${what} missing`);
  return value;
}

export interface Block {
  start: number;
  end: number;
  xml: string;
}

/**
 * Top-level `<tag>` elements of `xml` (nested elements of the same tag stay inside their
 * parent), with their positions.
 */
export function childBlocks(xml: string, tag: string): Block[] {
  const re = new RegExp(`<(/?)${tag}(?=[\\s>/])([^>]*?)(/?)>`, 'g');
  const out: Block[] = [];
  let depth = 0;
  let start = -1;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const closing = m[1] === '/';
    const selfClosing = m[3] === '/';
    if (closing) {
      depth--;
      if (depth === 0) out.push({ start, end: re.lastIndex, xml: xml.slice(start, re.lastIndex) });
    } else if (selfClosing) {
      if (depth === 0) out.push({ start: m.index, end: re.lastIndex, xml: m[0] });
    } else {
      if (depth === 0) start = m.index;
      depth++;
    }
  }
  return out;
}

/** Replaces blocks (sorted by position, not overlapping) with new text. */
export function spliceBlocks(xml: string, edits: readonly { block: Block; xml: string }[]): string {
  let out = '';
  let at = 0;
  for (const edit of edits.toSorted((a, b) => a.block.start - b.block.start)) {
    out += xml.slice(at, edit.block.start) + edit.xml;
    at = edit.block.end;
  }
  return out + xml.slice(at);
}

/** Cloned rows must not repeat Word's paragraph ids; they are optional, so drop them. */
export function stripParagraphIds(xml: string): string {
  return xml.replace(/\s+w14:(paraId|textId)="[0-9A-Fa-f]+"/g, '');
}
