import assert from "node:assert/strict";
import { test } from "node:test";
import {
  autopilotStatus,
  autopilotSummary,
  capsText,
  lastChecked,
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
