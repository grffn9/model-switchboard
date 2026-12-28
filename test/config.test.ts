import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { checkBackend } from "model-backends";
import {
  checkoutRoot,
  ConfigError,
  onceFound,
  parseConfig,
  parseConfigAsync,
  readConfigSource,
} from "../src/config.ts";
import { canWorkInFolder } from "../src/router.ts";
import type { RoutedBackend } from "../src/types.ts";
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
    "gemini-api-paid",
    "deepseek-api",
    "openrouter",
    "codex",
    "openai-api",
    "xai-api",
    "mistral-api",
    "groq",
  ]) {
    assert.ok(config.accounts.has(id), id);
    assert.ok(
      config.backends.some((backend) => backend.account === id),
      `${id} has a backend`,
    );
  }
  assert.equal(config.mcpServers[0]?.name, "prompt-library");
});

/** Every Claude model Claude Code and the API accept, as of 2026-11. Mythos needs verification. */
const CLAUDE_MODELS = [
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-fable-5",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-opus-4-6",
  "claude-sonnet-5-5",
  "claude-sonnet-5",
  "claude-sonnet-4-6",
  "claude-haiku-5-5",
  "claude-haiku-4-5",
];

/** What each provider offers, from `copilot help config`, `agy models` and the provider docs. */
const PROVIDER_MODELS: Record<string, string[]> = {
  "ghcp-pro": [
    "claude-sonnet-5.5",
    "claude-sonnet-5",
    "claude-fable-5.2",
    "claude-fable-5.1",
    "claude-fable-5",
    "claude-opus-5.5",
    "claude-opus-5",
    "claude-opus-4.8",
    "claude-opus-4.8-fast",
    "claude-sonnet-4.6",
    "claude-haiku-5.5",
    "claude-haiku-4.5",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-6-astra",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.3-codex",
    "mai-code-1.1-flash",
    "gemini-4-carbon",
    "gemini-4-argon",
    "gemini-3.8-flash",
    "grok-4.7",
    "grok-4.6",
    "kimi-k3",
  ],
  // `agy models` for the signed-in account, 2026-12-21.
  "gemini-pro": [
    "gemini-helium-high",
    "gemini-helium-xhigh",
    "gemini-helium-medium",
    "gemini-helium-low",
    "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-xhigh",
    "gemini-4-hydrogen-medium",
    "gemini-4-hydrogen-low",
  ],
  "claude-max": CLAUDE_MODELS,
  "claude-pro": CLAUDE_MODELS,
  // https://platform.claude.com/docs/en/about-claude/pricing#model-pricing, read 2026-12-25.
  "claude-api": ["claude-opus-5-6", "claude-sonnet-5-6", ...CLAUDE_MODELS],
  // The free tier; paid-only models live on gemini-api-paid, and Helium is on both.
  "gemini-api": [
    "gemini-helium",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-2.5-flash-lite",
  ],
  "gemini-api-paid": [
    "gemini-4-carbon",
    "gemini-4-neon",
    "gemini-helium",
    "gemini-3.1-pro-preview",
    "gemini-nano-banana-2.1",
    "gemini-3.1-flash-image",
    "gemini-3.1-flash-lite-image",
    "gemini-3-pro-image",
  ],
  "deepseek-api": ["deepseek-flash", "deepseek-v4-pro"],
  // The models the ChatGPT Pro sign-in lists (`codex debug models`, not `--bundled`), CLI 0.172.0,
  // each of which answered a prompt on 2026-12-18. Hidden ones are left out, among them
  // gpt-5.6-sol and gpt-5.6-terra, which Codex retires on 2026-12-23.
  codex: [
    "gpt-6.3-astra",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6-luna",
  ],
  // The current GPT-6 and GPT-5.6 models on OpenAI's API pricing page, 2026-12-21.
  "openai-api": [
    "gpt-6.3-astra",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-sol",
    "gpt-6-astra",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
  ],
  "xai-api": ["grok-4.7"],
  "mistral-api": ["mistral-large-4-0", "mistral-small-2603", "codestral-2508"],
  // Groq's production models with a published price.
  groq: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
};

/**
 * USD per million tokens from each provider's own pricing pages, checked 2026-11-25, or 2026-12-21
 * for OpenAI's own API (the gpt-6 and gpt-5.6 models), or 2026-12-24 for Groq (the openai/gpt-oss
 * models, https://console.groq.com/docs/models).
 */
const OFFICIAL_PRICES: Record<string, { input: number; output: number }> = {
  "gpt-6.3-astra": { input: 8, output: 40 },
  "gpt-6.2-sol": { input: 2, output: 10 },
  "gpt-6.2-astra": { input: 8, output: 40 },
  "gpt-6.1-sol": { input: 2, output: 10 },
  "gpt-6.1-terra": { input: 1, output: 5 },
  "gpt-6-sol": { input: 2, output: 10 },
  "gpt-6-astra": { input: 10, output: 50 },
  "gpt-6-luna": { input: 0.1, output: 0.5 },
  "gpt-5.6-sol": { input: 5, output: 30 },
  "gpt-5.6-terra": { input: 2, output: 12 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2 },
  "grok-4.7": { input: 2, output: 6 },
  "mistral-large-4-0": { input: 0.7, output: 2.1 },
  "mistral-small-2603": { input: 0.15, output: 0.6 },
  "codestral-2508": { input: 0.3, output: 0.9 },
  "openai/gpt-oss-120b": { input: 0.33, output: 0.71 },
  "openai/gpt-oss-20b": { input: 0.17, output: 0.36 },
};

test("the added API providers use their official prices, their own keys and no guessed limits", () => {
  const config = parseConfig(shipped, {});
  const keys: Record<string, string> = {
    "openai-api": "OPENAI_API_KEY",
    "xai-api": "XAI_API_KEY",
    "mistral-api": "MISTRAL_API_KEY",
    groq: "GROQ_API_KEY",
  };
  for (const [account, key] of Object.entries(keys)) {
    assert.deepEqual(config.accounts.get(account)?.limits, [], account);
    for (const backend of config.backends.filter((entry) => entry.account === account)) {
      assert.deepEqual(backend.price, OFFICIAL_PRICES[backend.model], backend.id);
      assert.equal(backend.apiKeyEnv, key, backend.id);
      assert.equal(backend.adapter, "openai", backend.id);
    }
  }
});

/**
 * USD per million tokens for the default OpenRouter models, from its public model list,
 * https://openrouter.ai/api/v1/models, read 2026-12-24.
 */
const OPENROUTER_PRICES: Record<string, { input: number; output: number }> = {
  "meta-llama/llama-4-maverick": { input: 0.35, output: 1 },
  "qwen/qwen3-coder": { input: 0.3, output: 1 },
};

test("the default OpenRouter models state OpenRouter's list prices", () => {
  const stated = parseConfig(shipped, {})
    .backends.filter((backend) => ["openrouter-llama", "openrouter-qwen"].includes(backend.id))
    .map(({ model, price }) => [model, price]);
  assert.deepEqual(Object.fromEntries(stated), OPENROUTER_PRICES);
});

/**
 * USD per million cached input tokens for Groq's models and the default OpenRouter models, read
 * 2026-12-25. Both providers report those tokens in usage.prompt_tokens_details.cached_tokens:
 * https://console.groq.com/docs/prompt-caching
 * https://openrouter.ai/docs/guides/best-practices/prompt-caching
 */
const GROQ_AND_OPENROUTER_CACHED_INPUT_PRICES: Record<string, number> = {
  // https://console.groq.com/docs/model/openai/gpt-oss-120b and .../gpt-oss-20b
  "openai/gpt-oss-120b": 0.17,
  "openai/gpt-oss-20b": 0.09,
  // input_cache_read on https://openrouter.ai/api/v1/models
  "meta-llama/llama-4-maverick": 0.17,
  "qwen/qwen3-coder": 0.1,
};

