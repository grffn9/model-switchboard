import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseEffort } from "../src/effort.ts";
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
