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

const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** At least three, so a list item still streaming in ("-") doesn't flash up as a heading. */
const SETEXT = /^ {0,3}(={3,}|-{3,})[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^([ \t]*)([-*+]|(\d{1,9})([.)]))([ \t]*)(.*)$/;
const OPEN_FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const DELIMITER_ROW = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const PUNCTUATION = /^[!-/:-@[-`{-~]$/;
const WORD = /[\p{L}\p{N}]/u;
const AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/y;
const BARE_URL = /https?:\/\/[^\s<>]+/y;

/**
 * @param {string} text
 * @returns {Block[]}
 */
export function parseMarkdown(text) {
  return parseBlocks(text.replace(/\r\n?/g, "\n").split("\n")).blocks;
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
 */
function parseBlocks(lines) {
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
    const parsed = parseBlock(lines, i);
    blocks.push(parsed.block);
    i = parsed.next;
  }
  return { blocks, gap };
}

/**
 * @param {string[]} lines
 * @param {number} i
 * @returns {Parsed}
 */
function parseBlock(lines, i) {
  const line = lineAt(lines, i);
  const fence = openFence(line);
  if (fence) return parseFence(lines, i, fence);
  const heading = ATX.exec(line);
  if (heading) {
    const content = (heading[2] ?? "").replace(/(?:^|[ \t]+)#+$/, "").trim();
    const level = (heading[1] ?? "#").length;
    return { block: { type: "heading", level, children: parseInline(content) }, next: i + 1 };
  }
  if (RULE.test(line)) return { block: { type: "rule" }, next: i + 1 };
  if (QUOTE.test(line)) return parseQuote(lines, i);
  if (listMarker(line)) return parseList(lines, i);
  const align = tableAlign(lines, i);
  if (align) return parseTable(lines, i, align);
  return parseParagraph(lines, i);
}

/** Whether a line can end the paragraph above it without a blank line between them. */
function interrupts(/** @type {string[]} */ lines, /** @type {number} */ i) {
  const line = lineAt(lines, i);
  if (openFence(line) || ATX.test(line) || RULE.test(line) || QUOTE.test(line)) return true;
  const marker = listMarker(line);
  // A numbered line only starts a list here at 1, so "2024. was a good year" stays text.
  if (marker && marker.text.trim() && (marker.start === null || marker.start === 1)) return true;
  return tableAlign(lines, i) !== null;
}

/**
 * @param {string[]} lines
 * @param {number} i
 * @returns {Parsed}
 */
function parseParagraph(lines, i) {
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
    if (interrupts(lines, i)) break;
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
 * @returns {Parsed}
 */
function parseQuote(lines, i) {
  const inner = [];
  while (i < lines.length) {
    const line = lineAt(lines, i);
    const marker = QUOTE.exec(line);
    if (marker) inner.push(line.slice(marker[0].length));
    else if (line.trim() && inner.at(-1)?.trim() && !interrupts(lines, i)) inner.push(line);
    else break;
    i++;
  }
  return { block: { type: "quote", children: parseBlocks(inner).blocks }, next: i };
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
 * @returns {Parsed}
 */
function parseList(lines, start) {
  const first = /** @type {Marker} */ (listMarker(lineAt(lines, start)));
  /** @type {Block[][]} */
  const items = [];
  let tight = true;
  let i = start;
  for (;;) {
    const item = parseItem(lines, i, first);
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
 */
function parseItem(lines, start, first) {
  const marker = /** @type {Marker} */ (listMarker(lineAt(lines, start)));
  const body = [marker.text];
  let indent = marker.contentIndent;
  let end = start + 1;
  let i = start + 1;
  /** @param {{ next: number, sibling: boolean, blankBefore: boolean }} rest */
  const finish = (rest) => ({ ...parseBlocks(body), ...rest });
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
  /** Every row gets the header's columns: short rows are padded, long ones cut. */
  const cells = (/** @type {string} */ line) => {
    const raw = splitCells(line);
    return align.map((_, column) => parseInline(raw[column] ?? ""));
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
 * @param {string} text
 * @param {boolean} [links] False inside a link's text, where links can't nest.
 * @returns {Inline[]}
 */
function parseInline(text, links = true) {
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
      buffer = buffer.replace(/[ \t]+$/, "");
      emit({ type: "break" });
      i++;
      continue;
    }
    if (char === "`") {
      const span = codeSpan(text, i);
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
      const found = parseEmphasis(text, i, links);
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
      const found = parseLink(text, i);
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
 * @param {string} text
 * @param {number} i
 */
function codeSpan(text, i) {
  const size = runLength(text, i, "`");
  let j = i + size;
  while ((j = text.indexOf("`", j)) !== -1) {
    const length = runLength(text, j, "`");
    if (length === size) {
      let code = text.slice(i + size, j).replace(/\n/g, " ");
      if (code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
      return { node: /** @type {Inline} */ ({ type: "code", text: code }), end: j + length };
    }
    j += length;
  }
  return null;
}

/**
 * `*em*`, `_em_`, `**strong**`, `***both***` or `~~deleted~~`: an opening run with text right
 * after it, closed by a run of the same length with text right before it. Underscores inside a
 * word, as in snake_case, aren't emphasis.
 * @param {string} text
 * @param {number} i
 * @param {boolean} links
 * @returns {{ node: Inline, end: number } | null}
 */
function parseEmphasis(text, i, links) {
  const char = text.charAt(i);
  const size = runLength(text, i, char);
  if (size > 3 || (char === "~" && size !== 2)) return null;
  const after = text.charAt(i + size);
  if (!after || /\s/.test(after)) return null;
  if (char === "_" && WORD.test(text.charAt(i - 1))) return null;
  let j = i + size;
  while (j < text.length) {
    const here = text.charAt(j);
    if (here === "\\") {
      j += 2;
    } else if (here === "`") {
      j = codeSpan(text, j)?.end ?? j + runLength(text, j, "`");
    } else if (here === char) {
      const length = runLength(text, j, char);
      const closes =
        length === size &&
        !/\s/.test(text.charAt(j - 1)) &&
        !(char === "_" && WORD.test(text.charAt(j + length)));
      if (closes) {
        const children = parseInline(text.slice(i + size, j), links);
        return { node: wrapEmphasis(char, size, children), end: j + length };
      }
      j += length;
    } else j++;
  }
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
 * @param {string} text
 * @param {number} i
 * @returns {{ nodes: Inline[], end: number } | null}
 */
function parseLink(text, i) {
  const image = text[i] === "!";
  const open = image ? i + 1 : i;
  const close = closingBracket(text, open);
  if (close < 0 || text[close + 1] !== "(") return null;
  const target = destination(text, close + 2);
  if (!target) return null;
  const label = text.slice(open + 1, close);
  /** @type {Inline[]} */
  const children = image
    ? [{ type: "text", text: label || target.url }]
    : parseInline(label, false);
  const href = safeHref(target.url);
  return { nodes: href ? [{ type: "link", href, children }] : children, end: target.end };
}

/** The `]` matching the `[` at `open`, past escapes and code, or -1. */
function closingBracket(/** @type {string} */ text, /** @type {number} */ open) {
  let depth = 0;
  for (let j = open; j < text.length; j++) {
    const char = text[j];
    if (char === "\\") j++;
    else if (char === "`") j = (codeSpan(text, j)?.end ?? j + 1) - 1;
    else if (char === "[") depth++;
    else if (char === "]" && --depth === 0) return j;
  }
  return -1;
}

/**
 * A link's `(url "optional title")`, starting just after the `(`.
 * @param {string} text
 * @param {number} k
 * @returns {{ url: string, end: number } | null}
 */
function destination(text, k) {
  const skipSpace = () => {
    while (/[ \t\n]/.test(text.charAt(k))) k++;
  };
  skipSpace();
  let url;
  if (text[k] === "<") {
    const end = text.indexOf(">", k);
    if (end < 0) return null;
    url = text.slice(k + 1, end);
    if (/[\n<]/.test(url)) return null;
    k = end + 1;
  } else {
    const begin = k;
    let depth = 0;
    while (k < text.length) {
      const char = text.charAt(k);
      if (char === "\\") k++;
      else if (/\s/.test(char)) break;
      else if (char === "(") depth++;
      else if (char === ")" && depth-- === 0) break;
      k++;
    }
    url = text.slice(begin, k).replace(/\\([!-/:-@[-`{-~])/g, "$1");
  }
  skipSpace();
  const quote = text.charAt(k);
  if (quote === '"' || quote === "'" || quote === "(") {
    const end = text.indexOf(quote === "(" ? ")" : quote, k + 1);
    if (end < 0) return null;
    k = end + 1;
    skipSpace();
  }
  return text[k] === ")" ? { url, end: k + 1 } : null;
}

/** A bare address without the punctuation after it, or an unmatched `)` around it. */
function trimUrl(/** @type {string} */ url) {
  for (;;) {
    if (/[.,:;!?'"*_~]$/.test(url)) url = url.slice(0, -1);
    else if (url.endsWith(")") && count(url, "(") < count(url, ")")) url = url.slice(0, -1);
    else return url;
  }
}

function count(/** @type {string} */ text, /** @type {string} */ char) {
  return text.split(char).length - 1;
}
