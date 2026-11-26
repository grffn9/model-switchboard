import assert from "node:assert/strict";
import { test } from "node:test";
import { limitModelName } from "../public/limits.js";

const backends = [
  { account: "codex", model: "gpt-5.3-codex-spark", label: "Codex · GPT-5.3-Codex-Spark" },
  { account: "copilot", model: "gpt-6-luna", label: "Copilot · GPT-6 Luna" },
  { account: "codex", model: "plain", label: "Plain" },
];

const limit = (model?: string) => ({ window: "5h", model });

test("a model's own limit is named after that account's backend for the model", () => {
  assert.equal(
    limitModelName(limit("GPT-5.3-Codex-Spark"), backends, "codex"),
    "GPT-5.3-Codex-Spark",
  );
  assert.equal(limitModelName(limit("plain"), backends, "codex"), "Plain");
});

test("a model limit with no backend here keeps the provider's name for it", () => {
  assert.equal(limitModelName(limit("gpt-6-luna"), backends, "codex"), "gpt-6-luna");
});

test("an account-wide limit has no model name", () => {
  assert.equal(limitModelName(limit(), backends, "codex"), null);
});
