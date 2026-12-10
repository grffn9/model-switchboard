import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

/** The stylesheet's plain rules as [selectors, declarations], comments removed. */
async function rules() {
  const css = await readFile(
    path.resolve(import.meta.dirname, "..", "public", "styles.css"),
    "utf8",
  );
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    // Split on the commas between selectors, not those inside :where(…) or :not(…).
    selectors: (match[1] as string).split(/,(?![^(]*\))/).map((selector) => selector.trim()),
    body: match[2] as string,
  }));
}

/** A custom property's value from a rule body, or undefined. */
function token(body: string, name: string) {
  return new RegExp(`${name}:\\s*([^;]+);`).exec(body)?.[1]?.trim();
}

/** WCAG relative luminance of a #rrggbb color. */
function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

// A finished chat's light used to be the same orange as the running pulse, minus the pulse,
// which was hard to tell apart. It now has its own color, kept off the accent.
test("a finished chat's light is the done color, not the running orange", async () => {
  const all = await rules();
  const fills = (selector: string) =>
    all
      .filter((rule) => rule.selectors.includes(selector))
      .map((rule) => /background:\s*([^;]+);/.exec(rule.body)?.[1]?.trim())
      .filter(Boolean);
  assert.deepEqual(fills(".dot.unread"), ["var(--done)"]);
  assert.deepEqual(fills(".dot.running"), ["var(--accent)"]);
});

test("the done color is defined in both themes and readable on every surface", async () => {
  const themes = (await rules()).filter((rule) => rule.selectors.includes(":root"));
  assert.equal(themes.length, 2, "expected a light and a dark :root block");
  for (const [index, theme] of themes.entries()) {
    const done = token(theme.body, "--done");
    assert.ok(done, `theme ${index} has no --done`);
    assert.match(done, /^#[0-9a-f]{6}$/i);
    assert.notEqual(done, token(theme.body, "--accent"));
    for (const surface of ["--surface", "--surface-raised", "--surface-sunken"]) {
      const ratio = contrast(done, token(theme.body, surface) as string);
      assert.ok(ratio >= 3, `--done on ${surface} in theme ${index} is ${ratio.toFixed(2)}:1`);
    }
  }
});

// Buttons get display: inline-flex, which overrides the browser's own [hidden] rule, so a
// button with the hidden attribute (like Archived (0) with nothing archived) would still show.
test("a button with the hidden attribute is not displayed", async () => {
  const all = await rules();
  const setsDisplay = all.find(
    (rule) => rule.selectors.includes(":where(button, .button)") && /display:/.test(rule.body),
  );
  assert.ok(setsDisplay, "the stylesheet no longer gives buttons a display");
  const hides = all.find(
    (rule) =>
      rule.selectors.includes("button[hidden]") &&
      rule.selectors.includes(".button[hidden]") &&
      /display:\s*none\s*;/.test(rule.body),
  );
  assert.ok(hides, "no rule sets display: none on button[hidden] and .button[hidden]");
});

// The bar shown while selecting sessions is a flex row, which would override [hidden] too.
test("the selection bar is not displayed while hidden", async () => {
  const all = await rules();
  const hides = all.find(
    (rule) =>
      rule.selectors.includes(".select-bar[hidden]") && /display:\s*none\s*;/.test(rule.body),
  );
  assert.ok(hides, "no rule sets display: none on .select-bar[hidden]");
});

// The conversation and a charter's edit box set display too, which would override [hidden].
test("the epic page and the conversation take turns, and a charter's edit box stays hidden", async () => {
  const all = await rules();
  for (const selector of [".chat[hidden]", ".epic[hidden]", ".epic-edit[hidden]"]) {
    const hides = all.find(
      (rule) => rule.selectors.includes(selector) && /display:\s*none\s*;/.test(rule.body),
    );
    assert.ok(hides, `no rule sets display: none on ${selector}`);
  }
});

test("the red Delete label in the sidebar is readable in both themes", async () => {
  const all = await rules();
  const danger = all.find((rule) => rule.selectors.includes(".mini.danger"));
  assert.match(danger?.body ?? "", /color:\s*var\(--critical\);/);
  const themes = all.filter((rule) => rule.selectors.includes(":root"));
  assert.equal(themes.length, 2);
  for (const theme of themes) {
    const ratio = contrast(
      token(theme.body, "--critical") as string,
      token(theme.body, "--surface-sunken") as string,
    );
    assert.ok(ratio >= 4.5, `--critical on --surface-sunken is ${ratio.toFixed(2)}:1`);
  }
});
