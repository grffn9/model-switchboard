// Checks what the DOM tests' own element assertions report when they fail.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  assertDifferentElement,
  assertFocused,
  assertSameElement,
  openDashboard,
  type Status,
} from "./dashboard.ts";

const status: Status = {
  now: 0,
  accounts: [],
  backends: [],
  benchmarks: null,
  mcp: [],
  recent: [],
};

/** The real page, with a few elements of known markup added to it. */
async function openSample(t: TestContext) {
  const page = await openDashboard(t, { status });
  const sample = page.document.createElement("div");
  sample.id = "sample";
  sample.innerHTML = `
    <button id="save" class="button primary" aria-label="Save the plan">Save</button>
    <a class="link" href="#">Read
      more</a>
    <p>${"word ".repeat(1_000)}</p>
    <i></i>`;
  page.document.body.append(sample);
  return { page, find: (selector: string) => page.get(selector, sample) };
}

/** What a failing check reports, once it is clear that it carries no element to be printed. */
function failure(check: () => void): string {
  const started = performance.now();
  let thrown: unknown;
  try {
    check();
  } catch (error) {
    thrown = error;
  }
  const took = performance.now() - started;
  assert.ok(thrown instanceof assert.AssertionError, "the check fails");
  // A test reporter prints these in full, which for an element is the whole page.
  assert.ok(thrown.actual === undefined && thrown.expected === undefined, "no element is attached");
  assert.ok(took < 500, `the check failed in ${Math.round(took)} ms`);
  return thrown.message;
}

test("assertSameElement passes on one element, and names both when they differ", async (t) => {
  const { find } = await openSample(t);
  assertSameElement(find("#save"), find("#save"), "the same button");
  assert.equal(
    failure(() => assertSameElement(find("a"), find("#save"), "Save is picked")),
    [
      "Save is picked",
      '  expected: <button id="save" class="button primary" aria-label="Save the plan">',
      '  actual:   <a class="link"> "Read more"',
    ].join("\n"),
  );
});

test("assertSameElement reports an element that is missing", async (t) => {
  const { find } = await openSample(t);
  assert.equal(
    failure(() => assertSameElement(null, find("i"), "the icon is there")),
    "the icon is there\n  expected: <i>\n  actual:   null",
  );
});

test("a reported element says when it has left the page", async (t) => {
  const { find } = await openSample(t);
  const old = find("i");
  const redrawn = old.cloneNode() as HTMLElement;
  old.replaceWith(redrawn);
  assert.equal(
    failure(() => assertSameElement(old, redrawn, "the icon is kept")),
    "the icon is kept\n  expected: <i>\n  actual:   <i> (not on the page)",
  );
});

test("assertDifferentElement passes on two elements, and names the one it got twice", async (t) => {
  const { find } = await openSample(t);
  assertDifferentElement(find("a"), find("#save"), "two elements");
  assert.equal(
    failure(() => assertDifferentElement(find("i"), find("i"), "the icon is drawn again")),
    "the icon is drawn again\n  both are: <i>",
  );
});

test("assertFocused names the element with focus, and cuts long text short", async (t) => {
  const { page, find } = await openSample(t);
  find("#save").focus();
  assertFocused(page, find("#save"), "Save has focus");
  assert.equal(
    failure(() => assertFocused(page, find("p"), "the text has focus")),
    [
      "the text has focus",
      `  expected: <p> "${"word ".repeat(12)}…"`,
      '  actual:   <button id="save" class="button primary" aria-label="Save the plan">',
    ].join("\n"),
  );
  find("#save").blur();
  const message = failure(() => assertFocused(page, find("#save"), "Save has focus"));
  assert.match(message, /actual: {3}<body/);
  assert.ok(message.length < 300, "the page's own text is cut short");
});