test("Groq and the default OpenRouter models state their provider's cached-input rates", () => {
  const stated = parseConfig(shipped, {})
    .backends.filter(
      ({ id, account }) =>
        account === "groq" || ["openrouter-llama", "openrouter-qwen"].includes(id),
    )
    .map(({ model, cachedInputPrice }) => [model, cachedInputPrice]);
  assert.deepEqual(Object.fromEntries(stated), GROQ_AND_OPENROUTER_CACHED_INPUT_PRICES);
});

/**
 * USD per million tokens for OpenAI requests above 272,000 input tokens: the Standard long
 * context rates on https://developers.openai.com/api/docs/pricing, read 2026-12-24.
 */
const OPENAI_LONG_CONTEXT_PRICES: Record<string, { input: number; output: number }> = {
  "gpt-6.3-astra": { input: 16, output: 60 },
  "gpt-6.2-sol": { input: 4, output: 15 },
  "gpt-6.2-astra": { input: 16, output: 60 },
  "gpt-6.1-sol": { input: 4, output: 15 },
  "gpt-6.1-terra": { input: 2, output: 7.5 },
  "gpt-6-sol": { input: 4, output: 15 },
  "gpt-6-astra": { input: 20, output: 75 },
  "gpt-6-luna": { input: 0.2, output: 0.75 },
  "gpt-5.6-sol": { input: 10, output: 45 },
  "gpt-5.6-terra": { input: 4, output: 18 },
  "gpt-5.6-luna": { input: 0.4, output: 1.8 },
};

/** The Standard cached-input rates on the same page, read 2026-12-24, for short and long requests. */
const OPENAI_CACHED_INPUT_PRICES: Record<string, { short: number; long: number }> = {
  "gpt-6.3-astra": { short: 0.4, long: 0.8 },
  "gpt-6.2-sol": { short: 0.1, long: 0.2 },
  "gpt-6.2-astra": { short: 0.4, long: 0.8 },
  "gpt-6.1-sol": { short: 0.1, long: 0.2 },
  "gpt-6.1-terra": { short: 0.05, long: 0.1 },
  "gpt-6-sol": { short: 0.2, long: 0.4 },
  "gpt-6-astra": { short: 1, long: 2 },
  "gpt-6-luna": { short: 0.01, long: 0.02 },
  "gpt-5.6-sol": { short: 0.5, long: 1 },
  "gpt-5.6-terra": { short: 0.2, long: 0.4 },
  "gpt-5.6-luna": { short: 0.02, long: 0.04 },
};

/**
 * The Standard 30-minute cache-write rates on the same page, read 2026-12-24, for short and long
 * requests.
 */
const OPENAI_CACHE_WRITE_PRICES: Record<string, { short: number; long: number }> = {
  "gpt-6.3-astra": { short: 10, long: 20 },
  "gpt-6.2-sol": { short: 2.5, long: 5 },
  "gpt-6.2-astra": { short: 10, long: 20 },
  "gpt-6.1-sol": { short: 2.5, long: 5 },
  "gpt-6.1-terra": { short: 1.25, long: 2.5 },
  "gpt-6-sol": { short: 2.5, long: 5 },
  "gpt-6-astra": { short: 12.5, long: 25 },
  "gpt-6-luna": { short: 0.125, long: 0.25 },
  "gpt-5.6-sol": { short: 6.25, long: 12.5 },
  "gpt-5.6-terra": { short: 2.5, long: 5 },
  "gpt-5.6-luna": { short: 0.25, long: 0.5 },
};

test("OpenAI API models state OpenAI's 30-minute cache-write rates", () => {
  const stated = parseConfig(shipped, {})
    .backends.filter((backend) => backend.account === "openai-api")
    .map(({ model, cacheWritePrice, longContextPrice }) => [
      model,
      { short: cacheWritePrice, long: longContextPrice?.cacheWrite },
    ]);
  assert.deepEqual(Object.fromEntries(stated), OPENAI_CACHE_WRITE_PRICES);
});

test("OpenAI API models state OpenAI's cached-input rates", () => {
  const stated = parseConfig(shipped, {})
    .backends.filter((backend) => backend.account === "openai-api")
    .map(({ model, cachedInputPrice, longContextPrice }) => [
      model,
      { short: cachedInputPrice, long: longContextPrice?.cachedInput },
    ]);
  assert.deepEqual(Object.fromEntries(stated), OPENAI_CACHED_INPUT_PRICES);
});

test("OpenAI API models state OpenAI's long-context rates, above 272,000 input tokens", () => {
  const backends = parseConfig(shipped, {}).backends.filter(
    (backend) => backend.account === "openai-api",
  );
  assert.ok(backends.length);
  for (const { id, model, longContextPrice } of backends) {
    assert.deepEqual(
      longContextPrice,
      {
        above: 272_000,
        ...OPENAI_LONG_CONTEXT_PRICES[model],
        cachedInput: OPENAI_CACHED_INPUT_PRICES[model]?.long,
        cacheWrite: OPENAI_CACHE_WRITE_PRICES[model]?.long,
      },
      id,
    );
  }
});

/**
 * The other metered backends whose provider charges more for long prompts: USD per million tokens
 * above `above` input tokens, from each provider's own page, read 2026-12-24. xAI's rate starts at
 * 200,000 tokens; Google's and Anthropic's start above theirs.
 * https://docs.grok.com/developers/models
 * https://aistudio.google.com/docs/pricing
 * https://platform.claude.com/docs/en/about-claude/pricing#long-context-pricing
 */
const OTHER_LONG_CONTEXT_PRICES = {
  "xai-grok-4.7": { above: 199_999, input: 4, output: 12 },
  "gemini-paid-3.1-pro-preview": { above: 200_000, input: 4, cachedInput: 0.4, output: 18 },
  "claude-api-haiku-5-5": {
    above: 100_000,
    input: 0.5,
    cachedInput: 0.05,
    cacheWrite: 0.625,
    output: 2.5,
  },
};

/**
 * USD per million input and output tokens for the models added on 2026-12-25, read that day at
 * https://platform.claude.com/docs/en/about-claude/pricing#model-pricing
 * https://aistudio.google.com/docs/pricing (Standard, Paid Tier)
 */
const ADDED_CLAUDE_AND_GEMINI_PRICES: Record<string, { input: number; output: number }> = {
  "claude-api-opus-5-6": { input: 4, output: 20 },
  "claude-api-sonnet-5-6": { input: 2, output: 10 },
  "gemini-paid-helium": { input: 1.5, output: 7.5 },
};

test("Opus 5.6, Sonnet 5.6 and paid Gemini Helium state their provider's prices", () => {
  const { backends } = parseConfig(shipped, {});
  for (const [id, price] of Object.entries(ADDED_CLAUDE_AND_GEMINI_PRICES)) {
    assert.deepEqual(backends.find((backend) => backend.id === id)?.price, price, id);
  }
});

/**
 * USD per million cached input tokens on the Claude API and the paid Gemini API, read 2026-12-25;
 * the rates for long requests are above. Claude's are "Cache hits and refreshes", Google's the
 * Standard "Context caching price".
 * https://platform.claude.com/docs/en/about-claude/pricing#model-pricing
 * https://aistudio.google.com/docs/pricing
 * Google's image models don't support caching:
 * https://aistudio.google.com/docs/models/gemini-nano-banana-2.1 (and each other image model's page)
 */
const CLAUDE_AND_GEMINI_CACHED_INPUT_PRICES: Record<string, number | undefined> = {
  "claude-fable-5-2": 0.2,
  "claude-fable-5-1": 0.25,
  "claude-fable-5": 1,
  "claude-opus-5-6": 0.2,
  "claude-opus-5-5": 0.2,
  "claude-opus-5": 0.5,
  "claude-opus-4-8": 0.5,
  "claude-opus-4-7": 0.5,
  "claude-opus-4-6": 0.5,
  "claude-sonnet-5-6": 0.1,
  "claude-sonnet-5-5": 0.1,
  "claude-sonnet-5": 0.2,
  "claude-sonnet-4-6": 0.3,
  "claude-haiku-5-5": 0.01,
  "claude-haiku-4-5": 0.1,
  "gemini-4-carbon": 0.2,
  "gemini-4-neon": 0.15,
  "gemini-helium": 0.075,
  "gemini-3.1-pro-preview": 0.2,
  "gemini-nano-banana-2.1": undefined,
  "gemini-3-pro-image": undefined,
  "gemini-3.1-flash-image": undefined,
  "gemini-3.1-flash-lite-image": undefined,
};

