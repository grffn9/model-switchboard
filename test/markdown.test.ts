import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMarkdown, plainText } from "../public/markdown.js";

const t = (text: string) => ({ type: "text", text });
const br = { type: "break" };
const code = (text: string) => ({ type: "code", text });
const strong = (...children: unknown[]) => ({ type: "strong", children });
const em = (...children: unknown[]) => ({ type: "em", children });
const del = (...children: unknown[]) => ({ type: "del", children });
const link = (href: string, ...children: unknown[]) => ({ type: "link", href, children });
const p = (...children: unknown[]) => ({ type: "paragraph", children });
const heading = (level: number, ...children: unknown[]) => ({ type: "heading", level, children });
const bullets = (tight: boolean, ...items: unknown[][]) => ({
  type: "list",
  ordered: false,
  start: null,
  tight,
  items,
});
const numbered = (start: number, tight: boolean, ...items: unknown[][]) => ({
  type: "list",
  ordered: true,
  start,
  tight,
  items,
});

/** The inline content of text that parses to a single paragraph. */
function inline(text: string) {
  const [block, ...rest] = parseMarkdown(text);
  assert.equal(rest.length, 0, "expected one paragraph");
  assert.ok(block && block.type === "paragraph", "expected a paragraph");
  return block.children;
}

test("headings take their level from the #s, drop closing #s, and need a space after them", () => {
  assert.deepEqual(parseMarkdown("# One\n## Two ##\n#### Option A: **Ledger**\n#hashtag"), [
    heading(1, t("One")),
    heading(2, t("Two")),
    heading(4, t("Option A: "), strong(t("Ledger"))),
    p(t("#hashtag")),
  ]);
});

test("a line underlined with = or - is a heading", () => {
  assert.deepEqual(parseMarkdown("Title\n===\n\nSub\n---"), [
    heading(1, t("Title")),
    heading(2, t("Sub")),
  ]);
});

test("bold, italic, bold italic, strikethrough and inline code", () => {
  assert.deepEqual(inline("**bold** *it* _it_ ***both*** ~~gone~~ `x * y`"), [
    strong(t("bold")),
    t(" "),
    em(t("it")),
    t(" "),
    em(t("it")),
    t(" "),
    strong(em(t("both"))),
    t(" "),
    del(t("gone")),
    t(" "),
    code("x * y"),
  ]);
});

test("emphasis nests, and code inside bold stays code", () => {
  assert.deepEqual(inline("**a *b* c** and **Typecheck:** Clean (`tsc --noEmit` passed)"), [
    strong(t("a "), em(t("b")), t(" c")),
    t(" and "),
    strong(t("Typecheck:")),
    t(" Clean ("),
    code("tsc --noEmit"),
    t(" passed)"),
  ]);
});

test("bold and italic that end together, start together or both nest", () => {
  const cases: [text: string, ...nodes: unknown[]][] = [
    ["**Always use *fast***", strong(t("Always use "), em(t("fast")))],
    ["*see **this***", em(t("see "), strong(t("this")))],
    ["***Note:* read this**", strong(em(t("Note:")), t(" read this"))],
    ["***Note:** read this*", em(strong(t("Note:")), t(" read this"))],
    ["***a* b *c***", strong(em(t("a")), t(" b "), em(t("c")))],
    ["***a** b *c* d*", em(strong(t("a")), t(" b "), em(t("c")), t(" d"))],
    ["__a _b___", strong(t("a "), em(t("b")))],
  ];
  for (const [text, ...nodes] of cases) {
    assert.deepEqual(inline(text), nodes, text);
    // Emphasis later in the line isn't drawn into it.
    assert.deepEqual(inline(`${text} or **b** *i*`), [
      ...nodes,
      t(" or "),
      strong(t("b")),
      t(" "),
      em(t("i")),
    ]);
  }
});

test("a run of three still closes a run of three, whatever is between them", () => {
  assert.deepEqual(inline("***both***"), [strong(em(t("both")))]);
  assert.deepEqual(inline("***a *b* c***"), [strong(em(t("a "), em(t("b")), t(" c")))]);
  assert.deepEqual(inline("***a* b***"), [strong(em(t("a* b")))]);
  assert.deepEqual(inline("**a *x ***b*** c**"), [strong(t("a *x "), strong(em(t("b"))), t(" c"))]);
});

test("unmatched asterisks around text stay as written", () => {
  for (const text of ["**a***", "***a**", "***a* b", "*a *b**", "**a *b", "x****", "****a****"]) {
    assert.deepEqual(inline(text), [t(text)], text);
  }
  assert.deepEqual(inline("**a \\*b***"), [t("**a *b***")]);
});

