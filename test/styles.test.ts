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