test("Claude API and paid Gemini API models state their provider's cached-input rates", () => {
  const stated = parseConfig(shipped, {})
    .backends.filter(({ account }) => ["claude-api", "gemini-api-paid"].includes(account))
    .map(({ model, cachedInputPrice }) => [model, cachedInputPrice]);
  assert.deepEqual(Object.fromEntries(stated), CLAUDE_AND_GEMINI_CACHED_INPUT_PRICES);
});

/**
 * USD per million tokens written to Claude's 5-minute cache, the default lifetime: the "5m cache
 * writes" rates, read 2026-12-25. Haiku 5.5's rate for long requests is above.
 * https://platform.claude.com/docs/en/about-claude/pricing#model-pricing
 */
const CLAUDE_CACHE_WRITE_PRICES: Record<string, number> = {
  "claude-fable-5-2": 10,
  "claude-fable-5-1": 12.5,
  "claude-fable-5": 12.5,
  "claude-opus-5-6": 5,
  "claude-opus-5-5": 5,
  "claude-opus-5": 6.25,
  "claude-opus-4-8": 6.25,
  "claude-opus-4-7": 6.25,
  "claude-opus-4-6": 6.25,
  "claude-sonnet-5-6": 2.5,
  "claude-sonnet-5-5": 2.5,
  "claude-sonnet-5": 2.5,
  "claude-sonnet-4-6": 3.75,
  "claude-haiku-5-5": 0.125,
  "claude-haiku-4-5": 1.25,
};

test("Claude API models state Anthropic's 5-minute cache-write rates", () => {
  const stated = parseConfig(shipped, {})
    .backends.filter(({ account }) => account === "claude-api")
    .map(({ model, cacheWritePrice }) => [model, cacheWritePrice]);
  assert.deepEqual(Object.fromEntries(stated), CLAUDE_CACHE_WRITE_PRICES);
});

/**
 * USD per million tokens written to the cache, 1.25x the input rate, which Google charges on Gemini 4
 * models from January 12, 2027 (read 2026-12-25). Gemini 3 and earlier have no such charge.
 * https://aistudio.google.com/docs/caching#gemini-4-caching-pricing-changes
 */
const GEMINI_CACHE_WRITE_PRICES = {
  "gemini-4-carbon": 5,
  "gemini-4-neon": 3.75,
  "gemini-helium": 1.875,
};

test("only the Gemini 4 models on the paid Gemini API state a cache-write rate", () => {
  const stated = parseConfig(shipped, {})
    .backends.filter(
      ({ account, cacheWritePrice }) =>
        account === "gemini-api-paid" && cacheWritePrice !== undefined,
    )
    .map(({ model, cacheWritePrice }) => [model, cacheWritePrice]);
  assert.deepEqual(Object.fromEntries(stated), GEMINI_CACHE_WRITE_PRICES);
});

test("outside OpenAI, only the models with a published long-context rate state one", () => {
  const stated = parseConfig(shipped, {})
    .backends.filter((backend) => backend.account !== "openai-api" && backend.longContextPrice)
    .map(({ id, longContextPrice }) => [id, longContextPrice]);
  assert.deepEqual(Object.fromEntries(stated), OTHER_LONG_CONTEXT_PRICES);
});

test("a backend can state a cached-input price and a cache-write price", () => {
  const read = (line: string) =>
    parseConfig(
      `
accounts: { a: { label: A } }
backends:
  - { id: b, account: a, adapter: agy, model: m, skills: { chat: 5 }${line} }
`,
      {},
    ).backends[0];
  for (const field of ["cachedInputPrice", "cacheWritePrice"] as const) {
    assert.equal(read(`, ${field}: 0.1`)?.[field], 0.1);
    assert.equal(read(`, ${field}: 0`)?.[field], 0);
    assert.equal(field in (read("") ?? {}), false);
    for (const value of ["-1", "lots", "null"]) {
      assert.throws(
        () => read(`, ${field}: ${value}`),
        new RegExp(`backend b\\.${field} must be a price of 0 or more`),
        value,
      );
    }
  }
});

test("a backend can state a long-context price, complete or not at all", () => {
  const read = (longContextPrice: string) =>
    parseConfig(
      `
accounts: { a: { label: A, kind: api } }
backends:
  - id: b
    account: a
    adapter: openai
    model: m
    baseUrl: https://example.com/v1
    apiKeyEnv: KEY
    price: { input: 1, output: 2 }
    skills: { chat: 5 }
${longContextPrice}
`,
      {},
    ).backends[0]?.longContextPrice;
  assert.deepEqual(read("    longContextPrice: { above: 1000, input: 2, output: 3 }"), {
    above: 1000,
    input: 2,
    output: 3,
  });
  assert.equal(
    read("    longContextPrice: { above: 1000, input: 2, cachedInput: 0.1, output: 3 }")
      ?.cachedInput,
    0.1,
  );
  assert.equal(
    read("    longContextPrice: { above: 1000, input: 2, cacheWrite: 2.5, output: 3 }")?.cacheWrite,
    2.5,
  );
  assert.equal(read(""), undefined);
  for (const [value, field] of [
    ["{ input: 2, output: 3 }", "above"],
    ["{ above: 0, input: 2, output: 3 }", "above"],
    ["{ above: 1000, output: 3 }", "input"],
    ["{ above: 1000, input: 2, output: -1 }", "output"],
    ["{ above: 1000, input: 2, output: lots }", "output"],
    ["{ above: 1000, input: 2, cachedInput: -1, output: 3 }", "cachedInput"],
    ["{ above: 1000, input: 2, cacheWrite: -1, output: 3 }", "cacheWrite"],
  ]) {
    assert.throws(
      () => read(`    longContextPrice: ${value}`),
      new RegExp(`backend b\\.longContextPrice\\.${field} must be`),
      value,
    );
  }
});

test("the shipped config has every model each provider offers, at every effort level", () => {
  const config = parseConfig(shipped, {});
  for (const [account, expected] of Object.entries(PROVIDER_MODELS)) {
    const offered = config.backends
      .filter((backend) => backend.account === account)
      .flatMap((backend) =>
        backend.model.includes("{effort}")
          ? backend.efforts.map((level) => backend.model.replace("{effort}", level))
          : [backend.model],
      );
    assert.deepEqual(offered.sort(), [...expected].sort(), account);
  }
});

test("Claude backends offer the effort levels each Claude model accepts", () => {
  const all = ["low", "medium", "high", "xhigh", "max"];
  const efforts = (model: string) =>
    model === "claude-haiku-4-5"
      ? []
      : model === "claude-opus-4-6" || model === "claude-sonnet-4-6"
        ? ["low", "medium", "high", "max"]
        : all;
  const config = parseConfig(shipped, {});
  for (const backend of config.backends) {
    if (backend.adapter !== "anthropic" && backend.adapter !== "claude-cli") continue;
    assert.deepEqual(backend.efforts, efforts(backend.model), backend.id);
  }
});

test("Gemini Helium runs at every thinking level the Gemini API gives it, on both tiers", () => {
  // https://aistudio.google.com/docs/thinking#thinking-levels, read 2026-12-25.
  const helium = parseConfig(shipped, {}).backends.filter(
    (backend) => backend.adapter === "gemini" && backend.model === "gemini-helium",
  );
  assert.deepEqual(
    helium.map(({ id, trust }) => [id, trust]),
    [
      ["gemini-api-helium", "low"],
      ["gemini-paid-helium", "high"],
    ],
  );
  for (const { id, efforts } of helium) {
    assert.deepEqual(efforts, ["minimal", "low", "medium", "high", "xhigh"], id);
  }
});