test("HTML inside bold and italic that end together is still text", () => {
  assert.deepEqual(inline("**<b>a</b> *<img src=x onerror=alert(1)>***"), [
    strong(t("<b>a</b> "), em(t("<img src=x onerror=alert(1)>"))),
  ]);
  assert.deepEqual(inline("**a *[b](javascript:alert(1))***"), [strong(t("a "), em(t("b")))]);
});

test("asterisks and underscores that aren't emphasis stay as written", () => {
  assert.deepEqual(inline("2 * 3 * 4 and snake_case_name and **unclosed"), [
    t("2 * 3 * 4 and snake_case_name and **unclosed"),
  ]);
});

test("backslash escapes show the character itself", () => {
  assert.deepEqual(inline("\\*not em\\* and \\`not code\\`"), [t("*not em* and `not code`")]);
});

test("single line breaks inside a paragraph are kept, and a blank line starts a new one", () => {
  assert.deepEqual(parseMarkdown("I have loaded it.\nWaiting.\n\nNext"), [
    p(t("I have loaded it."), br, t("Waiting.")),
    p(t("Next")),
  ]);
});

test("fenced code keeps its text exactly, with the language from the fence", () => {
  assert.deepEqual(
    parseMarkdown("Before\n\n```ts\nconst a = **b**;\n# not a heading\n```\nAfter\n~~~\nx\n~~~"),
    [
      p(t("Before")),
      { type: "code", lang: "ts", text: "const a = **b**;\n# not a heading" },
      p(t("After")),
      { type: "code", lang: "", text: "x" },
    ],
  );
});

test("a fence still streaming in runs to the end of the text", () => {
  assert.deepEqual(parseMarkdown("Here:\n```js\nlet x = 1;\n"), [
    p(t("Here:")),
    { type: "code", lang: "js", text: "let x = 1;" },
  ]);
});

test("bullet and numbered lists, nested by indentation", () => {
  const text = [
    "- **Feel:** calm",
    "- **References:**",
    "  - **Mercury:** cards",
    "  - Stripe",
    "3. three",
    "4. four",
    "",
    "Steps:",
    "1. First",
    "  - sub",
    "2. Second",
  ].join("\n");
  assert.deepEqual(parseMarkdown(text), [
    bullets(
      true,
      [p(strong(t("Feel:")), t(" calm"))],
      [
        p(strong(t("References:"))),
        bullets(true, [p(strong(t("Mercury:")), t(" cards"))], [p(t("Stripe"))]),
      ],
    ),
    numbered(3, true, [p(t("three"))], [p(t("four"))]),
    p(t("Steps:")),
    numbered(1, true, [p(t("First")), bullets(true, [p(t("sub"))])], [p(t("Second"))]),
  ]);
});

test("a blank line between items makes a list loose", () => {
  assert.deepEqual(parseMarkdown("- a\n\n- b"), [bullets(false, [p(t("a"))], [p(t("b"))])]);
  assert.deepEqual(parseMarkdown("- a\n- b"), [bullets(true, [p(t("a"))], [p(t("b"))])]);
});

test("a list can follow a paragraph line directly, but a year starting a line doesn't start one", () => {
  assert.deepEqual(parseMarkdown("Intro:\n- a\n- b"), [
    p(t("Intro:")),
    bullets(true, [p(t("a"))], [p(t("b"))]),
  ]);
  assert.deepEqual(parseMarkdown("In\n2024. it rained"), [p(t("In"), br, t("2024. it rained"))]);
});

test("a pipe table with alignment, inline formatting, escaped pipes and a short row", () => {
  const text = [
    "| Token | Light | Note |",
    "|:---|:---:|---:|",
    "| Background (`--bg`) | `#f9f9f6` | a \\| b |",
    "| Card | white |",
  ].join("\n");
  assert.deepEqual(parseMarkdown(text), [
    {
      type: "table",
      align: ["left", "center", "right"],
      head: [[t("Token")], [t("Light")], [t("Note")]],
      rows: [
        [[t("Background ("), code("--bg"), t(")")], [code("#f9f9f6")], [t("a | b")]],
        [[t("Card")], [t("white")], []],
      ],
    },
  ]);
});

test("without a delimiter row, pipes are just text", () => {
  assert.deepEqual(parseMarkdown("a | b\nc | d"), [p(t("a | b"), br, t("c | d"))]);
});

test("blockquotes and horizontal rules", () => {
  assert.deepEqual(parseMarkdown("> quoted **text**\n> more\n\n---\n\nafter"), [
    { type: "quote", children: [p(t("quoted "), strong(t("text")), br, t("more"))] },
    { type: "rule" },
    p(t("after")),
  ]);
});

