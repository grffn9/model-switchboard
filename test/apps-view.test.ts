import assert from "node:assert/strict";
import { test } from "node:test";
import {
  answerControl,
  appStatus,
  appTone,
  CHARTER_HINT,
  EXISTING_HINT,
  goalsText,
  openQuestions,
  renderKey,
  startNote,
  STEP_LABELS,
  waitsForYou,
} from "../public/apps.js";

const question = (id: string, blocking: boolean, answered = false) => ({
  id,
  text: `Question ${id}?`,
  kind: "charter" as const,
  blocking,
  answered,
});

const app = {
  id: "trip-planner",
  step: "build",
  paused: false,
  goals: [
    { issue: 2, state: "merged" },
    { issue: 3, state: "building" },
  ],
  questions: [] as ReturnType<typeof question>[],
};

test("an app's light pulses while it works, warns while it waits for you, and fills when done", () => {
  assert.equal(appTone(app), "running");
  assert.equal(appStatus(app), "Building");
  const waiting = { ...app, questions: [question("a", true)] };
  assert.equal(appTone(waiting), "warning");
  assert.equal(appStatus(waiting), "Needs you");
  assert.equal(waitsForYou({ ...app, questions: [question("a", false)] }), false);
  assert.equal(appTone({ ...app, paused: true }), "off");
  assert.equal(appStatus({ ...app, paused: true }), "Paused");
  assert.equal(appTone({ ...app, step: "done" }), "good");
  assert.equal(appStatus({ ...app, step: "done", paused: true }), "Done");
});

test("every step has a label", () => {
  for (const step of ["create", "scaffold", "check", "plan", "build", "answer", "done"]) {
    assert.ok(STEP_LABELS[step], step);
  }
});

test("open questions list the ones the app waits on first, and skip answered ones", () => {
  const questions = [question("a", false), question("b", true), question("c", true, true)];
  assert.deepEqual(
    openQuestions({ ...app, questions }).map((entry) => entry.id),
    ["b", "a"],
  );
});

test("goal progress is the real count", () => {
  assert.equal(goalsText(app), "1 of 2 goals merged.");
  assert.equal(goalsText({ ...app, goals: [] }), "No goals filed yet.");
  assert.equal(
    goalsText({ ...app, goals: [{ issue: 2, state: "merged" }] }),
    "1 of 1 goal merged.",
  );
});

test("a charter question takes text; a retry or more goals take one press", () => {
  assert.deepEqual(answerControl("charter"), { label: "Answer", text: true });
  assert.deepEqual(answerControl("retry"), { label: "Try again", text: false });
  assert.deepEqual(answerControl("goals"), { label: "Allow more", text: false });
});

test("the charter hints name the parts the orchestrator plans from", () => {
  for (const part of ["## Non-goals", "## Constraints", "## Done when"]) {
    assert.ok(CHARTER_HINT.includes(part), part);
    assert.ok(EXISTING_HINT.includes(part), part);
  }
});

test("the form says what starting does, and that your own repo merges without your review", () => {
  assert.match(startNote(false), /^It makes a GitHub repo beside this one/);
  assert.doesNotMatch(startNote(true), /makes a GitHub repo/);
  assert.match(startNote(true), /your charter to the repo's main branch/);
  assert.match(startNote(true), /Nothing waits for your review/);
});

test("an app in a repo you have doesn't say it's making one", () => {
  assert.equal(appStatus({ ...app, step: "create" }), "Making repo");
  assert.equal(appStatus({ ...app, step: "create", existing: true }), "Adding charter");
  assert.equal(appStatus({ ...app, step: "scaffold", existing: true }), "Setting up");
});

test("the panel redraws only when what it shows changes", () => {
  const key = renderKey({ apps: [app] }, ["s1"]);
  assert.equal(renderKey({ apps: [{ ...app }] }, ["s1"]), key);
  assert.notEqual(renderKey({ apps: [{ ...app, step: "check" }] }, ["s1"]), key);
  assert.notEqual(renderKey({ apps: [app] }, ["s1", "s2"]), key);
});