/**
 * `supportedReasoningEfforts` from GitHub's model catalog for the signed-in account, read with the
 * Copilot SDK's `listModels()` on 2026-12-18. A configured model missing here isn't in the catalog.
 */
const COPILOT_EFFORTS: Record<string, string[]> = {
  "gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6.2-astra": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6.1-sol": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6.1-terra": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6-sol": ["none", "low", "medium", "high", "xhigh", "max"],
  "gpt-6-astra": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6-luna": ["none", "low", "medium", "high", "xhigh", "max"],
  "gpt-5.6-sol": ["none", "low", "medium", "high", "xhigh", "max"],
  "gpt-5.6-luna": ["none", "low", "medium", "high", "xhigh", "max"],
  "gpt-5.3-codex": ["low", "medium", "high", "xhigh"],
  "grok-4.7": ["low", "medium", "high", "xhigh"],
};

test("Copilot backends offer the effort levels GitHub's catalog lists, and none it doesn't", () => {
  for (const backend of parseConfig(shipped, {}).backends) {
    if (backend.adapter !== "copilot") continue;
    assert.deepEqual(backend.efforts, COPILOT_EFFORTS[backend.model] ?? [], backend.id);
  }
});

/**
 * The `reasoning.effort` levels on each model's page in OpenAI's API docs, read 2026-12-21 at
 * https://developers.openai.com/api/docs/models.
 */
const OPENAI_API_EFFORTS: Record<string, string[]> = {
  "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max"],
  // Not confirmed: the docs say only that it turns down none, so this is what was here before.
  "gpt-6.2-astra": ["low", "medium", "high", "xhigh"],
  "gpt-6.1-sol": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6.1-terra": ["none", "low", "medium", "high", "xhigh", "max"],
  "gpt-6-sol": ["none", "low", "medium", "high", "xhigh", "max"],
  "gpt-6-astra": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6-luna": ["none", "low", "medium", "high", "xhigh", "max"],
  "gpt-5.6-sol": ["none", "low", "medium", "high", "xhigh", "max"],
  "gpt-5.6-terra": ["none", "low", "medium", "high", "xhigh", "max"],
  "gpt-5.6-luna": ["none", "low", "medium", "high", "xhigh", "max"],
};

test("OpenAI API backends offer the effort levels OpenAI's API docs give each model", () => {
  const backends = parseConfig(shipped, {}).backends.filter(
    (backend) => backend.account === "openai-api",
  );
  assert.ok(backends.length > 0);
  for (const backend of backends) {
    assert.deepEqual(backend.efforts, OPENAI_API_EFFORTS[backend.model], backend.id);
  }
});

/** A backend's scores apart from vision, which depends on whether its adapter can send images. */
function textSkills(backend?: RoutedBackend) {
  const skills = { ...backend?.skills };
  delete skills.vision;
  return skills;
}

test("Codex models run at every effort level Codex accepts, rated as on Copilot if it has them", () => {
  const backends = parseConfig(shipped, {}).backends;
  const codex = backends.filter((backend) => backend.account === "codex");
  for (const backend of codex) {
    assert.equal(backend.adapter, "codex", backend.id);
    assert.deepEqual(backend.efforts, ["low", "medium", "high", "xhigh", "max"], backend.id);
    if (!PROVIDER_MODELS["ghcp-pro"]?.includes(backend.model)) continue;
    const copilot = backends.find(
      (entry) => entry.adapter === "copilot" && entry.model === backend.model,
    );
    assert.deepEqual(textSkills(backend), textSkills(copilot), backend.id);
    assert.equal(backend.speed, copilot?.speed, backend.id);
  }
});

/** Each shared GPT model's skills and speed, wherever the shipped config offers it. */
function gptRating(model: string) {
  const backends = parseConfig(shipped, {}).backends.filter((entry) => entry.model === model);
  assert.ok(backends.length > 0, model);
  const [first] = backends;
  for (const backend of backends) {
    assert.deepEqual(textSkills(backend), textSkills(first), backend.id);
    assert.equal(backend.speed, first?.speed, backend.id);
  }
  return { skills: textSkills(first), speed: first?.speed ?? 0 };
}

/** Every skill of `lower` is at most `higher`'s, and at least one is below it. */
function assertRatedBelow(lower: string, higher: string) {
  const low = gptRating(lower).skills;
  const high = gptRating(higher).skills;
  assert.deepEqual(Object.keys(low).sort(), Object.keys(high).sort(), `${lower} vs ${higher}`);
  for (const [task, score] of Object.entries(low)) {
    assert.ok(score <= (high[task as keyof typeof high] ?? 0), `${lower} ${task} > ${higher}`);
  }
  const total = (skills: typeof low) => Object.values(skills).reduce((sum, n) => sum + n, 0);
  assert.ok(total(low) < total(high), `${lower} should rate below ${higher}`);
}

test("Astra out-rates Sol and Sol runs faster, as OpenAI describes them", () => {
  // Codex's catalog: Astra is for "complex coding and professional work", Sol is the "fast,
  // go-to model" for "coding and everyday work".
  for (const [sol, astra] of [
    ["gpt-6.2-sol", "gpt-6.3-astra"],
    ["gpt-6.2-sol", "gpt-6.2-astra"],
    ["gpt-6-sol", "gpt-6-astra"],
  ] as const) {
    assertRatedBelow(sol, astra);
    assert.ok(gptRating(sol).speed > gptRating(astra).speed, `${sol} faster than ${astra}`);
  }
});

test("GPT-6.3 Astra runs faster than GPT-6.2 Astra, as OpenAI describes it", () => {
  // OpenAI's announcement: "our fastest frontier model to date".
  assert.ok(gptRating("gpt-6.3-astra").speed > gptRating("gpt-6.2-astra").speed);
});

/** Codex's catalog calls these "previous generation" or "legacy" next to their successors. */
const SUCCESSORS = [
  ["gpt-6.1-sol", "gpt-6.2-sol"],
  ["gpt-6-sol", "gpt-6.1-sol"],
  ["gpt-5.6-sol", "gpt-6-sol"],
  ["gpt-6.2-astra", "gpt-6.3-astra"],
  ["gpt-6-astra", "gpt-6.2-astra"],
  ["gpt-5.6-terra", "gpt-6.1-terra"],
  ["gpt-5.6-luna", "gpt-6-luna"],
] as const;

test("Codex is the only CLI that takes images, and takes no other files", () => {
  const { backends } = parseConfig(shipped, {});
  for (const backend of backends.filter(canWorkInFolder)) {
    const { vision = 0, document, audio } = backend.skills;
    assert.equal(vision > 0, backend.adapter === "codex", backend.id);
    assert.deepEqual([document, audio], [undefined, undefined], backend.id);
  }
  // From Codex or the OpenAI API, since neither has every model.
  const vision = (model: string) =>
    backends.find((backend) => backend.model === model && backend.skills.vision)?.skills.vision ??
    0;
  for (const [older, newer] of SUCCESSORS) {
    assert.ok(vision(older) > 0, older);
    assert.ok(vision(older) <= vision(newer), `${older} vision > ${newer}`);
  }
});

test("GPT-6.3 Astra on the OpenAI API offers the effort levels its model page lists", () => {
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra, read 2026-12-21.
  const astra = parseConfig(shipped, {}).backends.find(
    (backend) => backend.id === "openai-gpt-6.3-astra",
  );
  assert.deepEqual(astra?.efforts, ["low", "medium", "high", "xhigh", "max"]);
});

test("OpenAI API models take images, scored for vision as on Codex if it has the model", () => {
  const { backends } = parseConfig(shipped, {});
  const api = backends.filter((backend) => backend.account === "openai-api");
  assert.ok(api.length > 0);
  for (const backend of api) {
    assert.ok((backend.skills.vision ?? 0) > 0, backend.id);
    if (!PROVIDER_MODELS.codex?.includes(backend.model)) continue;
    const codex = backends.find(
      (entry) => entry.adapter === "codex" && entry.model === backend.model,
    );
    assert.ok(codex, `${backend.id} has no Codex twin`);
    assert.equal(backend.skills.vision, codex.skills.vision, backend.id);
  }
});