test("links open only for web and mail addresses; anything else shows as its text", () => {
  assert.deepEqual(
    inline(
      "[docs](https://example.com/a_(b)) <https://x.dev> [mail](mailto:a@b.c) " +
        "[bad](javascript:alert(1)) [file](src/app.ts) ![logo](https://x.dev/l.png)",
    ),
    [
      link("https://example.com/a_(b)", t("docs")),
      t(" "),
      link("https://x.dev", t("https://x.dev")),
      t(" "),
      link("mailto:a@b.c", t("mail")),
      t(" bad file "),
      link("https://x.dev/l.png", t("logo")),
    ],
  );
});

test("bare web addresses become links, without the punctuation after them", () => {
  assert.deepEqual(inline("See https://example.com/path, or (https://x.dev/a)."), [
    t("See "),
    link("https://example.com/path", t("https://example.com/path")),
    t(", or ("),
    link("https://x.dev/a", t("https://x.dev/a")),
    t(")."),
  ]);
});

test("HTML in a reply is text, never markup", () => {
  assert.deepEqual(parseMarkdown("<script>alert(1)</script>\n\n<b>hi</b>"), [
    p(t("<script>alert(1)</script>")),
    p(t("<b>hi</b>")),
  ]);
});

test("an agent's restyle plan parses into its paragraphs, lists, headings and table", () => {
  const reply = [
    "I have loaded the `restyle-ui` prompt and completed the initial exploration:",
    "",
    "- **Baseline suite:** 31 test files, 428 tests passed.",
    "- **Typecheck:** Clean (`tsc --noEmit` passed).",
    "",
    "---",
    "",
    "## Restyle Plan",
    "",
    "### 1. Directions",
    "",
    "#### Option A: **Ledger** *(Recommended)*",
    "- **Feel:** Editorial and calm.",
    "- **References:**",
    "  - **Mercury / Wealthfront:** Spacious cards.",
    "",
    "| Token Role | Light Mode | Dark Mode |",
    "|---|---|---|",
    "| Background (`--bg`) | `#f9f9f6` (warm alabaster) | `#111412` |",
  ].join("\n");
  const blocks = parseMarkdown(reply);
  assert.deepEqual(
    blocks.map((block) => block.type),
    ["paragraph", "list", "rule", "heading", "heading", "heading", "list", "table"],
  );
  const table = blocks.at(-1);
  assert.ok(table?.type === "table");
  assert.deepEqual(table.align, [null, null, null]);
  assert.equal(table.rows.length, 1);
});

/** How many quotes and lists the most deeply nested block sits in. */
function nesting(blocks: ReturnType<typeof parseMarkdown>): number {
  const depths = blocks.map((block) => {
    if (block.type === "quote") return 1 + nesting(block.children);
    if (block.type === "list") return 1 + Math.max(...block.items.map(nesting));
    return 0;
  });
  return Math.max(0, ...depths);
}

test("quotes and lists nest up to 32 deep, and the markers past that are text", () => {
  const cases: [marker: string, rest: string][] = [
    [">", ">".repeat(3968)],
    ["+ ", "+ ".repeat(1968).trim()],
    ["1. ", "1. ".repeat(1968).trim()],
    ["> - ", "> - ".repeat(1984).trim()],
  ];
  for (const [marker, rest] of cases) {
    const depth = marker === "> - " ? 16 : 32;
    let blocks = parseMarkdown(marker.repeat(depth) + rest);
    assert.equal(nesting(blocks), 32, marker);
    for (let level = 0; level < 32; level++) {
      const [block] = blocks;
      assert.ok(block?.type === "quote" || block?.type === "list", marker);
      blocks = block.type === "quote" ? block.children : (block.items[0] ?? []);
    }
    assert.deepEqual(blocks, [p(t(rest))], marker);
  }
  assert.equal(nesting(parseMarkdown(`${"> ".repeat(32)}deep`)), 32);
});

test("lines nested too deep keep their breaks, and the text after them its formatting", () => {
  const deep = "> ".repeat(32);
  let blocks = parseMarkdown(`${deep}- one\n${deep}- two\n\n**after**`);
  assert.deepEqual(blocks[1], p(strong(t("after"))));
  while (blocks[0]?.type === "quote") blocks = blocks[0].children;
  assert.deepEqual(blocks, [p(t("- one"), br, t("- two"))]);
});

/** Unclosed backtick runs, each longer than the last, so none closes another. */
function growingRuns(size: number): string {
  let text = "[a";
  for (let run = 1; text.length < size; run++) text += ` ${"`".repeat(run)}`;
  return text;
}

const repeated = (unit: string) => (size: number) => unit.repeat(size / unit.length);

