import assert from "node:assert/strict";
import { test } from "node:test";
import {
  autopilotStatus,
  autopilotSummary,
  capsText,
  damageNote,
  handbackAdvice,
  lastChecked,
  readyNote,
  readyPrompt,
  removable,
  removePrompt,
  renderKey,
  STATE_LABELS,
  stateTone,
} from "../public/autopilot.js";

const view = {
  enabled: true,
  paused: false,
  checking: false,
  lastPollAt: null as number | null,
  error: null,
  repos: ["model-switchboard"],
  running: 1,
  maxRunning: 1,
  startedToday: 2,
  maxPerDay: 5,
};

test("the panel says whether autopilot is off, paused or watching, and where", () => {
  assert.equal(autopilotStatus({ ...view, enabled: false }), "Off");
  assert.match(autopilotSummary({ ...view, enabled: false }), /config\/switchboard\.yaml/);
  assert.equal(autopilotStatus({ ...view, paused: true }), "Paused");
  assert.match(
    autopilotSummary({ ...view, enabled: false, paused: true }),
    /^Paused: builds asked for from elsewhere wait until you resume\./,
  );
  assert.match(autopilotSummary({ ...view, paused: true }), /no new builds start/);
  assert.equal(autopilotStatus(view), "On");
  assert.equal(
    autopilotSummary(view),
    "Watching model-switchboard for issues labelled “autopilot: ready”.",
  );
});

test("the caps are shown as yours, with the real counts", () => {
  assert.equal(capsText(view), "1 of 1 running. 2 of your 5 a day started in the last 24 hours.");
  assert.match(capsText({ ...view, startedToday: 5 }), /so none start until one ages out\.$/);
});

test("the last check is shown in minutes, or as in progress", () => {
  const now = 10 * 60_000;
  assert.equal(lastChecked(view, now), "Not checked yet.");
  assert.equal(lastChecked({ ...view, checking: true }, now), "Checking GitHub…");
  assert.equal(lastChecked({ ...view, lastPollAt: now - 30_000 }, now), "Checked just now.");
  assert.equal(lastChecked({ ...view, lastPollAt: now - 3 * 60_000 }, now), "Checked 3 min ago.");
});

test("every build state has a label and a light: pulsing while it works", () => {
  for (const state of ["drafting", "building", "checking", "reviewing", "fixing", "opening"]) {
    assert.equal(stateTone(state), "running");
    assert.ok(STATE_LABELS[state]);
  }
  assert.equal(stateTone("pr-open"), "good");
  assert.equal(stateTone("merged"), "good");
  assert.equal(STATE_LABELS.merged, "Merged");
  assert.equal(stateTone("needs-you"), "warning");
  assert.equal(stateTone("refine-goal"), "warning", "a goal waiting on you needs you too");
  assert.equal(STATE_LABELS["refine-goal"], "Refine goal");
  assert.equal(stateTone("skipped"), "off");
});

test("the panel redraws only when what it shows changes, so focus stays put", () => {
  const now = 10 * 60_000;
  const shown = { ...view, lastPollAt: now - 60_000 };
  const key = renderKey(shown, now, ["s1"]);
  assert.equal(renderKey({ ...shown }, now + 1_000, ["s1"]), key);
  assert.notEqual(renderKey({ ...shown, paused: true }, now, ["s1"]), key);
  assert.notEqual(renderKey(shown, now + 60_000, ["s1"]), key, "the minutes since the check moved");
  assert.notEqual(renderKey(shown, now, ["s1", "s2"]), key, "a session to open appeared");
});

test("only builds autopilot is done with can be removed, and you're told what that forgets", () => {
  const build = {
    issue: 145,
    state: "pr-open",
    branch: "switchboard/145-test",
    prUrl: "https://x/pull/146",
    reuse: null,
    pending: null,
    cleanup: false,
  };
  assert.equal(removable(build), true);
  assert.equal(removable({ ...build, state: "building" }), false);
  assert.equal(removable({ ...build, pending: { label: "", comment: null } }), false);
  assert.equal(removable({ ...build, cleanup: true }), false);
  assert.equal(removePrompt(build), "Remove #145 from this list? Nothing on GitHub changes.");
  assert.match(
    removePrompt({ ...build, state: "refine-goal", prUrl: null }),
    /next build starts over instead of going on from switchboard\/145-test\.$/,
  );
});