test("an older GPT model never out-rates the one that replaced it", () => {
  for (const [older, newer] of SUCCESSORS) {
    const low = gptRating(older).skills;
    const high = gptRating(newer).skills;
    for (const [task, score] of Object.entries(low)) {
      assert.ok(score <= (high[task as keyof typeof high] ?? 0), `${older} ${task} > ${newer}`);
    }
  }
});

test("paid Gemini API models stay off until their own key is set", () => {
  const config = parseConfig(shipped, {});
  for (const backend of config.backends.filter((entry) => entry.account === "gemini-api-paid")) {
    assert.deepEqual(checkBackend(backend, { GEMINI_API_KEY: "free-key" }), {
      available: false,
      reason: "Set GEMINI_PAID_API_KEY",
    });
  }
});

test("private prompts always have a trusted decision backend", () => {
  // The engine skips trust: low deciders for private prompts, so one must be trusted.
  const config = parseConfig(shipped, {});
  const trust = (id: string) => config.backends.find((backend) => backend.id === id)?.trust;
  assert.ok(config.router.decisionBackends.some((id) => trust(id) === "high"));
});

test("an Antigravity model is among the fallback deciders", () => {
  const { backends, router } = parseConfig(shipped, {});
  const agy = backends.filter((backend) => backend.adapter === "agy").map(({ id }) => id);
  assert.ok(router.decisionBackends.some((id) => agy.includes(id)));
});

test("Gemini Helium rates from Hydrogen, which it replaces, up to Neon, and runs faster", () => {
  // Artificial Analysis Intelligence Index, 2026-12-21: Hydrogen 50, Helium 55, Neon 59.
  const { backends } = parseConfig(shipped, {});
  const find = (id: string) => {
    const backend = backends.find((entry) => entry.id === id);
    assert.ok(backend, id);
    return backend;
  };
  const helium = find("agy-gemini-helium");
  const hydrogen = find("agy-gemini-4-hydrogen");
  const neon = find("gemini-paid-4-neon");
  assert.deepEqual(Object.keys(helium.skills).sort(), Object.keys(hydrogen.skills).sort());
  for (const [task, score] of Object.entries(helium.skills)) {
    const skill = task as keyof typeof helium.skills;
    assert.ok(score >= (hydrogen.skills[skill] ?? 0), `${task} below Hydrogen`);
    assert.ok(score <= (neon.skills[skill] ?? 0), `${task} above Neon`);
  }
  assert.ok((helium.skills.reasoning ?? 0) > (hydrogen.skills.reasoning ?? 0));
  assert.ok(helium.speed > hydrogen.speed);
});

test("Jev decides first, and decision models never take prompts or keep data", () => {
  const config = parseConfig(shipped, {});
  assert.equal(config.router.decisionBackends[0], "decide-jev");
  const deciders = config.backends.filter((backend) => backend.adapter === "decisions");
  assert.ok(deciders.length >= 2);
  for (const backend of deciders) {
    assert.deepEqual(backend.skills, {}, backend.id);
    assert.equal(backend.trust, "low", backend.id);
    assert.deepEqual(backend.extraBody, { provider: { data_collection: "deny" } }, backend.id);
    assert.equal(backend.baseUrl, "https://openrouter.ai/api/alpha", backend.id);
  }
  assert.equal(deciders.find((backend) => backend.id === "decide-jev")?.model, "typesafe/jev-1.14");
});

test("a decision model with skills is rejected", () => {
  const source = `
accounts: { a: { kind: api } }
backends:
  - id: d
    account: a
    adapter: decisions
    apiKeyEnv: KEY
    baseUrl: https://example.test
    skills: { chat: 5 }
`;
  assert.throws(() => parseConfig(source, {}), /decision model, so its skills must be empty/);
});

test("extraBody is only accepted for HTTP API backends", () => {
  const config = (adapter: string) => `
accounts: { a: { kind: api } }
backends:
  - id: b
    account: a
    adapter: ${adapter}
    apiKeyEnv: KEY
    baseUrl: https://example.test
    extraBody: { reasoning: { enabled: false } }
    skills: { chat: 5 }
`;
  assert.deepEqual(parseConfig(config("openai"), {}).backends[0]?.extraBody, {
    reasoning: { enabled: false },
  });
  assert.throws(() => parseConfig(config("gemini"), {}), /extraBody only works with HTTP adapters/);
});

test("environment variables and defaults expand", () => {
  const config = parseConfig(shipped, { OPENROUTER_QWEN_MODEL: "custom-model" });
  const model = (id: string) => config.backends.find((backend) => backend.id === id)?.model;
  assert.equal(model("openrouter-qwen"), "custom-model");
  assert.equal(model("openrouter-llama"), "meta-llama/llama-4-maverick");
});

test("backends without their key or CLI are unavailable", () => {
  const config = parseConfig(shipped, {});
  const backend = (id: string) => config.backends.find((entry) => entry.id === id)!;
  assert.deepEqual(
    checkBackend(backend("deepseek-flash"), {}, () => true),
    {
      available: false,
      reason: "Set DEEPSEEK_API_KEY",
    },
  );
  assert.deepEqual(
    checkBackend(backend("copilot-gpt-6.1-sol"), {}, () => false),
    {
      available: false,
      reason: "copilot CLI not found",
    },
  );
  assert.equal(checkBackend(backend("claude-pro-sonnet-5-5"), {}, () => true).available, false);
  assert.deepEqual(
    checkBackend(backend("codex-gpt-6-luna"), {}, () => false),
    {
      available: false,
      reason: "codex CLI not found",
    },
  );
  assert.equal(checkBackend(backend("copilot-gpt-6.1-sol"), {}, () => true).available, true);
});