const SLOW_INPUTS: Record<string, (size: number) => string> = {
  "unclosed backtick runs": growingRuns,
  "one long backtick run in a bracket": (size) => `[${"`".repeat(size)}`,
  "unclosed emphasis": repeated("*a "),
  "unclosed emphasis of every kind": repeated("*a **b _c ~~d "),
  "one long run of asterisks": (size) => `a ${"*".repeat(size)}`,
  "a long run of asterisks inside bold": (size) => `**a *b ${"*".repeat(size)}c***`,
  "unclosed bold and italic in turn": repeated("***a **b *c "),
  "bold italic with only its first part closed": repeated("***a* "),
  "bold and italic that end together": repeated("**a *b*** "),
  "unclosed brackets": repeated("[a "),
  "unclosed links": repeated("[a]("),
  "unclosed links before spaces": (size) => "[a](".repeat(size / 8) + " ".repeat(size / 2),
  "closing brackets after a link": (size) => `https://a${")".repeat(size)}`,
  "spaces inside a heading": (size) => `# a${" ".repeat(size)}b`,
  "spaces inside a line before another": (size) => `a${" ".repeat(size)}b\nc`,
  "spaces in a line under a pipe": (size) => `a | b\n- | -${" ".repeat(size)}c`,
  "a wide table with short rows": (size) =>
    `${"a|".repeat(size / 8)}\n${"-|".repeat(size / 8)}\n${"|\n".repeat(size / 4)}`,
};

for (const [name, input] of Object.entries(SLOW_INPUTS)) {
  test(`parsing time grows in line with the length of ${name}`, () => {
    const time = (text: string) => {
      const start = performance.now();
      parseMarkdown(text);
      return performance.now() - start;
    };
    // Eight times the text takes about 8 times as long, or 64 times when each opener searches
    // the rest again. The best of a few tries leaves out pauses on a busy machine.
    const small = input(2_000);
    const large = input(16_000);
    const base = Math.max(5, Math.min(...Array.from({ length: 5 }, () => time(small))));
    let best = Infinity;
    for (let tries = 0; tries < 5 && best >= base * 24; tries++) best = Math.min(best, time(large));
    assert.ok(best < base * 24, `${best} ms for 8 times the text, against ${base} ms`);
  });
}

test("an unclosed opener leaves the emphasis, code and links after it as they were", () => {
  assert.deepEqual(inline("*a **b** [c [d](https://d.dev) ``e `f` https://g.dev/(h)))"), [
    t("*a "),
    strong(t("b")),
    t(" [c "),
    link("https://d.dev", t("d")),
    t(" ``e "),
    code("f"),
    t(" "),
    link("https://g.dev/(h)", t("https://g.dev/(h)")),
    t("))"),
  ]);
});

test("padding a table's short rows stops at 10,000 cells, and the rows keep their own cells", () => {
  const wide = (columns: number, rows: number) => {
    const text = [
      "|a".repeat(columns) + "|",
      "|-".repeat(columns) + "|",
      ...Array.from({ length: rows }, () => "| **x** |"),
    ].join("\n");
    const [table, ...rest] = parseMarkdown(text);
    assert.equal(rest.length, 0);
    assert.ok(table?.type === "table");
    assert.equal(table.head.length, columns);
    assert.equal(table.rows.length, rows);
    for (const row of table.rows) assert.deepEqual(row[0], [strong(t("x"))]);
    return table.rows.map((row) => row.length);
  };
  assert.deepEqual(wide(101, 100), Array(100).fill(101));
  assert.deepEqual(wide(4001, 5), [4001, 4001, 2001, 1, 1]);
});

test("headings and line breaks drop only the spaces, tabs and closing #s at their ends", () => {
  assert.deepEqual(
    parseMarkdown("# a  b \t##\t \n# a#\n# a # b\n# ##\n#\n#\t c\n\nd  e \t\nf\\  \ng"),
    [
      heading(1, t("a  b")),
      heading(1, t("a#")),
      heading(1, t("a # b")),
      heading(1),
      heading(1),
      heading(1, t("c")),
      p(t("d  e"), br, t("f"), br, t("g")),
    ],
  );
});

test("a reply's plain text keeps its words and drops the Markdown", () => {
  const reply = [
    "# Sorting",
    "Use [`sort()`](https://example.com) or  \n**sorted**.",
    "3. Copy\n4. Sort\n   - fast",
    "> Quoted",
    "```js\na.sort();\n```",
    "---",
    "| Name | Speed |\n| --- | --- |\n| Quick | *n log n* |",
  ].join("\n\n");
  assert.equal(
    plainText(reply),
    [
      "Sorting",
      "Use sort() or",
      "sorted.",
      "3. Copy",
      "4. Sort",
      "fast",
      "Quoted",
      "a.sort();",
      "Name, Speed",
      "Quick, n log n",
    ].join("\n"),
  );
});
