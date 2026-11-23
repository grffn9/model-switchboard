import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { checkBackend } from "../src/availability.ts";
import { ConfigError, parseConfig } from "../src/config.ts";
import { antFolder, removeAntFolders } from "./helpers.ts";

afterEach(removeAntFolders);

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

test("Claude API backends need either a key or an ant sign-in", () => {
  const opus = parseConfig(shipped, {}).backends.find((entry) => entry.id === "claude-api-opus")!;
  assert.deepEqual(checkBackend(opus, {}), {
    available: false,
    reason: 'Set ANTHROPIC_API_KEY or run "ant auth login"',
  });
  assert.equal(checkBackend(opus, { ANTHROPIC_API_KEY: "sk-key" }).available, true);
  assert.equal(checkBackend(opus, { ANTHROPIC_CONFIG_DIR: antFolder() }).available, true);
});

test("only Claude API backends may leave out apiKeyEnv", () => {
  const source = (adapter: string) =>
    `accounts: { a: { label: A } }\nbackends:\n  - { id: x, account: a, adapter: ${adapter}, model: m, baseUrl: "https://example.test", skills: {} }`;
  const claude = parseConfig(source("anthropic"), {}).backends[0]!;
  assert.deepEqual(claude.requiresEnv, []);
  assert.throws(() => parseConfig(source("openai"), {}), /needs apiKeyEnv/);
  assert.throws(() => parseConfig(source("gemini"), {}), /needs apiKeyEnv/);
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

test("accounts can read live usage from their provider", () => {
  const source = (usage: string) =>
    `accounts: { a: { label: A, liveUsage: ${usage} } }\nbackends:\n  - { id: x, account: a, adapter: agy, model: m, skills: {} }`;
  const usage = (text: string, env = {}) =>
    parseConfig(source(text), env).accounts.get("a")?.liveUsage;
  assert.deepEqual(usage("{ source: copilot }"), { source: "copilot" });
  assert.deepEqual(usage('{ source: claude, configDir: "${DIR}" }', { DIR: "profiles/max" }), {
    source: "claude",
    configDir: "profiles/max",
  });
  assert.deepEqual(usage('{ source: claude, configDir: "${DIR}" }'), { source: "claude" });
  assert.throws(() => usage("{ source: openai }"), /liveUsage.source must be copilot or claude/);
});

test("the shipped config reads live usage for Copilot and the Claude subscriptions", () => {
  const accounts = parseConfig(shipped, { CLAUDE_PRO_CONFIG_DIR: "profiles/pro" }).accounts;
  assert.deepEqual(accounts.get("ghcp-pro")?.liveUsage, { source: "copilot" });
  assert.deepEqual(accounts.get("claude-max")?.liveUsage, { source: "claude" });
  assert.deepEqual(accounts.get("claude-pro")?.liveUsage, {
    source: "claude",
    configDir: "profiles/pro",
  });
});
