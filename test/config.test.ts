import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { checkBackend } from "../src/availability.ts";
import { ConfigError, parseConfig } from "../src/config.ts";

const shipped = readFileSync(
  path.resolve(import.meta.dirname, "..", "config", "switchboard.yaml"),
  "utf8",
);

test("the shipped config is valid and covers every subscription", () => {
  const config = parseConfig(shipped, {});
  for (const id of [
    "ghcp-pro",
    "gemini-pro",
    "claude-max",
    "claude-pro",
    "claude-api",
    "gemini-api",
    "deepseek-api",
    "openrouter",
  ]) {
    assert.ok(config.accounts.has(id), id);
    assert.ok(
      config.backends.some((backend) => backend.account === id),
      `${id} has a backend`,
    );
  }
  assert.equal(config.mcpServers[0]?.name, "prompt-library");
});

test("decision backends are all trusted", () => {
  const config = parseConfig(shipped, {});
  for (const id of config.router.decisionBackends) {
    assert.equal(config.backends.find((backend) => backend.id === id)?.trust, "high", id);
  }
});

test("environment variables and defaults expand", () => {
  const config = parseConfig(shipped, { GEMINI_API_MODEL: "custom-model" });
  const model = (id: string) => config.backends.find((backend) => backend.id === id)?.model;
  assert.equal(model("gemini-api-flash"), "custom-model");
  assert.equal(model("openrouter-llama"), "meta-llama/llama-4-maverick");
});

test("backends without their key or CLI are unavailable", () => {
  const config = parseConfig(shipped, {});
  const backend = (id: string) => config.backends.find((entry) => entry.id === id)!;
  assert.deepEqual(
    checkBackend(backend("deepseek-chat"), {}, () => true),
    {
      available: false,
      reason: "Set DEEPSEEK_API_KEY",
    },
  );
  assert.deepEqual(
    checkBackend(backend("copilot-gpt"), {}, () => false),
    {
      available: false,
      reason: "copilot CLI not found",
    },
  );
  assert.equal(checkBackend(backend("claude-pro-sonnet"), {}, () => true).available, false);
  assert.equal(checkBackend(backend("copilot-gpt"), {}, () => true).available, true);
});

test("invalid configs fail with a clear message", () => {
  assert.throws(() => parseConfig("accounts: {}\nbackends: []", {}), ConfigError);
  assert.throws(
    () =>
      parseConfig(
        "accounts: { a: { label: A } }\nbackends:\n  - { id: x, account: missing, adapter: agy, skills: {} }",
        {},
      ),
    /unknown account/,
  );
  assert.throws(
    () =>
      parseConfig(
        "accounts: { a: { label: A, limits: [{ window: year, requests: 1 }] } }\nbackends: []",
        {},
      ),
    /window/,
  );
});
