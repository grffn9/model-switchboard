/**
 * Markdown in model replies, parsed to plain objects and kept free of the DOM so it can be tested
 * in Node. It covers what models write: headings, emphasis, code, lists, tables, quotes, rules and
 * links. HTML is never markup here: it stays text, and only web and mail links become links.
 */

/**
 * @typedef {{ type: "text", text: string }
 *   | { type: "break" }
 *   | { type: "code", text: string }
 *   | { type: "strong" | "em" | "del", children: Inline[] }
 *   | { type: "link", href: string, children: Inline[] }} Inline
 */

/** @typedef {"left" | "center" | "right" | null} Align */

/**
 * @typedef {{ type: "heading", level: number, children: Inline[] }
 *   | { type: "paragraph", children: Inline[] }
 *   | { type: "code", lang: string, text: string }
 *   | { type: "list", ordered: boolean, start: number | null, tight: boolean, items: Block[][] }
 *   | { type: "quote", children: Block[] }
 *   | { type: "table", align: Align[], head: Inline[][], rows: Inline[][][] }
 *   | { type: "rule" }} Block
 */

/**
 * @typedef {object} Marker A list item's marker.
 * @property {number} indent Columns before the marker.
 * @property {number} contentIndent Columns before the item's text.
 * @property {string | null} bullet `-`, `*` or `+`; null when numbered.
 * @property {string | null} delimiter `.` or `)` after a number; null for a bullet.
 * @property {number | null} start The number, for a numbered item.
 * @property {string} text The item's first line, after the marker.
 */

/** @typedef {{ block: Block, next: number }} Parsed */

