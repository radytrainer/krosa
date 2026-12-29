const DROPPED = 'script, style, noscript, title, object, iframe, template';
const HEADINGS = 'h1, h2, h3, h4, h5, h6';
const BLOCKS = `${HEADINGS}, p, div, ul, ol, li, dl, dt, dd, blockquote, pre, hr, address, article, aside, section, header, footer, main, nav, figure, figcaption, details, summary, form, fieldset, table, caption`;
/** Between the cells of a row, also around an empty one: "10 | | 30". */
const SEPARATOR = ' | ';
/** Spreadsheets give a last cell that spans everything to the right. */
const MAX_SPAN = 50;

function unwrap(el: Element) {
  el.replaceWith(...el.childNodes);
}

/** Loose `tr`, `td` and `th`, as part of a table is copied, into a table of their own. */
function wrapLooseCells(root: DocumentFragment, doc: Document) {
  let table: HTMLTableElement | null = null;
  let row: HTMLTableRowElement | null = null;
  for (const el of [...root.children]) {
    const cell = el.matches('td, th');
    if (!cell && !el.matches('tr, thead, tbody, tfoot')) {
      if (!el.matches('meta, link, colgroup, col')) table = row = null;
      continue;
    }
    if (!table) {
      table = doc.createElement('table');
      el.before(table);
    }
    if (cell) {
      if (!row) {
        row = doc.createElement('tr');
        table.append(row);
      }
      row.append(el);
    } else {
      row = null;
      table.append(el);
    }
  }
}

/** The cells of each row by column: null where a merged cell of this row or one above goes on. */
function grid(table: HTMLTableElement): (HTMLTableCellElement | null)[][] {
  /** Per column, how many more rows a cell from above takes. */
  const taken: number[] = [];
  return [...table.rows].map((row) => {
    const columns: (HTMLTableCellElement | null)[] = [];
    const skipTaken = () => {
      while ((taken[columns.length] ?? 0) > 0) {
        taken[columns.length]! -= 1;
        columns.push(null);
      }
    };
    for (const cell of row.cells) {
      skipTaken();
      for (let i = 0; i < Math.min(cell.colSpan, MAX_SPAN); i++) {
        taken[columns.length] = cell.rowSpan - 1;
        columns.push(i === 0 ? cell : null);
      }
    }
    skipTaken();
    return columns;
  });
}

/** What a cell holds, on one line; bold, links and the like stay. */
function flatten(cell: HTMLElement, doc: Document) {
  for (const br of cell.querySelectorAll('br')) br.replaceWith(' ');
  for (const block of cell.querySelectorAll(BLOCKS)) {
    block.before(' ');
    block.after(' ');
    unwrap(block);
  }
  const texts = doc.createTreeWalker(cell, 4 /* NodeFilter.SHOW_TEXT */);
  while (texts.nextNode()) {
    const node = texts.currentNode;
    node.nodeValue = (node.nodeValue ?? '').replace(/\s+/g, ' ');
  }
}

/** A comment has no tables: each row becomes a line, with something between its cells. */
function tableToLines(table: HTMLTableElement, doc: Document) {
  const rows = grid(table);
  const lines: Element[] = table.caption ? [doc.createElement('p')] : [];
  if (table.caption) lines[0]!.append(...table.caption.childNodes);
  const oneColumn = rows.every((columns) => columns.length <= 1);
  for (const columns of rows) {
    if (oneColumn) {
      // Nothing to keep apart, so paragraphs and lists in the cell can stay.
      const box = doc.createElement('div');
      if (columns[0]) box.append(...columns[0].childNodes);
      lines.push(box);
      continue;
    }
    const line = doc.createElement('p');
    columns.forEach((cell, i) => {
      if (i > 0) line.append(SEPARATOR);
      if (!cell) return;
      flatten(cell, doc);
      line.append(...cell.childNodes);
    });
    lines.push(line);
  }
  table.replaceWith(...lines);
}

/**
 * Pasted HTML with what the editor's own parser would lose: tables become lines, and a heading in a
 * list item becomes a paragraph of it. What a comment may hold is still decided by the editor's
 * schema afterwards. The HTML is read into a document that runs no script and loads nothing.
 */
export function pastedHtml(html: string): string {
  const doc = new DOMParser().parseFromString('', 'text/html');
  // A template keeps loose table cells, which a page's body would drop.
  const template = doc.createElement('template');
  template.innerHTML = html;
  const root = template.content;
  for (const el of root.querySelectorAll(DROPPED)) el.remove();

  wrapLooseCells(root, doc);
  // The inner tables first: they are lines by the time the cell around them is read.
  const tables = [...root.querySelectorAll('table')].reverse();
  for (const table of tables) tableToLines(table, doc);
  if (tables.length > 0) {
    // Another editor's note on how the copied part was nested, which is no longer true.
    for (const el of root.querySelectorAll('[data-pm-slice]')) el.removeAttribute('data-pm-slice');
  }

  for (const heading of root.querySelectorAll(`li :is(${HEADINGS})`)) {
    const p = doc.createElement('p');
    p.append(...heading.childNodes);
    heading.replaceWith(p);
  }
  return template.innerHTML;
}
