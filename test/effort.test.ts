import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseEffort, raiseEffort, sizeEffort } from "../src/effort.ts";
import { makeBackend } from "./helpers.ts";

const claude = makeBackend({ id: "c", efforts: ["low", "medium", "high", "xhigh", "max"] });

test("in auto, effort follows complexity and is nudged by priority", () => {
  assert.equal(chooseEffort(claude, 1, "balanced"), "low");
  assert.equal(chooseEffort(claude, 2, "balanced"), "medium");
  assert.equal(chooseEffort(claude, 3, "balanced"), "high");
  assert.equal(chooseEffort(claude, 3, "quality"), "xhigh");
  assert.equal(chooseEffort(claude, 2, "fast"), "low");
  assert.equal(chooseEffort(claude, 1, "cheap"), "low");
});

test("a chosen effort is used, clamped to the nearest level the model accepts", () => {
  assert.equal(chooseEffort(claude, 1, "balanced", "max"), "max");
  assert.equal(chooseEffort(claude, 3, "balanced", "minimal"), "low");
  assert.equal(chooseEffort(claude, 3, "balanced", "auto"), "high");
  const twoLevels = makeBackend({ id: "t", efforts: ["low", "high"] });
  assert.equal(chooseEffort(twoLevels, 1, "balanced", "max"), "high");
  // Halfway between two levels, the cheaper one wins.
  assert.equal(chooseEffort(twoLevels, 2, "balanced"), "low");
});

test("a model without effort levels gets no effort", () => {
  assert.equal(chooseEffort(makeBackend({ id: "n" }), 3, "quality", "max"), undefined);
});

test("a goal's size sets its first turn's effort", () => {
  assert.equal(sizeEffort("small"), "low");
  assert.equal(sizeEffort("medium"), "medium");
  assert.equal(sizeEffort("large"), "high");
});

test("a fix round raises effort one level the model takes, up to xhigh and never to max", () => {
  const levels = claude.efforts;
  assert.equal(raiseEffort(levels, "low"), "medium");
  assert.equal(raiseEffort(levels, "high"), "xhigh");
  assert.equal(raiseEffort(levels, "xhigh"), "xhigh");
  assert.equal(raiseEffort(levels, "max"), "max", "never lowered");
  // Levels the model doesn't take are skipped, and its highest below max is the top.
  assert.equal(raiseEffort(["low", "high", "max"], "low"), "high");
  assert.equal(raiseEffort(["low", "high", "max"], "high"), "high");
  // A level between the model's own goes to the next it takes.
  assert.equal(raiseEffort(["low", "high"], "medium"), "high");
});