const ATX = /^ {0,3}(#{1,6})(?:[ \t](.*))?$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** At least three, so a list item still streaming in ("-") doesn't flash up as a heading. */
const SETEXT = /^ {0,3}(={3,}|-{3,})[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^([ \t]*)([-*+]|(\d{1,9})([.)]))([ \t]*)(.*)$/;
const OPEN_FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const DELIMITER_ROW = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?$/;
const PUNCTUATION = /^[!-/:-@[-`{-~]$/;
const WORD = /[\p{L}\p{N}]/u;
const AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/y;
const BARE_URL = /https?:\/\/[^\s<>]+/y;
/** How many quotes and lists can nest. Markers deeper than this stay text. */
const MAX_DEPTH = 32;
/** How many empty cells a table's short rows can be given. Rows after that stay short. */
const MAX_PADDING = 10_000;

/**
 * @param {string} text
 * @returns {Block[]}
 */
export function parseMarkdown(text) {
  return parseBlocks(text.replace(/\r\n?/g, "\n").split("\n"), 0).blocks;
}

/**
 * A reply's words without its Markdown, one block to a line, for reading out.
 * @param {string} text
 * @returns {string}
 */
export function plainText(text) {
  return parseMarkdown(text).map(blockText).filter(Boolean).join("\n");
}

/** @returns {string} */
function blockText(/** @type {Block} */ block) {
  switch (block.type) {
    case "heading":
    case "paragraph":
      return inlineText(block.children);
    case "code":
      return block.text;
    case "quote":
      return block.children.map(blockText).join("\n");
    case "list":
      return block.items
        .map((item, index) => {
          const number = block.ordered ? `${(block.start ?? 1) + index}. ` : "";
          return number + item.map(blockText).join("\n");
        })
        .join("\n");
    case "table":
      return [block.head, ...block.rows]
        .map((cells) => cells.map(inlineText).join(", "))
        .join("\n");
    default:
      return "";
  }
}

/** @returns {string} */
function inlineText(/** @type {Inline[]} */ children) {
  return children
    .map((node) => {
      if (node.type === "break") return "\n";
      return "text" in node ? node.text : inlineText(node.children);
    })
    .join("");
}

/** Only web and mail addresses become links; anything else, like `javascript:`, stays text. */
function safeHref(/** @type {string} */ url) {
  return /^(?:https?:\/\/|mailto:)/i.test(url) ? url : null;
}

// Blocks

/**
 * The blocks in some lines, and whether a blank line separates any two of them, which makes the
 * list item they sit in loose.
 * @param {string[]} lines
 * @param {number} depth How many quotes and lists the lines sit in.
 */
function parseBlocks(lines, depth) {
  /** @type {Block[]} */
  const blocks = [];
  let gap = false;
  let blank = false;
  let i = 0;
  while (i < lines.length) {
    if (!lineAt(lines, i).trim()) {
      blank = blocks.length > 0;
      i++;
      continue;
    }
    if (blank) gap = true;
    blank = false;
    const parsed = parseBlock(lines, i, depth);
    blocks.push(parsed.block);
    i = parsed.next;
  }
  return { blocks, gap };
}

/**
 * @param {string[]} lines
 * @param {number} i
 * @param {number} depth
 * @returns {Parsed}
 */
function parseBlock(lines, i, depth) {
  const line = lineAt(lines, i);
  const fence = openFence(line);
  if (fence) return parseFence(lines, i, fence);
  const heading = ATX.exec(line);
  if (heading) {
    const content = withoutClosingHashes(trimEndSpaces(heading[2] ?? "")).trim();
    const level = (heading[1] ?? "#").length;
    return { block: { type: "heading", level, children: parseInline(content) }, next: i + 1 };
  }
  if (RULE.test(line)) return { block: { type: "rule" }, next: i + 1 };
  const nests = depth < MAX_DEPTH;
  if (nests && QUOTE.test(line)) return parseQuote(lines, i, depth);
  if (nests && listMarker(line)) return parseList(lines, i, depth);
  const align = tableAlign(lines, i);
  if (align) return parseTable(lines, i, align);
  return parseParagraph(lines, i, nests);
}

/**
 * Text without the spaces and tabs at its end. A pattern like `/[ \t]+$/` would try again from
 * every space of a long run that has something after it.
 */
function trimEndSpaces(/** @type {string} */ text) {
  let end = text.length;
  while (text[end - 1] === " " || text[end - 1] === "\t") end--;
  return text.slice(0, end);
}

/** A heading's text without the `#`s that close it, which need a space before them. */
function withoutClosingHashes(/** @type {string} */ text) {
  let end = text.length;
  while (text[end - 1] === "#") end--;
  return end === 0 || /[ \t]/.test(text.charAt(end - 1)) ? text.slice(0, end) : text;
}

/**
 * Whether a line can end the paragraph above it without a blank line between them.
 * @param {string[]} lines
 * @param {number} i
 * @param {boolean} [nests] False where quotes and lists are too deep to be more than text.
 */
function interrupts(lines, i, nests = true) {
  const line = lineAt(lines, i);
  if (openFence(line) || ATX.test(line) || RULE.test(line)) return true;
  if (nests && QUOTE.test(line)) return true;
  const marker = nests ? listMarker(line) : null;
  // A numbered line only starts a list here at 1, so "2024. was a good year" stays text.
  if (marker && marker.text.trim() && (marker.start === null || marker.start === 1)) return true;
  return tableAlign(lines, i) !== null;
}

/**
 * @param {string[]} lines
 * @param {number} i
 * @param {boolean} nests
 * @returns {Parsed}
 */
function parseParagraph(lines, i, nests) {
  const text = [lineAt(lines, i).trim()];
  i++;
  while (i < lines.length && lineAt(lines, i).trim()) {
    const underline = SETEXT.exec(lineAt(lines, i));
    if (underline) {
      const level = underline[1]?.startsWith("=") ? 1 : 2;
      return {
        block: { type: "heading", level, children: parseInline(text.join("\n")) },
        next: i + 1,
      };
    }
    if (interrupts(lines, i, nests)) break;
    text.push(lineAt(lines, i).trim());
    i++;
  }
  return { block: { type: "paragraph", children: parseInline(text.join("\n")) }, next: i };
}

/** @param {string} line */
function openFence(line) {
  const match = OPEN_FENCE.exec(line);
  if (!match) return null;
  const [, indent = "", fence = "", rest = ""] = match;
  const info = rest.trim();
  // A backtick in the info string means this is inline code, like ```a```.
  if (fence.startsWith("`") && info.includes("`")) return null;
  return {
    indent: indent.length,
    char: fence.charAt(0),
    size: fence.length,
    lang: info.split(/\s+/)[0] ?? "",
  };
}

/**
 * Code runs to its closing fence or, while a reply is still streaming in, to the end.
 * @param {string[]} lines
 * @param {number} i
 * @param {{ indent: number, char: string, size: number, lang: string }} fence
 * @returns {Parsed}
 */
function parseFence(lines, i, fence) {
  const code = [];
  let j = i + 1;
  let closed = false;
  for (; j < lines.length; j++) {
    const close = CLOSE_FENCE.exec(lineAt(lines, j))?.[1];
    if (close?.startsWith(fence.char) && close.length >= fence.size) {
      closed = true;
      break;
    }
    code.push(stripIndent(lineAt(lines, j), fence.indent));
  }
  if (!closed) while (code.length && !code.at(-1)?.trim()) code.pop();
  return {
    block: { type: "code", lang: fence.lang, text: code.join("\n") },
    next: closed ? j + 1 : j,
  };
}

/**
 * Quoted lines, plus unquoted lines that carry on a quoted paragraph.
 * @param {string[]} lines
 * @param {number} i
 * @param {number} depth
 * @returns {Parsed}
 */
function parseQuote(lines, i, depth) {
  const inner = [];
  while (i < lines.length) {
    const line = lineAt(lines, i);
    const marker = QUOTE.exec(line);
    if (marker) inner.push(line.slice(marker[0].length));
    else if (line.trim() && inner.at(-1)?.trim() && !interrupts(lines, i)) inner.push(line);
    else break;
    i++;
  }
  return { block: { type: "quote", children: parseBlocks(inner, depth + 1).blocks }, next: i };
}

/**
 * @param {string} line
 * @returns {Marker | null}
 */
function listMarker(line) {
  const match = ITEM.exec(line);
  if (!match) return null;
  const [, lead = "", mark = "", digits, delimiter, space = "", text = ""] = match;
  if (text && !space) return null;
  const indent = columns(lead);
  const gap = columns(space);
  return {
    indent,
    contentIndent: indent + mark.length + (text && gap <= 4 ? gap : 1),
    bullet: digits === undefined ? mark : null,
    delimiter: delimiter ?? null,
    start: digits === undefined ? null : Number(digits),
    text,
  };
}

/** Same list: the same bullet, or numbers with the same `.` or `)` after them. */
function sameKind(/** @type {Marker} */ a, /** @type {Marker} */ b) {
  return a.bullet === b.bullet && a.delimiter === b.delimiter;
}

/**
 * @param {string[]} lines
 * @param {number} start
 * @param {number} depth
 * @returns {Parsed}
 */
function parseList(lines, start, depth) {
  const first = /** @type {Marker} */ (listMarker(lineAt(lines, start)));
  /** @type {Block[][]} */
  const items = [];
  let tight = true;
  let i = start;
  for (;;) {
    const item = parseItem(lines, i, first, depth);
    items.push(item.blocks);
    if (item.gap) tight = false;
    i = item.next;
    if (!item.sibling) break;
    if (item.blankBefore) tight = false;
  }
  const block = {
    type: /** @type {const} */ ("list"),
    ordered: first.start !== null,
    start: first.start,
    tight,
    items,
  };
  return { block, next: i };
}

/**
 * One list item: its marker line, the lines indented under it, and lines that carry on its text.
 * Lines indented less than its text but more than its marker still belong to it, since models
 * often indent nested lists by two spaces under "1.".
 * @param {string[]} lines
 * @param {number} start
 * @param {Marker} first The list's first marker, which every sibling item matches.
 * @param {number} depth
 */
function parseItem(lines, start, first, depth) {
  const marker = /** @type {Marker} */ (listMarker(lineAt(lines, start)));
  const body = [marker.text];
  let indent = marker.contentIndent;
  let end = start + 1;
  let i = start + 1;
  /** @param {{ next: number, sibling: boolean, blankBefore: boolean }} rest */
  const finish = (rest) => ({ ...parseBlocks(body, depth + 1), ...rest });
  while (i < lines.length) {
    const line = lineAt(lines, i);
    if (!line.trim()) {
      i++;
      continue;
    }
    const blankBefore = i > end;
    const lineIndent = columns(/^[ \t]*/.exec(line)?.[0] ?? "");
    const next = listMarker(line);
    let text;
    if (lineIndent >= indent) text = stripIndent(line, indent);
    else if (next && sameKind(next, first) && !RULE.test(line)) {
      return finish({ next: i, sibling: true, blankBefore });
    } else if (lineIndent > marker.indent) {
      if (body.length === 1) indent = lineIndent;
      text = stripIndent(line, lineIndent);
    } else if (!blankBefore && !next && !interrupts(lines, i)) {
      // Carries on the item's text. A numbered line never does, so "3. three" after a bullet
      // list starts a list of its own.
      text = line.trim();
    } else break;
    for (; end < i; end++) body.push("");
    body.push(text);
    i++;
    end = i;
  }
  return finish({ next: end, sibling: false, blankBefore: false });
}

/**
 * Column alignments when a line and the delimiter row under it start a table, or null.
 * @param {string[]} lines
 * @param {number} i
 * @returns {Align[] | null}
 */
function tableAlign(lines, i) {
  const header = lineAt(lines, i);
  const delimiter = lines[i + 1];
  if (delimiter === undefined || !header.includes("|") || !DELIMITER_ROW.test(delimiter)) {
    return null;
  }
  const marks = splitCells(delimiter);
  if (marks.length !== splitCells(header).length) return null;
  return marks.map((mark) => {
    if (mark.startsWith(":")) return mark.endsWith(":") ? "center" : "left";
    return mark.endsWith(":") ? "right" : null;
  });
}

/**
 * @param {string[]} lines
 * @param {number} i
 * @param {Align[]} align
 * @returns {Parsed}
 */
function parseTable(lines, i, align) {
  let padding = MAX_PADDING;
  /** Every row gets the header's columns: short rows are padded, up to a limit, long ones cut. */
  const cells = (/** @type {string} */ line) => {
    const row = splitCells(line)
      .slice(0, align.length)
      .map((cell) => parseInline(cell));
    for (; row.length < align.length && padding > 0; padding--) row.push([]);
    return row;
  };
  const head = cells(lineAt(lines, i));
  const rows = [];
  let j = i + 2;
  while (j < lines.length && lineAt(lines, j).includes("|") && lineAt(lines, j).trim()) {
    rows.push(cells(lineAt(lines, j)));
    j++;
  }
  return { block: { type: "table", align, head, rows }, next: j };
}

/** A row's cells, split on pipes that aren't escaped as `\|`. */
function splitCells(/** @type {string} */ line) {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells = [];
  let cell = "";
  for (let i = 0; i < row.length; i++) {
    if (row[i] === "\\" && row[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (row[i] === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += row[i];
  }
  cells.push(cell.trim());
  return cells;
}

/** Width of leading whitespace, with tabs to the next multiple of 4. */
function columns(/** @type {string} */ space) {
  let width = 0;
  for (const char of space) width += char === "\t" ? 4 - (width % 4) : 1;
  return width;
}

/** A line without up to `width` columns of its leading whitespace. */
function stripIndent(/** @type {string} */ line, /** @type {number} */ width) {
  let column = 0;
  let i = 0;
  while (i < line.length && column < width && (line[i] === " " || line[i] === "\t")) {
    column += line[i] === "\t" ? 4 - (column % 4) : 1;
    i++;
  }
  return " ".repeat(Math.max(0, column - width)) + line.slice(i);
}

function lineAt(/** @type {string[]} */ lines, /** @type {number} */ i) {
  return lines[i] ?? "";
}

// Inline

/**
 * Some inline text and what earlier searches of it found. An opener that is never closed would
 * otherwise have every opener after it search the same text to its end again.
 */
class Source {
  /** @type {Map<number, number[]> | null} Where each length of backtick run starts, in order. */
  #backticks = null;
  /** @type {Map<string, Set<number>>} By state of the search, the places no closing run follows. */
  #unclosed = new Map();
  /** @type {Map<number, number>} The `]` for each `[` searched from or past, or -1. */
  #brackets = new Map();
  /** @type {Map<number, number>} Where an address starting at each place ends. */
  #addresses = new Map();
  /** @type {Map<string, { from: number, at: number }>} The last search for each character. */
  #found = new Map();
  /** The last stretch of spaces skipped. */
  #space = { from: 0, to: 0 };

  /** @param {string} text */
  constructor(text) {
    this.text = text;
  }

  /** The next run of exactly `size` backticks from `from`, which isn't inside a run, or -1. */
  backticks(/** @type {number} */ size, /** @type {number} */ from) {
    if (!this.#backticks) {
      this.#backticks = new Map();
      for (const { 0: run, index } of this.text.matchAll(/`+/g)) {
        const starts = this.#backticks.get(run.length);
        if (starts) starts.push(index);
        else this.#backticks.set(run.length, [index]);
      }
    }
    const starts = this.#backticks.get(size) ?? [];
    let low = 0;
    let high = starts.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((starts[middle] ?? 0) < from) low = middle + 1;
      else high = middle;
    }
    return starts[low] ?? -1;
  }

  /** The places already known to have no closing run after them, for a search in some state. */
  unclosed(/** @type {string} */ state) {
    const places = this.#unclosed.get(state) ?? new Set();
    this.#unclosed.set(state, places);
    return places;
  }

  /** The `]` matching the `[` at `open`, past escapes and code, or -1. */
  closingBracket(/** @type {number} */ open) {
    const known = this.#brackets.get(open);
    if (known !== undefined) return known;
    const { text } = this;
    const opened = [];
    for (let j = open; j < text.length; j++) {
      const char = text[j];
      if (char === "\\") j++;
      else if (char === "`") j = this.#pastCode(j) - 1;
      else if (char === "[") opened.push(j);
      else if (char === "]") {
        this.#brackets.set(opened.pop() ?? open, j);
        if (!opened.length) return j;
      }
    }
    for (const place of opened) this.#brackets.set(place, -1);
    return -1;
  }

  /** Past the code at `i`. When its run is never closed, a shorter end of the run may be. */
  #pastCode(/** @type {number} */ i) {
    const run = runLength(this.text, i, "`");
    for (let size = run; size > 0; size--) {
      const close = this.backticks(size, i + run);
      if (close >= 0) return close + size;
    }
    return i + run;
  }

  /** Where the address starting at `begin` ends: at a space or a `)` it didn't open. */
  addressEnd(/** @type {number} */ begin) {
    const known = this.#addresses.get(begin);
    if (known !== undefined) return known;
    const { text } = this;
    // What follows each "(" could be the address of a link inside this one, so note its end too.
    const begun = [begin];
    let k = begin;
    for (; k < text.length; k++) {
      const char = text.charAt(k);
      if (char === "\\") k++;
      else if (/\s/.test(char)) break;
      else if (char === "(") begun.push(k + 1);
      else if (char === ")") {
        this.#addresses.set(begun.pop() ?? begin, k);
        if (!begun.length) return k;
      }
    }
    for (const place of begun) this.#addresses.set(place, k);
    return k;
  }

  /** The next `char` from `from`, or -1. */
  indexOf(/** @type {string} */ char, /** @type {number} */ from) {
    const last = this.#found.get(char);
    if (last && last.from <= from && (last.at < 0 || last.at >= from)) return last.at;
    const at = this.text.indexOf(char, from);
    this.#found.set(char, { from, at });
    return at;
  }

  /** The first place from `from` that isn't a space, tab or line break. */
  skipSpace(/** @type {number} */ from) {
    if (from >= this.#space.from && from < this.#space.to) return this.#space.to;
    let to = from;
    while (/[ \t\n]/.test(this.text.charAt(to))) to++;
    this.#space = { from, to };
    return to;
  }
}

/**
 * @param {string} text
 * @param {boolean} [links] False inside a link's text, where links can't nest.
 * @returns {Inline[]}
 */
function parseInline(text, links = true) {
  const source = new Source(text);
  /** @type {Inline[]} */
  const nodes = [];
  let buffer = "";
  const flush = () => {
    if (buffer) push(nodes, { type: "text", text: buffer });
    buffer = "";
  };
  /** @param {Inline[]} found */
  const emit = (...found) => {
    flush();
    for (const node of found) push(nodes, node);
  };
  let i = 0;
  while (i < text.length) {
    const char = text.charAt(i);
    const next = text.charAt(i + 1);
    if (char === "\\" && next === "\n") {
      emit({ type: "break" });
      i += 2;
      continue;
    }
    if (char === "\\" && PUNCTUATION.test(next)) {
      buffer += next;
      i += 2;
      continue;
    }
    if (char === "\n") {
      buffer = trimEndSpaces(buffer);
      emit({ type: "break" });
      i++;
      continue;
    }
    if (char === "`") {
      const span = codeSpan(source, i);
      if (span) {
        emit(span.node);
        i = span.end;
      } else {
        const run = runLength(text, i, "`");
        buffer += text.slice(i, i + run);
        i += run;
      }
      continue;
    }
    if (char === "*" || char === "_" || char === "~") {
      const found = parseEmphasis(source, i, links);
      if (found) {
        emit(found.node);
        i = found.end;
      } else {
        // The whole run is literal, so "**unclosed" isn't retried as "*unclosed".
        const run = runLength(text, i, char);
        buffer += text.slice(i, i + run);
        i += run;
      }
      continue;
    }
    if (links && char === "<") {
      AUTOLINK.lastIndex = i;
      const match = AUTOLINK.exec(text);
      if (match) {
        const url = match[1] ?? "";
        emit({ type: "link", href: url, children: [{ type: "text", text: url }] });
        i = AUTOLINK.lastIndex;
        continue;
      }
    }
    if (links && (char === "[" || (char === "!" && next === "["))) {
      const found = parseLink(source, i);
      if (found) {
        emit(...found.nodes);
        i = found.end;
        continue;
      }
    }
    if (links && char === "h" && !WORD.test(text.charAt(i - 1))) {
      BARE_URL.lastIndex = i;
      const url = trimUrl(BARE_URL.exec(text)?.[0] ?? "");
      if (/^https?:\/\/./.test(url)) {
        emit({ type: "link", href: url, children: [{ type: "text", text: url }] });
        i += url.length;
        continue;
      }
    }
    buffer += char;
    i++;
  }
  flush();
  return nodes;
}

/** Adds a node, joining it to the text before it. */
function push(/** @type {Inline[]} */ nodes, /** @type {Inline} */ node) {
  const last = nodes.at(-1);
  if (node.type === "text" && last?.type === "text") last.text += node.text;
  else nodes.push(node);
}

function runLength(
  /** @type {string} */ text,
  /** @type {number} */ i,
  /** @type {string} */ char,
) {
  let size = 0;
  while (text[i + size] === char) size++;
  return size;
}

/**
 * Code between backtick runs of the same length, or null when the run is never closed.
 * @param {Source} source
 * @param {number} i
 */
function codeSpan(source, i) {
  const { text } = source;
  const size = runLength(text, i, "`");
  const close = source.backticks(size, i + size);
  if (close < 0) return null;
  let code = text.slice(i + size, close).replace(/\n/g, " ");
  if (code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
  return { node: /** @type {Inline} */ ({ type: "code", text: code }), end: close + size };
}

/** Whether the run of `char` at `i` can open emphasis: text follows it, and no `_` in a word. */
function canOpen(
  /** @type {string} */ text,
  /** @type {number} */ i,
  /** @type {number} */ size,
  /** @type {string} */ char,
) {
  const after = text.charAt(i + size);
  return after !== "" && !/\s/.test(after) && !(char === "_" && WORD.test(text.charAt(i - 1)));
}

/** Whether the run of `char` at `i` can close emphasis: text precedes it, and no `_` in a word. */
function canClose(
  /** @type {string} */ text,
  /** @type {number} */ i,
  /** @type {number} */ size,
  /** @type {string} */ char,
) {
  return !/\s/.test(text.charAt(i - 1)) && !(char === "_" && WORD.test(text.charAt(i + size)));
}

/**
 * `*em*`, `_em_`, `**strong**`, `***both***` or `~~deleted~~`: an opening run with text right
 * after it, closed by a run of the same length with text right before it. Underscores inside a
 * word, as in snake_case, aren't emphasis. Bold and italic can also share a run of three where
 * they end together, as in `**a *b***`, or start together, as in `***a* b**`.
 * @param {Source} source
 * @param {number} i
 * @param {boolean} links
 * @returns {{ node: Inline, end: number } | null}
 */
function parseEmphasis(source, i, links) {
  const { text } = source;
  const char = text.charAt(i);
  const size = runLength(text, i, char);
  if (size > 3 || (char === "~" && size !== 2)) return null;
  if (!canOpen(text, i, size, char)) return null;
  const begin = i + size;
  /** How much of the opening run is still to close. */
  let left = size;
  /** The run that closed the first part of an opening run of three. */
  let split = null;
  /** The lengths of the runs opened since and not closed, outermost first, each at most once. */
  let inner = "";
  // Whether a closing run follows a place depends only on the place and these, so what one
  // search finds holds for every later one that gets there with the same.
  const unclosed = () => source.unclosed(`${char}${size} ${left} ${inner}`);
  let known = unclosed();
  /** @type {[places: Set<number>, place: number][]} */
  const passed = [];
  /** Emphasis whose text ends at `to`, closed by a run that ends at `end`. */
  const close = (/** @type {number} */ to, /** @type {number} */ end) => {
    if (!split) {
      return { node: wrapEmphasis(char, size, parseInline(text.slice(begin, to), links)), end };
    }
    const first = parseInline(text.slice(begin, split.at), links);
    const rest = parseInline(text.slice(split.at + split.length, to), links);
    const children = [wrapEmphasis(char, split.length, first), ...rest];
    return { node: wrapEmphasis(char, left, children), end };
  };
  let j = begin;
  while (j < text.length) {
    const here = text.charAt(j);
    if (here === "\\" || here === "`" || here === char) {
      if (known.has(j)) break;
      passed.push([known, j]);
    }
    if (here === "\\") {
      j += 2;
    } else if (here === "`") {
      const run = runLength(text, j, "`");
      const end = source.backticks(run, j + run);
      j = (end < 0 ? j : end) + run;
    } else if (here === char) {
      const length = runLength(text, j, char);
      const closes = length <= 3 && canClose(text, j, length, char);
      const opened = inner.indexOf(String(length));
      if (closes && opened >= 0) {
        inner = inner.slice(0, opened);
      } else if (closes && length === left) {
        return close(j, j + length);
      } else if (closes && length === 3 && inner.includes(String(3 - left))) {
        // The run closes the inner emphasis, whose part of it stays in the text, and then this.
        return close(j + 3 - left, j + 3);
      } else if (closes && length === size) {
        split = null;
        return close(j, j + length);
      } else if (closes && left === 3) {
        split = { at: j, length };
        left -= length;
        inner = "";
      } else if (
        char !== "~" &&
        length <= 3 &&
        length !== size &&
        opened < 0 &&
        canOpen(text, j, length, char)
      ) {
        inner += length;
      }
      known = unclosed();
      j += length;
    } else j++;
  }
  for (const [places, place] of passed) places.add(place);
  return null;
}

/**
 * @param {string} char
 * @param {number} size
 * @param {Inline[]} children
 * @returns {Inline}
 */
function wrapEmphasis(char, size, children) {
  if (char === "~") return { type: "del", children };
  if (size === 1) return { type: "em", children };
  if (size === 2) return { type: "strong", children };
  return { type: "strong", children: [{ type: "em", children }] };
}

/**
 * `[text](url)` or `![alt](url)`. An image shows as a link to it, since the page loads no
 * outside images. A link to anything but a web or mail address shows only its text.
 * @param {Source} source
 * @param {number} i
 * @returns {{ nodes: Inline[], end: number } | null}
 */
function parseLink(source, i) {
  const { text } = source;
  const image = text[i] === "!";
  const open = image ? i + 1 : i;
  const close = source.closingBracket(open);
  if (close < 0 || text[close + 1] !== "(") return null;
  const target = destination(source, close + 2);
  if (!target) return null;
  const label = text.slice(open + 1, close);
  /** @type {Inline[]} */
  const children = image
    ? [{ type: "text", text: label || target.url }]
    : parseInline(label, false);
  const href = safeHref(target.url);
  return { nodes: href ? [{ type: "link", href, children }] : children, end: target.end };
}

/**
 * A link's `(url "optional title")`, starting just after the `(`.
 * @param {Source} source
 * @param {number} k
 * @returns {{ url: string, end: number } | null}
 */
function destination(source, k) {
  const { text } = source;
  let begin = source.skipSpace(k);
  let end;
  const bracketed = text[begin] === "<";
  if (bracketed) {
    end = source.indexOf(">", begin);
    if (end < 0) return null;
    begin++;
    if (/[\n<]/.test(text.slice(begin, end))) return null;
    k = end + 1;
  } else {
    end = source.addressEnd(begin);
    k = end;
  }
  k = source.skipSpace(k);
  const quote = text.charAt(k);
  if (quote === '"' || quote === "'" || quote === "(") {
    const close = source.indexOf(quote === "(" ? ")" : quote, k + 1);
    if (close < 0) return null;
    k = source.skipSpace(close + 1);
  }
  if (text[k] !== ")") return null;
  const url = text.slice(begin, end);
  return { url: bracketed ? url : url.replace(/\\([!-/:-@[-`{-~])/g, "$1"), end: k + 1 };
}

/** A bare address without the punctuation after it, or an unmatched `)` around it. */
function trimUrl(/** @type {string} */ url) {
  let unmatched = count(url, ")") - count(url, "(");
  let end = url.length;
  for (; end > 0; end--) {
    const last = url.charAt(end - 1);
    if (last === ")" && unmatched > 0) unmatched--;
    else if (!/[.,:;!?'"*_~]/.test(last)) break;
  }
  return url.slice(0, end);
}

function count(/** @type {string} */ text, /** @type {string} */ char) {
  return text.split(char).length - 1;
}
