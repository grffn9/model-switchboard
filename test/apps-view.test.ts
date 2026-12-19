import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adviceAnswer,
  adviceState,
  answerControl,
  appStatus,
  appTone,
  buildOf,
  CHARTER_HINT,
  EXISTING_HINT,
  goalsText,
  goalAsked,
  goalLinks,
  goalStatus,
  noteRepeatsDecision,
  openQuestions,
  queuedGoals,
  queueStale,
  renderKey,
  repoLabel,
  stages,
  startNote,
  STEP_LABELS,
  waitingEdit,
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

test("a question about one goal stops the app only once no other goal is going", () => {
  const two = { ...app, goals: [3, 4].map((issue) => ({ issue, state: "building" })) };
  const about = (issue: number) => ({ ...question(`q${issue}`, true), issue });
  const one = { ...two, questions: [about(3)] };
  assert.equal(waitsForYou(one), false);
  assert.equal(appStatus(one), "Building");
  assert.equal(appTone(one), "running");
  assert.equal(waitsForYou({ ...two, questions: [about(3), about(4)] }), true);
  assert.equal(waitsForYou({ ...one, step: "plan" }), false, "more may be planned beside it");
  assert.equal(waitsForYou({ ...two, questions: [question("a", true)] }), true);
});

test("every step has a label", () => {
  for (const step of ["draft", "create", "scaffold", "check", "plan", "build", "done"]) {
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

const advice = {
  decision: "Which currency trip costs are shown in",
  options: [
    { label: "Euros", detail: "Every cost in EUR." },
    { label: "Each stop's own", detail: "" },
  ],
  recommended: 0,
  why: "The trips are in France.",
  by: "Claude",
};

test("a charter question shows its options once a model has laid them out", () => {
  const asked = question("a", true);
  assert.equal(adviceState(asked), "waiting");
  assert.equal(adviceState({ ...asked, advice }), "ready");
  assert.equal(adviceState({ ...asked, advice: null }), "none", "no model could");
  assert.equal(adviceState({ ...asked, kind: "retry" }), null, "one press needs no options");
  assert.equal(adviceState({ ...asked, kind: "goals" }), null);
});

test("picking an option answers with what it means, and anything you add", () => {
  assert.equal(adviceAnswer(advice, 0, ""), "Euros: Every cost in EUR.");
  assert.equal(adviceAnswer(advice, 1, "  "), "Each stop's own");
  assert.equal(
    adviceAnswer(advice, 0, " Round to the euro.\n"),
    "Euros: Every cost in EUR. Round to the euro.",
  );
  assert.equal(adviceAnswer(advice, "own", " Dollars. "), "Dollars.", "or your own answer");
  assert.equal(adviceAnswer(advice, "own", ""), "", "which the server asks you to write");
  assert.equal(adviceAnswer(advice, 7, "x"), "x", "an option that isn't there is your own");
});

test("an app's note is left out when it only repeats the decision of a question shown below", () => {
  const laidOut = { ...question("a", true), advice };
  const waiting = { ...app, note: `Waiting for you: ${advice.decision}`, questions: [laidOut] };
  assert.equal(noteRepeatsDecision(waiting), true);
  assert.equal(
    noteRepeatsDecision({
      ...waiting,
      note: "Waiting for you: `Which currency trip costs are shown in` ",
    }),
    true,
    "the way the note is shown, without backticks or stray spaces",
  );
  assert.equal(
    noteRepeatsDecision({ ...waiting, questions: [question("b", false), laidOut] }),
    true,
    "whichever open question it repeats",
  );
});

test("an app's note is left out when it only repeats a question shown without options", () => {
  const charter = question("a", true);
  const retry = {
    ...question("b", true),
    kind: "retry" as const,
    text: "The build step of #3 failed:  `npm test`\nexited 1, 3 times in a row. Answer to try again.",
  };
  const goals = { ...question("c", true), kind: "goals" as const };
  const shown = {
    "options still being laid out": charter,
    "no model could lay them out": { ...charter, advice: null },
    "a retry, with a command and a line break in it": retry,
    "allowing more goals": goals,
  };
  for (const [why, asked] of Object.entries(shown)) {
    // As the orchestrator's `ask` writes it.
    const waiting = { ...app, note: `Waiting for you: ${asked.text}`, questions: [asked] };
    assert.equal(noteRepeatsDecision(waiting), true, why);
    assert.equal(
      noteRepeatsDecision({ ...waiting, questions: [{ ...asked, answered: true }] }),
      false,
      `${why}: answered, so it isn't shown`,
    );
    assert.equal(
      noteRepeatsDecision({ ...waiting, questions: [question("other", true)] }),
      false,
      `${why}: only a different question is shown`,
    );
    assert.equal(
      noteRepeatsDecision({ ...waiting, note: `${waiting.note} #4 failed too.` }),
      false,
      `${why}: the note adds something`,
    );
    assert.equal(
      noteRepeatsDecision({ ...waiting, step: "draft" }),
      false,
      `${why}: a draft shows no questions`,
    );
  }
});

test("an app's note with the full question still shows once only its decision is below", () => {
  const laidOut = { ...question("a", true), advice };
  assert.equal(
    noteRepeatsDecision({ ...app, note: `Waiting for you: ${laidOut.text}`, questions: [laidOut] }),
    false,
  );
});

test("an app's note that says anything else still shows", () => {
  const laidOut = { ...question("a", true), advice };
  const waiting = { ...app, note: `Waiting for you: ${advice.decision}`, questions: [laidOut] };
  assert.equal(noteRepeatsDecision({ ...waiting, note: null }), false, "no note");
  assert.equal(noteRepeatsDecision({ ...waiting, note: "Building #3." }), false);
  assert.equal(
    noteRepeatsDecision({ ...waiting, note: `Waiting for you: ${advice.decision}, and #4 failed` }),
    false,
    "a note that adds to the decision",
  );
  assert.equal(
    noteRepeatsDecision({ ...waiting, questions: [{ ...laidOut, answered: true }] }),
    false,
    "the question was answered, so it isn't shown",
  );
  assert.equal(
    noteRepeatsDecision({ ...waiting, questions: [{ ...laidOut, advice: null }] }),
    false,
    "no options were laid out, so it shows the question, not a decision",
  );
  assert.equal(
    noteRepeatsDecision({ ...waiting, questions: [question("a", true)] }),
    false,
    "options still being laid out",
  );
  assert.equal(
    noteRepeatsDecision({ ...waiting, step: "draft" }),
    false,
    "a draft shows no questions",
  );
});

test("the charter hints name the parts the orchestrator plans from", () => {
  for (const part of ["## Non-goals", "## Constraints", "## Done when"]) {
    assert.ok(CHARTER_HINT.includes(part), part);
    assert.ok(EXISTING_HINT.includes(part), part);
  }
});

test("a draft says whether a model is writing its charter", () => {
  const draft = { ...app, step: "draft", goals: [] };
  assert.equal(appStatus(draft), "Draft");
  assert.equal(appTone(draft), "off");
  assert.equal(appStatus({ ...draft, writing: true }), "Writing charter");
  assert.equal(appTone({ ...draft, writing: true }), "running");
});

test("the stages show how far an app has got", () => {
  const at = (step: string) =>
    stages({ ...app, step })
      .map(({ label, state }) => `${label}:${state}`)
      .join(" ");
  assert.equal(at("draft"), "Charter:current Repo:next Setup:next Goals:next Done:next");
  assert.equal(at("scaffold"), "Charter:done Repo:done Setup:current Goals:next Done:next");
  for (const step of ["check", "plan", "build"]) {
    assert.equal(at(step), "Charter:done Repo:done Setup:done Goals:current Done:next");
  }
  assert.equal(at("done"), "Charter:done Repo:done Setup:done Goals:done Done:done");
});

test("a goal shows its build's state, and one that came back isn't yours to fix", () => {
  const builds = [
    { id: "me/trip#3", state: "reviewing" },
    { id: "me/other#2", state: "merged" },
  ];
  const trip = { ...app, repo: "me/trip" };
  const building = { issue: 3, state: "building" };
  assert.equal(buildOf(trip, building, builds), builds[0]);
  assert.equal(buildOf(trip, { issue: 2 }, builds), undefined, "another repo's build isn't it");
  assert.deepEqual(goalStatus(building, builds[0]), { tone: "running", text: "In review" });
  assert.deepEqual(goalStatus(building), { tone: "off", text: "Waiting" });
  // Its links come from its build, or from the goal once autopilot's list has dropped the build.
  const kept = { sessionId: "old", prUrl: "https://x/1" };
  assert.deepEqual(goalLinks(kept), kept);
  assert.deepEqual(goalLinks(kept, { sessionId: "new", prUrl: null }), {
    sessionId: "new",
    prUrl: null,
  });
  assert.deepEqual(goalLinks({}), { sessionId: null, prUrl: null });
  assert.deepEqual(goalStatus(building, { state: "refine-goal" }), {
    tone: "off",
    text: "Came back",
  });
  // One that came back to be refined isn't built again until you answer about it.
  const toRefine = { ...building, handback: "It contradicts itself.", answered: false };
  assert.deepEqual(goalStatus(toRefine, { state: "refine-goal" }), {
    tone: "warning",
    text: "Needs you",
  });
  // Also once you've removed its build from autopilot's list.
  assert.deepEqual(goalStatus(toRefine), { tone: "warning", text: "Needs you" });
  assert.deepEqual(goalStatus({ ...toRefine, answered: true }, { state: "refine-goal" }), {
    tone: "off",
    text: "Came back",
  });
  // One whose build said a locked test is wrong waits for an agent to check it, not for you.
  assert.deepEqual(goalStatus(toRefine, { state: "refine-goal" }, true), {
    tone: "running",
    text: "Checking tests",
  });
  assert.equal(goalStatus({ state: "merged" }, builds[0]).text, "Merged");
  assert.equal(goalStatus({ state: "closed" }).text, "Closed");
});

test("a goal with a question waiting on you, such as one whose build you stopped, needs you", () => {
  const stopped = { issue: 3, state: "building" };
  const retry = { kind: "retry", blocking: true, issue: 3, answered: false };
  const asking = { ...app, questions: [retry, { ...retry, issue: 4 }] };
  assert.equal(goalAsked(asking, stopped), true);
  assert.equal(goalAsked({ ...app, questions: [{ ...retry, answered: true }] }, stopped), false);
  assert.equal(goalAsked({ ...app, questions: [{ ...retry, blocking: false }] }, stopped), false);
  assert.equal(goalAsked({ ...app, questions: [{ ...retry, issue: null }] }, stopped), false);
  assert.deepEqual(goalStatus(stopped, { state: "needs-you" }, false, true), {
    tone: "warning",
    text: "Needs you",
  });
  assert.deepEqual(goalStatus(stopped, { state: "needs-you" }), { tone: "off", text: "Came back" });
});

test("a repo another app is built in says so", () => {
  assert.equal(repoLabel({ name: "trip", usedBy: null }), "trip");
  assert.equal(repoLabel({ name: "trip", usedBy: "Sharing" }), "trip (Sharing is built here)");
});

test("an edit of the charter says what it waits for", () => {
  const edited = { ...app, charterWaiting: true };
  assert.equal(waitingEdit(app), "");
  assert.match(waitingEdit(edited), /before the app's next step/);
  assert.match(waitingEdit({ ...edited, paused: true }), /once you resume/);
  assert.match(waitingEdit({ ...edited, questions: [question("a", true)] }), /once you answer/);
});

test("the form says what starting does, and that your own repo merges without your review", () => {
  assert.match(startNote(false), /^Starting makes a GitHub repo beside this one/);
  assert.doesNotMatch(startNote(true), /makes a GitHub repo/);
  assert.match(
    startNote(true),
    /makes a branch named autopilot-develop from the repo's main branch/,
  );
  assert.match(startNote(true), /merging each goal into that branch once it is met/);
  assert.match(startNote(true), /opens a pull request into main for you to merge/);
  assert.doesNotMatch(startNote(false), /into that branch|pull request/);
});

test("an app in a repo you have doesn't say it's making one", () => {
  assert.equal(appStatus({ ...app, step: "create" }), "Making repo");
  assert.equal(appStatus({ ...app, step: "create", existing: true }), "Adding charter");
  assert.equal(appStatus({ ...app, step: "scaffold", existing: true }), "Setting up");
});

test("the panel redraws only when what it shows changes", () => {
  const key = renderKey({ apps: [app] });
  assert.equal(renderKey({ apps: [{ ...app }] }), key);
  assert.notEqual(renderKey({ apps: [{ ...app, step: "check" }] }), key);
});

const queued = (key: string, title: string, needs: string[] = []) => ({
  key,
  title,
  text: `Goal text of ${title}, which the panel doesn't show.`,
  needs,
});

test("queued goals are listed in order with what each needs merged first", () => {
  const queue = {
    goals: [
      queued("a", "Add trips", ["#3"]),
      queued("b", "Share a trip", ["#3", "a"]),
      queued("c", "Export a trip"),
      queued("d", "Print a trip", ["gone"]),
    ],
    charter: "fingerprint",
    failing: null,
    stale: null,
  };
  assert.deepEqual(queuedGoals({ ...app, queue }), [
    { title: "Add trips", needs: "After #3 merges." },
    { title: "Share a trip", needs: "After #3 and Add trips merge." },
    { title: "Export a trip", needs: "Needs nothing merged first." },
    { title: "Print a trip", needs: "Needs nothing merged first." },
  ]);
});

test("a goal needing several others names them all", () => {
  const queue = {
    goals: [queued("a", "One"), queued("b", "Two"), queued("c", "Three", ["#4", "a", "b"])],
    charter: "",
    failing: null,
  };
  assert.equal(queuedGoals({ ...app, queue })[2]?.needs, "After #4, One and Two merge.");
});

test("an app with no queue shows nothing queued, and nothing about planning again", () => {
  assert.deepEqual(queuedGoals(app), []);
  assert.deepEqual(queuedGoals({ ...app, queue: null }), []);
  const empty = { goals: [], charter: "", failing: null, stale: "#3 Add trips failed" };
  assert.deepEqual(queuedGoals({ ...app, queue: empty }), []);
  assert.equal(queueStale(app), "");
  assert.equal(queueStale({ ...app, queue: empty }), "", "nothing queued is planned again");
});

test("a queue that will be planned again says why", () => {
  const queue = { goals: [queued("a", "Add trips")], charter: "", failing: null };
  assert.equal(queueStale({ ...app, queue }), "");
  assert.equal(queueStale({ ...app, queue: { ...queue, stale: null } }), "");
  assert.equal(
    queueStale({ ...app, queue: { ...queue, stale: "#3 Add `trips` failed to build" } }),
    "Planned again before any of it starts, since #3 Add trips failed to build.",
  );
});