test("Claude API backends need either a key or an ant sign-in", () => {
  const opus = parseConfig(shipped, {}).backends.find(
    (entry) => entry.id === "claude-api-opus-5-5",
  )!;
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

test("backends list the effort levels their model accepts, in order", () => {
  const source = (extra: string) =>
    `accounts: { a: { label: A } }\nbackends:\n  - { id: x, account: a, adapter: copilot, model: m, skills: {}${extra} }`;
  assert.deepEqual(parseConfig(source(""), {}).backends[0]?.efforts, []);
  assert.deepEqual(
    parseConfig(source(", efforts: [high, low, xhigh, low]"), {}).backends[0]?.efforts,
    ["low", "high", "xhigh"],
  );
  assert.throws(() => parseConfig(source(", efforts: [turbo]"), {}), /efforts has unknown level/);
});

test("an MCP server's cwd is resolved as other folders are, and left out when not given", () => {
  const base = path.resolve("/srv/switchboard");
  const servers = (extra: string) =>
    parseConfig(
      `accounts: { a: { label: A } }
backends: [{ id: x, account: a, adapter: copilot, model: m, skills: {} }]
mcpServers: [{ name: notes, command: npm, args: [run, mcp]${extra} }]`,
      {},
      base,
    ).mcpServers;
  assert.equal(servers(", cwd: ../notes")[0]?.cwd, path.resolve(base, "..", "notes"));
  assert.equal(servers(", cwd: ~/notes")[0]?.cwd, path.join(os.homedir(), "notes"));
  assert.ok(!("cwd" in (servers("")[0] ?? {})));
  assert.throws(() => servers(", cwd: 5"), /mcpServers\[0\]\.cwd must be a non-empty string/);
});

test("a model id with an {effort} slot needs effort levels", () => {
  const source = (extra: string) =>
    `accounts: { a: { label: A } }\nbackends:\n  - { id: x, account: a, adapter: agy, model: "flash-{effort}", skills: {}${extra} }`;
  assert.throws(() => parseConfig(source(""), {}), /\{effort\} needs efforts/);
  assert.deepEqual(parseConfig(source(", efforts: [low]"), {}).backends[0]?.efforts, ["low"]);
});

test("YAML merge keys share fields between backends", () => {
  const config = parseConfig(
    [
      "templates:",
      "  base: &base { account: a, adapter: copilot, speed: 8, efforts: [low, high] }",
      "accounts: { a: { label: A } }",
      "backends:",
      "  - { <<: *base, id: one, model: m1, skills: { chat: 5 } }",
      "  - { <<: *base, id: two, model: m2, speed: 3, skills: { chat: 6 } }",
    ].join("\n"),
    {},
  );
  const [one, two] = config.backends;
  assert.equal(one?.adapter, "copilot");
  assert.equal(one?.speed, 8);
  assert.deepEqual(one?.efforts, ["low", "high"]);
  assert.equal(two?.speed, 3);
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
  assert.deepEqual(usage('{ source: codex, configDir: "${CODEX_HOME}" }'), { source: "codex" });
  assert.deepEqual(usage("{ source: antigravity }"), { source: "antigravity" });
  assert.throws(
    () => usage("{ source: openai }"),
    /liveUsage.source must be copilot, claude, codex or antigravity/,
  );
});

test("an account's limits apply to the whole account unless it says they are per model", () => {
  const source = (scope: string) =>
    `accounts: { a: { label: A${scope} } }\nbackends:\n  - { id: x, account: a, adapter: agy, model: m, skills: {} }`;
  const scope = (text: string) => parseConfig(source(text), {}).accounts.get("a")?.limitScope;
  assert.equal(scope(""), "account");
  assert.equal(scope(", limitScope: model"), "model");
  assert.throws(() => scope(", limitScope: team"), /limitScope must be account or model/);
  // Antigravity keeps a separate quota for each model group, each with its own reset.
  assert.equal(parseConfig(shipped, {}).accounts.get("gemini-pro")?.limitScope, "model");
});

test("the shipped config guesses no provider limits, only sets dollar budgets", () => {
  const config = parseConfig(shipped, {});
  for (const account of config.accounts.values()) {
    for (const rule of account.limits) {
      assert.equal(rule.requests, undefined, `${account.id} guesses a request limit`);
      assert.equal(rule.tokens, undefined, `${account.id} guesses a token limit`);
    }
    if (account.kind === "subscription") assert.deepEqual(account.limits, [], account.id);
  }
});

// The card adds the plan OpenAI reports, so the label itself names none the account may not be on.
test("the shipped Codex account names no ChatGPT plan of its own", () => {
  const codex = parseConfig(shipped, {}).accounts.get("codex");
  assert.equal(codex?.label, "ChatGPT (Codex)");
  assert.equal(codex?.kind, "subscription");
});

// Their cards add the plan GitHub or Claude reports, so the labels name none of their own.
test("the shipped Copilot and Claude accounts name no plan of their own", () => {
  const accounts = parseConfig(shipped, {}).accounts;
  assert.equal(accounts.get("ghcp-pro")?.label, "GitHub Copilot");
  assert.equal(accounts.get("claude-max")?.label, "Claude");
  assert.equal(accounts.get("claude-pro")?.label, "Claude (second sign-in)");
});

test("shipped Claude backends are named after their account, with no plan, in both configs", () => {
  for (const name of ["switchboard.yaml", "starter.yaml"]) {
    const config = parseConfig(readConfigSource(path.join(configFolder, name)), {});
    for (const id of ["claude-max", "claude-pro"]) {
      const account = config.accounts.get(id)?.label;
      const labels = config.backends.filter((entry) => entry.account === id).map((b) => b.label);
      assert.equal(labels.length, CLAUDE_MODELS.length, `${name}: ${id}`);
      for (const label of labels) {
        assert.ok(label.startsWith(`${account} · `), `${name}: ${label} isn't under ${account}`);
        assert.doesNotMatch(label, /\b(Max|Pro)\b/);
      }
    }
    for (const { label } of config.backends.filter((entry) => entry.account === "ghcp-pro")) {
      assert.match(label, /^Copilot · /);
    }
    const all = config.backends.map((entry) => entry.label);
    assert.equal(new Set(all).size, all.length, `${name}: two backends share a label`);
  }
});

test("the shipped config reads live usage for every subscription", () => {
  const accounts = parseConfig(shipped, { CLAUDE_PRO_CONFIG_DIR: "profiles/pro" }).accounts;
  assert.deepEqual(accounts.get("codex")?.liveUsage, { source: "codex" });
  assert.deepEqual(parseConfig(shipped, { CODEX_HOME: "c" }).accounts.get("codex")?.liveUsage, {
    source: "codex",
    configDir: "c",
  });
  assert.deepEqual(accounts.get("ghcp-pro")?.liveUsage, { source: "copilot" });
  assert.deepEqual(accounts.get("gemini-pro")?.liveUsage, { source: "antigravity" });
  assert.deepEqual(accounts.get("claude-max")?.liveUsage, { source: "claude" });
  assert.deepEqual(accounts.get("claude-pro")?.liveUsage, {
    source: "claude",
    configDir: "profiles/pro",
  });
});

test("folder roots resolve from the main checkout and from your home folder", () => {
  const source = (workspaces: string) =>
    `${workspaces}accounts: { a: { label: A } }
backends:
  - { id: x, account: a, adapter: agy, model: m, skills: { chat: 5 } }`;
  const checkout = path.resolve(os.tmpdir(), "dev", "model-switchboard");
  assert.deepEqual(parseConfig(source(""), {}, checkout).workspaces.roots, [
    path.dirname(checkout),
  ]);
  const absolute = path.resolve(os.tmpdir(), "code");
  const config = parseConfig(
    source(`workspaces: { roots: ["..", "~/dev", ${JSON.stringify(absolute)}] }
`),
    {},
    checkout,
  );
  assert.deepEqual(config.workspaces.roots, [
    path.dirname(checkout),
    path.join(os.homedir(), "dev"),
    absolute,
  ]);
  assert.deepEqual(parseConfig(shipped, {}, checkout).workspaces.roots, [path.dirname(checkout)]);
});

test("by default, relative paths resolve from the main checkout, even in a worktree", () => {
  const repo = path.resolve(import.meta.dirname, "..");
  // Git's own answer, asked with no time limit, so a busy machine slows this test but can't fail it.
  const gitDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
  const main = path.dirname(path.resolve(gitDir));
  assert.equal(checkoutRoot(), main);
  assert.deepEqual(parseConfig(shipped, {}).workspaces.roots, [path.dirname(main)]);
});

test("the main checkout is looked up again after a failed lookup, and kept once found", () => {
  let calls = 0;
  const root = onceFound(() => {
    calls += 1;
    if (calls === 1) throw new Error("git didn't answer in time");
    return "/repos/model-switchboard";
  });
  assert.throws(root, /didn't answer in time/);
  assert.equal(root(), "/repos/model-switchboard");
  assert.equal(root(), "/repos/model-switchboard");
  assert.equal(calls, 2);
});

test("a backend can name the model to look up in the benchmark list", () => {
  const source = (extra: string) => `
accounts: { a: { kind: api } }
backends:
  - id: b
    account: a
    adapter: openai
    model: host/house-name
    apiKeyEnv: KEY
    baseUrl: https://example.test
    skills: { chat: 5 }
${extra}
`;
  const named = parseConfig(source("    benchmarkModel: gpt-6-luna"), {});
  assert.equal(named.backends[0]?.benchmarkModel, "gpt-6-luna");
  assert.equal(parseConfig(source(""), {}).backends[0]?.benchmarkModel, undefined);
  assert.throws(() => parseConfig(source('    benchmarkModel: ""'), {}), /benchmarkModel/);
});

test("autopilot is off unless enabled, with defaults for every cap", () => {
  const source = (autopilot: string) =>
    `${autopilot}accounts: { a: { label: A } }
backends:
  - { id: x, account: a, adapter: agy, model: m, skills: { chat: 5 } }`;
  const checkout = path.resolve(os.tmpdir(), "dev", "model-switchboard");
  assert.deepEqual(parseConfig(source(""), {}, checkout).autopilot, {
    enabled: false,
    repos: [],
    pollMs: 5 * 60_000,
    maxRunning: 1,
    maxPerDay: 5,
    fixRounds: 2,
    labelers: [],
    askMinutes: 3,
  });
  const config = parseConfig(
    source(`autopilot:
  enabled: true
  repos:
    - { folder: ".", checks: ["npm test"] }
    - { folder: "../other", locked: ["acceptance/"], autoMerge: true }
  pollMinutes: 10
  maxRunning: 2
  maxPerDay: 8
  fixRounds: 0
  labelers: [me]
  askMinutes: 5
`),
    {},
    checkout,
  ).autopilot;
  assert.deepEqual(config, {
    enabled: true,
    repos: [
      { folder: checkout, checks: ["npm test"], locked: [], autoMerge: false },
      {
        folder: path.join(path.dirname(checkout), "other"),
        checks: [],
        locked: ["acceptance/"],
        autoMerge: true,
      },
    ],
    pollMs: 10 * 60_000,
    maxRunning: 2,
    maxPerDay: 8,
    fixRounds: 0,
    labelers: ["me"],
    askMinutes: 5,
  });
});

test("autopilot settings out of range or of the wrong kind are rejected", () => {
  const source = (autopilot: string) =>
    `autopilot: ${autopilot}
accounts: { a: { label: A } }
backends:
  - { id: x, account: a, adapter: agy, model: m, skills: { chat: 5 } }`;
  for (const [bad, message] of [
    ["{ enabled: yes please }", /autopilot.enabled must be true or false/],
    ["{ maxRunning: 0 }", /autopilot.maxRunning must be a whole number from 1 to 10/],
    ["{ fixRounds: 1.5 }", /autopilot.fixRounds must be a whole number/],
    ["{ askMinutes: 0 }", /autopilot.askMinutes must be a whole number from 1 to 30/],
    ["{ repos: [{ checks: [] }] }", /autopilot.repos\[0\].folder must be a non-empty string/],
    ["{ repos: [{ folder: a }, { folder: ./a }] }", /lists the same folder twice/],
    ["{ repos: [{ folder: a, autoMerge: yes }] }", /autopilot.repos\[0\].autoMerge must be true/],
    ["{ repos: [{ folder: a, locked: [''] }] }", /autopilot.repos\[0\].locked\[\] must be a non/],
    ["{ repos: [{ folder: a, locked: ['tests/*.js'] }] }", /no wildcards/],
    ["{ repos: [{ folder: a, locked: ['../x'] }] }", /a file or folder inside the repo/],
    [
      "{ repos: [{ folder: '.', autoMerge: true }] }",
      /autoMerge can't be on for Model Switchboard's own repo/,
    ],
  ] as const) {
    assert.throws(() => parseConfig(source(bad), {}), message, bad);
  }
});

/** A config with one router field or one backend field set, or neither. */
function routerNumbers(field = "", value = ""): string {
  const inRouter = ["decisionTimeoutMs", "reserve", "maxFallbacks"].includes(field);
  const entry = `${field}: ${value}`;
  return `
router: { ${inRouter ? entry : ""} }
accounts: { a: { label: A } }
backends:
  - { id: b, account: a, adapter: agy, model: m, skills: { chat: 5 }${field && !inRouter ? `, ${entry}` : ""} }
`;
}

/** The six numbers the router reads from a config. */
function readRouterNumbers(source: string): Record<string, number | undefined> {
  const { router, backends } = parseConfig(source, {});
  const { decisionTimeoutMs, reserve, maxFallbacks } = router;
  const { speed, bias, requestWeight } = backends[0] ?? {};
  return { speed, bias, requestWeight, decisionTimeoutMs, reserve, maxFallbacks };
}

const ROUTER_DEFAULTS = {
  speed: 5,
  bias: 0,
  requestWeight: 1,
  decisionTimeoutMs: 30_000,
  reserve: 0.05,
  maxFallbacks: 3,
};

test("router numbers that aren't numbers or are out of range are rejected", () => {
  for (const [field, message, outOfRange] of [
    ["speed", "backend b.speed must be a number from 0 to 10", ["-1", "10.5"]],
    ["bias", "backend b.bias must be a number", ["-.inf"]],
    ["requestWeight", "backend b.requestWeight must be a number of 0 or more", ["-1"]],
    [
      "decisionTimeoutMs",
      "router.decisionTimeoutMs must be a whole number from 1 to 2147483647",
      ["30s", "0", "1.5", "2147483648"],
    ],
    ["reserve", "router.reserve must be a number from 0 to 1", ["5%", "-0.1", "5"]],
    ["maxFallbacks", "router.maxFallbacks must be a whole number of 0 or more", ["-1", "1.5"]],
  ] as const) {
    for (const bad of ["three", ".nan", ".inf", "true", '""', "[]", ...outOfRange]) {
      assert.throws(
        () => parseConfig(routerNumbers(field, bad), {}),
        (error) => error instanceof ConfigError && error.message === `Invalid config: ${message}`,
        `${field}: ${bad}`,
      );
    }
  }
});

test("router numbers may be quoted, at the edge of their range, or left out", () => {
  assert.deepEqual(readRouterNumbers(routerNumbers()), ROUTER_DEFAULTS);
  for (const [field, good] of [
    ["speed", ["0", "10", '"7.5"']],
    ["bias", ["-0.04", "12", '"-0.04"']],
    ["requestWeight", ["0", "7.5", '"0.33"']],
    ["decisionTimeoutMs", ["1", "2147483647", '"30000"']],
    ["reserve", ["0", "1", '"0.05"']],
    ["maxFallbacks", ["0", "50", '"2"']],
  ] as const) {
    for (const value of good) {
      assert.deepEqual(
        readRouterNumbers(routerNumbers(field, value)),
        { ...ROUTER_DEFAULTS, [field]: Number(value.replaceAll('"', "")) },
        `${field}: ${value}`,
      );
    }
    // A field with nothing after the colon has always meant its default.
    assert.deepEqual(readRouterNumbers(routerNumbers(field, "null")), ROUTER_DEFAULTS, field);
  }
});

/** Every number autopilot and apps read: its default, range, and how the parsed config holds it. */
const SECTION_NUMBERS = [
  ["autopilot", "pollMinutes", "from 1 to 1440", "pollMs", 5 * 60_000],
  ["autopilot", "maxRunning", "from 1 to 10", "maxRunning", 1],
  ["autopilot", "maxPerDay", "from 1 to 100", "maxPerDay", 5],
  ["autopilot", "fixRounds", "from 0 to 5", "fixRounds", 2],
  ["autopilot", "askMinutes", "from 1 to 30", "askMinutes", 3],
  ["apps", "maxGoals", "from 1 to 500", "maxGoals", 40],
  ["apps", "goalTries", "from 1 to 10", "goalTries", 3],
  ["apps", "planAhead", "from 0 to 20", "planAhead", 3],
] as const;

function sectionNumber(section: string, field: string, value: string): string {
  return `
${section}:
  ${field}: ${value}
accounts: { a: { label: A } }
backends:
  - { id: b, account: a, adapter: agy, model: m, skills: { chat: 5 } }
`;
}

test("a blank autopilot or apps number means its default, and a quoted one is read", () => {
  for (const [section, field, , key, fallback] of SECTION_NUMBERS) {
    const read = (value: string): unknown => {
      const parsed = parseConfig(sectionNumber(section, field, value), {})[section];
      return (parsed as unknown as Record<string, unknown>)[key];
    };
    for (const blank of ["", "null", "~"]) {
      assert.equal(read(blank), fallback, `${section}.${field}: ${blank}`);
    }
    assert.equal(read('"4"'), field === "pollMinutes" ? 4 * 60_000 : 4, `${section}.${field}`);
  }
});

test("autopilot and apps numbers that aren't numbers are rejected by name", () => {
  for (const [section, field, range] of SECTION_NUMBERS) {
    const message = `Invalid config: ${section}.${field} must be a whole number ${range}`;
    for (const bad of ["true", "false", "lots", '""', '" "', "[]", "[2]", ".nan", ".inf"]) {
      assert.throws(
        () => parseConfig(sectionNumber(section, field, bad), {}),
        (error) => error instanceof ConfigError && error.message === message,
        `${section}.${field}: ${bad}`,
      );
    }
  }
});

test("a blank skill score is the same as leaving the task out, and only numbers are scores", () => {
  const source = (score: string) => `
accounts: { a: { label: A } }
backends:
  - id: b
    account: a
    adapter: agy
    model: m
    skills:
      chat: 5
      code: ${score}
`;
  const skills = (score: string) => parseConfig(source(score), {}).backends[0]?.skills;
  for (const blank of ["", "null", "~"]) assert.deepEqual(skills(blank), { chat: 5 }, blank);
  for (const [score, code] of [
    ["0", 0],
    ["10", 10],
    ['"7.5"', 7.5],
  ] as const) {
    assert.deepEqual(skills(score), { chat: 5, code }, score);
  }
  for (const bad of ["true", "false", "good", '""', "[]", "[2]", ".nan", "-1", "10.5"]) {
    assert.throws(
      () => skills(bad),
      (error) =>
        error instanceof ConfigError &&
        error.message === "Invalid config: backend b.skills.code must be a number from 0 to 10",
      bad,
    );
  }
});

test("autoMerge is refused for a worktree of Model Switchboard's own repo too", async () => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "own-repo-")));
  const main = path.join(base, "model-switchboard");
  const worktree = path.join(base, "another-worktree");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd,
      stdio: "ignore",
    });
  try {
    mkdirSync(main);
    git(main, "init", "--quiet");
    git(main, "commit", "--quiet", "--allow-empty", "-m", "first");
    git(main, "worktree", "add", "--quiet", "-b", "other", worktree);
    const source = `autopilot: { repos: [{ folder: ${JSON.stringify(worktree)}, autoMerge: true }] }
accounts: { a: { label: A } }
backends:
  - { id: x, account: a, adapter: agy, model: m, skills: { chat: 5 } }`;
    assert.throws(
      () => parseConfig(source, {}, main),
      /can't be on for Model Switchboard's own repo/,
    );
    // The same check when the config is read again for a request, without blocking the others.
    await assert.rejects(
      parseConfigAsync(source, {}, main),
      /autopilot.repos\[0\].autoMerge can't be on for Model Switchboard's own repo/,
    );
    const other = path.join(base, "other");
    mkdirSync(other);
    git(other, "init", "--quiet");
    const allowed = source.replace(JSON.stringify(worktree), JSON.stringify(other));
    assert.equal((await parseConfigAsync(allowed, {}, main)).autopilot.repos[0]?.autoMerge, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("apps default to private repos beside this one, and refuse values out of range", () => {
  const source = (apps: string) =>
    `${apps}accounts: { a: { label: A } }
backends:
  - { id: x, account: a, adapter: agy, model: m, skills: { chat: 5 } }`;
  const checkout = path.resolve(os.tmpdir(), "dev", "model-switchboard");
  assert.deepEqual(parseConfig(source(""), {}, checkout).apps, {
    folder: path.dirname(checkout),
    private: true,
    maxGoals: 40,
    goalTries: 3,
    planAhead: 3,
  });
  assert.deepEqual(
    parseConfig(
      source("apps: { folder: ~/apps, private: false, maxGoals: 5, goalTries: 1, planAhead: 0 }\n"),
      {},
      checkout,
    ).apps,
    {
      folder: path.join(os.homedir(), "apps"),
      private: false,
      maxGoals: 5,
      goalTries: 1,
      planAhead: 0,
    },
  );
  for (const [bad, message] of [
    ["{ private: maybe }", /apps.private must be true or false/],
    ["{ maxGoals: 0 }", /apps.maxGoals must be a whole number from 1 to 500/],
    ["{ goalTries: 11 }", /apps.goalTries must be a whole number from 1 to 10/],
    ["{ planAhead: -1 }", /apps.planAhead must be a whole number from 0 to 20/],
  ] as const) {
    assert.throws(() => parseConfig(source(`apps: ${bad}\n`), {}, checkout), message, bad);
  }
  assert.deepEqual(parseConfig(shipped, {}).apps.maxGoals, 40);
  assert.equal(parseConfig(shipped, {}).apps.planAhead, 3);
});

test("the shipped config has autopilot on with its caps, set up with each repo's own checks", () => {
  const { autopilot } = parseConfig(shipped, {});
  assert.equal(autopilot.enabled, true);
  assert.equal(autopilot.maxRunning, 5);
  assert.equal(autopilot.maxPerDay, 40);
  assert.deepEqual(autopilot.repos, [
    {
      folder: checkoutRoot(),
      checks: ["npm ci", "npm test", "npm run lint", "npm run typecheck"],
      locked: [],
      autoMerge: false,
    },
  ]);
});

/** The shipped config with its commented-out Ollama account and backend turned on. */
function withOllama(): string {
  const lines = shipped.split(/\r?\n/);
  for (const first of ["  # ollama:", "  # - id: ollama"]) {
    const start = lines.indexOf(first);
    assert.ok(start >= 0, first);
    for (let at = start; lines[at]?.startsWith("  # "); at++) {
      lines[at] = `  ${lines[at]?.slice(4)}`;
    }
  }
  return lines.join("\n");
}

test("the shipped Ollama example works once uncommented, with its model from OLLAMA_MODEL", () => {
  const find = (source: string, env = {}) =>
    parseConfig(source, env).backends.find((backend) => backend.id === "ollama");
  assert.equal(find(shipped), undefined, "commented out as shipped");
  const ollama = find(withOllama(), { OLLAMA_MODEL: "my-model" });
  assert.equal(ollama?.adapter, "openai");
  assert.equal(ollama?.baseUrl, "http://localhost:11434/v1");
  assert.equal(ollama?.apiKeyEnv, undefined);
  assert.equal(ollama?.model, "my-model");
  assert.equal(ollama?.trust, "high");
  // No default, since nothing says which models are pulled.
  const unset = find(withOllama());
  assert.ok(unset);
  assert.equal(checkBackend(unset, {}).reason, "No model configured");
});

const configFolder = path.join(import.meta.dirname, "..", "config");

test("the starter config has every shipped model and nothing that belongs to another setup", () => {
  const starter = parseConfig(readConfigSource(path.join(configFolder, "starter.yaml")), {});
  const full = parseConfig(readConfigSource(path.join(configFolder, "switchboard.yaml")), {});
  assert.deepEqual(starter.backends, full.backends);
  assert.deepEqual(starter.router, full.router);
  assert.deepEqual([...starter.accounts.keys()], [...full.accounts.keys()]);
  assert.equal(starter.autopilot.enabled, false);
  assert.deepEqual(starter.autopilot.repos, []);
  assert.deepEqual(starter.mcpServers, []);
  assert.deepEqual(starter.workspaces.roots, []);
  // A budget here would show as a cap you set, when you never did.
  for (const [id, account] of starter.accounts) {
    assert.deepEqual(account.limits ?? [], [], `${id} has a limit`);
  }
});

test("a config that extends another replaces its sections and only the account fields it gives", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "mine.yaml");
  writeFileSync(
    file,
    "extends: starter\nautopilot:\n  enabled: true\naccounts:\n  claude-api:\n    label: Work key\n",
  );
  const mine = parseConfig(readConfigSource(file), {});
  assert.equal(mine.autopilot.enabled, true);
  assert.equal(mine.accounts.get("claude-api")?.label, "Work key");
  assert.equal(mine.accounts.get("claude-api")?.kind, "api");
  assert.ok(mine.backends.length > 0);

  // As Notepad or Windows PowerShell can save it, and with the key quoted.
  for (const start of ["\uFEFFextends: starter", '"extends": starter']) {
    writeFileSync(file, `${start}\nautopilot:\n  enabled: true\n`);
    assert.ok(parseConfig(readConfigSource(file), {}).backends.length > 0, start);
  }

  writeFileSync(file, "extends: ../../secrets\n");
  assert.throws(() => readConfigSource(file), ConfigError);
  writeFileSync(file, "extends: nothing-here\n");
  assert.throws(() => readConfigSource(file), /cannot read/);
});