test("an issue handed back shows its options once a model has laid them out", () => {
  const advice = {
    decision: "Whether to narrow the goal",
    options: [
      { label: "Narrow it", detail: "Edit the Goal, then label it ready." },
      { label: "Close it", detail: "Close the issue." },
    ],
    recommended: 0,
    why: "The checks fail on the theme.",
    by: "Claude",
  };
  for (const state of ["refine-goal", "needs-you"]) {
    assert.equal(handbackAdvice({ state }), "waiting");
    assert.equal(handbackAdvice({ state, advice }), "ready");
    assert.equal(handbackAdvice({ state, advice: null }), "none", "no model could");
  }
  assert.equal(handbackAdvice({ state: "pr-open", advice }), null, "only a hand-back has them");
  assert.equal(handbackAdvice({ state: "building" }), null);
  assert.equal(handbackAdvice({ state: "skipped" }), null);
  // An app's goal is asked about in the Apps panel.
  assert.equal(handbackAdvice({ state: "refine-goal", forApp: true }), null);
});

test("labelling an issue ready asks first, naming it and the build that will start", () => {
  const build = { issue: 12, title: "Add dark mode", repo: "me/app" };
  const asked = readyPrompt(build, view);
  assert.match(asked, /^Label #12 Add dark mode “autopilot: ready” as it is\?/);
  assert.match(asked, /unattended build starts at autopilot's next check/);
  assert.match(asked, /merge .*without asking you again/);
  assert.match(readyPrompt(build, { ...view, paused: true }), /build starts once you resume/);
  assert.match(
    readyPrompt(build, { ...view, enabled: false }),
    /build starts once you turn autopilot on/,
  );
});

test("a hand-back says how labelling it ready stands", () => {
  const build = { handoffError: null as string | null };
  assert.equal(readyNote(build, view), null, "nothing was pressed");
  assert.equal(
    readyNote({ handoffError: "offline" }, view),
    null,
    "another update's error isn't its",
  );
  assert.match(
    readyNote({ ...build, relabel: "asked" }, view) ?? "",
    /^Labelling it ready on GitHub/,
  );
  const waiting = readyNote({ handoffError: "offline", relabel: "asked" }, view) ?? "";
  assert.match(waiting, /^Waiting to label it ready: .*\(offline\).*next check/);
  assert.match(readyNote({ ...build, relabel: "done" }, view) ?? "", /^Labelled ready/);
  const paused = readyNote({ ...build, relabel: "done" }, { ...view, paused: true }) ?? "";
  assert.match(paused, /build starts once you resume autopilot/);
  const held = readyNote({ ...build, relabel: "done", noJudge: "none is free" }, view) ?? "";
  assert.match(held, /once a model that didn't build it is free/);
  const refused = readyNote({ handoffError: "#12 is closed on GitHub", relabel: "refused" }, view);
  assert.equal(refused, "Not labelled ready: #12 is closed on GitHub.");
});

test("a pause that damage caused says so, with polling on or off", () => {
  const paused = { ...view, paused: true, pausedByDamage: true };
  for (const enabled of [true, false]) {
    assert.match(
      autopilotSummary({ ...paused, enabled }),
      /^Paused because its saved state was damaged: .* until you resume\./,
    );
  }
  assert.doesNotMatch(autopilotSummary({ ...paused, pausedByDamage: false }), /damaged/);
});

test("the panel says what damage left out and where the original is", () => {
  const damage = { lost: 2, unkept: true, kept: null };
  assert.equal(damageNote(null, "build"), "");
  assert.equal(
    damageNote(damage, "build"),
    "2 saved builds were damaged and left out. The original file is still in place, and is copied before anything is saved over it.",
  );
  const kept = { unkept: false, kept: "/data/autopilot.json.damaged-1" };
  assert.equal(
    damageNote({ lost: 1, ...kept }, "build"),
    "1 saved build was damaged and left out. The original file is kept as /data/autopilot.json.damaged-1.",
  );
  assert.match(damageNote({ lost: "all", ...kept }, "app"), /^The saved list of apps was damaged/);
  assert.match(damageNote({ lost: 0, ...kept }, "build"), /^Some saved settings were damaged/);
  assert.equal(
    damageNote({ lost: 1, unkept: false, kept: null }, "app"),
    "1 saved app was damaged and left out.",
  );
  // Whatever else the panel says, on or paused.
  assert.match(autopilotSummary({ ...view, damage }), /^Watching .* 2 saved builds were damaged/);
  assert.match(autopilotSummary({ ...view, paused: true, damage }), /^Paused: .* 2 saved builds/);
});
