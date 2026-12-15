import assert from "node:assert/strict";
import { test } from "node:test";
import { advicePrompt } from "../src/advice.ts";
import type { Handback } from "../src/advice.ts";

const HANDBACK: Handback = {
  repo: "me/app",
  issue: 12,
  title: "Add dark mode",
  goal: "A dark theme.\n\nDone when:\n- The settings page has a dark theme toggle.",
  state: "refine-goal",
  note: "The rounds ran out before the goal was met.",
  details: "gpt-6's findings:\n- The toggle doesn't persist.",
  branch: "switchboard/12-add-dark-mode",
};

test("a hand-back is laid out from the issue's goal and why the build came back", () => {
  const text = advicePrompt({ handback: HANDBACK });
  assert.match(text, /^Help the owner of me\/app decide what to do with issue #12 Add dark mode\./);
  assert.match(text, /The settings page has a dark theme toggle\./);
  assert.match(text, /The rounds ran out before the goal was met\./);
  assert.match(text, /The toggle doesn't persist\./);
  assert.match(text, /switchboard\/12-add-dark-mode/);
  assert.match(text, /autopilot: refine-goal/);
  assert.match(text, /"recommended"/);
  assert.doesNotMatch(text, /charter/i, "an issue has a goal, not a charter");
});

test("each option of a hand-back says what you do on GitHub to pick it", () => {
  const text = advicePrompt({ handback: HANDBACK });
  assert.match(text, /autopilot: ready/);
  assert.match(text, /close the issue/i);
  assert.match(text, /edit/i);
});

test("a hand-back with no goal, branch or details says so rather than leaving a gap", () => {
  const text = advicePrompt({
    handback: { ...HANDBACK, state: "needs-you", goal: null, details: null, branch: null },
  });
  assert.match(text, /autopilot: needs-you/);
  assert.match(text, /The issue has no Goal section\./);
  assert.match(text, /starts over from the base branch/);
  assert.doesNotMatch(text, /findings/);
});

test("details that only repeat the note aren't given twice", () => {
  const text = advicePrompt({ handback: { ...HANDBACK, details: HANDBACK.note } });
  assert.equal(text.split(HANDBACK.note).length - 1, 1);
});
