import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ARTIFICIAL_ANALYSIS_URL,
  Benchmarks,
  effortInName,
  parseArtificialAnalysis,
  pickVariant,
} from "../src/benchmarks.ts";
import type { Benchmark } from "../src/benchmarks.ts";
import { benchmarkNote, benchmarkSummary } from "../public/benchmarks.js";

/** A model as the free list gives it, after the example in Artificial Analysis's API spec. */
const model = (
  slug: string,
  name: string,
  intelligence: number | null,
  tokensPerSecond: number,
) => ({
  id: `id-${slug}-${name}`,
  name,
  slug,
  release_date: "2026-08-18",
  model_creator: { id: "creator", name: "Creator", color: "#1c7ff8" },
  evaluations: {
    artificial_analysis_intelligence_index: intelligence,
    artificial_analysis_coding_index: null,
  },
  pricing: { price_1m_input_tokens: 1.4, price_1m_output_tokens: 4.4 },
  performance: { median_output_tokens_per_second: 80 },
  performance_v3: { mean_output_tokens_per_second: tokensPerSecond },
});

const page = (data: unknown[], hasMore = false) => ({
  tier: "free",
  intelligence_index_version: 5,
  pagination: { page: 1, page_size: 200, total_pages: hasMore ? 2 : 1, has_more: hasMore },
  data,
});

test("the effort a model was measured at comes from the brackets that end its name", () => {
  assert.equal(effortInName("GLM-5.3 (Max)"), "max");
  assert.equal(effortInName("Claude Fable 5.2 (Max, Default Fallback)"), "max");
  assert.equal(effortInName("Gemini 4 Neon (xhigh)"), "xhigh");
  assert.equal(effortInName("Gemini 4 Carbon (high)"), "high");
  assert.equal(effortInName("Step 5"), null);
  assert.equal(effortInName("Nemotron 3.5 (Super VL)"), null);
});

test("the free list is read into measured models, keyed without the effort", () => {
  const { entries, hasMore } = parseArtificialAnalysis(
    page(
      [
        model("glm-5-3", "GLM-5.3 (Max)", 31.7, 62.36),
        model("gpt-6-2-astra-xhigh", "GPT-6.2 Astra (xhigh)", 60, 90),
        model("nothing-measured", "Nothing", null, 0),
        { slug: "broken" },
      ],
      true,
    ),
  );
  assert.equal(hasMore, true);
  assert.deepEqual(
    entries.map(({ key, effort, intelligence, tokensPerSecond }) => ({
      key,
      effort,
      intelligence,
      tokensPerSecond,
    })),
    [
      { key: "glm-5-3", effort: "max", intelligence: 31.7, tokensPerSecond: 62.36 },
      { key: "gpt-6-2-astra", effort: "xhigh", intelligence: 60, tokensPerSecond: 90 },
    ],
  );
  assert.deepEqual(parseArtificialAnalysis("nonsense"), { entries: [], hasMore: false });
});

const variant = (effort: Benchmark["effort"], intelligence: number): Benchmark => ({
  name: `Model (${effort})`,
  effort,
  intelligence,
  tokensPerSecond: 100,
  speed: 5,
});

test("a backend gets the variant at the highest effort it accepts", () => {
  const variants = [variant("high", 50), variant("max", 62), variant(null, 45)];
  assert.equal(pickVariant(variants, ["low", "medium", "high"])?.effort, "high");
  assert.equal(pickVariant(variants, ["low", "medium", "high", "xhigh", "max"])?.effort, "max");
  // A backend with no effort setting gets the plain measurement, else the highest there is.
  assert.equal(pickVariant(variants, [])?.effort, null);
  assert.equal(pickVariant([variant("high", 50), variant("max", 62)], [])?.effort, "max");
  assert.equal(pickVariant([], ["high"]), null);
});

function fakeFetch(pages: unknown[], status = 200) {
  const calls: { url: string; key: string | null }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, key: new Headers(init?.headers).get("x-api-key") });
    const number = Number(new URL(url).searchParams.get("page") ?? 1);
    return new Response(JSON.stringify(pages[number - 1] ?? page([])), { status });
  }) as typeof fetch;
  return { fetcher, calls };
}

test("without a key nothing is read and the status says so", async () => {
  const { fetcher, calls } = fakeFetch([]);
  const benchmarks = new Benchmarks({ fetch: fetcher, apiKey: () => "" });
  await benchmarks.refresh();
  assert.equal(calls.length, 0);
  assert.equal(benchmarks.status().state, "no-key");
  assert.equal(benchmarks.get({ model: "glm-5-3", efforts: [] }), null);
});

test("every page is read with the key, once a day, and backends find their model", async () => {
  let now = 0;
  const { fetcher, calls } = fakeFetch([
    page(
      [
        model("gpt-6-2-astra", "GPT-6.2 Astra (Max)", 62, 40),
        model("gpt-6-2-astra", "GPT-6.2 Astra (high)", 58, 60),
      ],
      true,
    ),
    page([model("gemini-4-neon", "Gemini 4 Neon (xhigh)", 62, 200)]),
  ]);
  const benchmarks = new Benchmarks({ fetch: fetcher, apiKey: () => "key-1", now: () => now });
  await benchmarks.refresh();
  assert.deepEqual(
    calls.map((call) => [call.url, call.key]),
    [
      [ARTIFICIAL_ANALYSIS_URL, "key-1"],
      [`${ARTIFICIAL_ANALYSIS_URL}?page=2`, "key-1"],
    ],
  );
  const status = benchmarks.status();
  assert.equal(status.state, "ok");
  assert.equal(status.models, 3);
  assert.equal(status.topIntelligence, 62);

  // OpenAI's own id spelling, with the efforts the backend accepts picking the variant.
  const astra = benchmarks.get({ model: "gpt-6.2-astra", efforts: ["low", "medium", "high"] });
  assert.equal(astra?.intelligence, 58);
  assert.equal(astra?.effort, "high");
  // Speed ranks each measured speed against the rest: slowest 0, fastest 10.
  assert.equal(benchmarks.get({ model: "gpt-6.2-astra", efforts: ["max"] })?.speed, 0);
  assert.equal(astra?.speed, 5);
  assert.equal(benchmarks.get({ model: "agy/gemini-4-neon-{effort}", efforts: [] })?.speed, 10);
  // A backend whose model id differs from the list's names the model to look up.
  assert.equal(
    benchmarks.get({ model: "my-host/neon", efforts: [], benchmarkModel: "gemini-4-neon" })
      ?.intelligence,
    62,
  );
  assert.equal(benchmarks.get({ model: "unknown-model", efforts: [] }), null);

  now += 60 * 60_000;
  await benchmarks.refresh();
  assert.equal(calls.length, 2);
  now += 24 * 60 * 60_000;
  await benchmarks.refresh();
  assert.equal(calls.length, 4);
});

test("a turned-down key is reported, and the read waits an hour before trying again", async () => {
  let now = 0;
  const { fetcher, calls } = fakeFetch([], 401);
  const benchmarks = new Benchmarks({ fetch: fetcher, apiKey: () => "bad", now: () => now });
  await benchmarks.refresh();
  assert.deepEqual(benchmarks.status(), {
    state: "error",
    checkedAt: null,
    error: "Artificial Analysis turned down the key",
    models: 0,
    topIntelligence: null,
  });
  now += 30 * 60_000;
  await benchmarks.refresh();
  assert.equal(calls.length, 1);
  now += 31 * 60_000;
  await benchmarks.refresh();
  assert.equal(calls.length, 2);
});

test("the dashboard says where benchmarks come from, or why there are none", () => {
  assert.equal(
    benchmarkSummary({
      name: "X (Max)",
      effort: "max",
      intelligence: 62.04,
      tokensPerSecond: 180.4,
    }),
    "Intelligence Index 62 at max effort, 180 tokens/s",
  );
  assert.equal(
    benchmarkSummary({ name: "Y", effort: null, intelligence: null, tokensPerSecond: 90 }),
    "90 tokens/s",
  );
  assert.equal(benchmarkSummary(null), "");
  assert.equal(benchmarkSummary(undefined), "");

  assert.equal(benchmarkNote(null), null);
  assert.match(benchmarkNote({ state: "no-key" })?.after ?? "", /ARTIFICIAL_ANALYSIS_API_KEY/);
  assert.match(
    benchmarkNote({ state: "error", error: "HTTP 500" })?.after ?? "",
    /could not be read: HTTP 500/,
  );
  const now = 10 * 60 * 60_000;
  assert.deepEqual(
    benchmarkNote({ state: "ok", models: 161, checkedAt: now - 3 * 60 * 60_000, error: null }, now),
    { before: "Intelligence Index and speed of 161 models from ", after: ", read 3 h ago." },
  );
});

test("a list longer than the page cap keeps the last whole list", async () => {
  let now = 0;
  let endless = false;
  const whole = page([model("gemini-4-neon", "Gemini 4 Neon (xhigh)", 62, 200)]);
  const calls: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    calls.push(String(input));
    const body = endless ? page([model("other", "Other (high)", 30, 50)], true) : whole;
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
  const benchmarks = new Benchmarks({ fetch: fetcher, apiKey: () => "key", now: () => now });
  await benchmarks.refresh();
  assert.equal(benchmarks.status().models, 1);

  endless = true;
  now += 25 * 60 * 60_000;
  await benchmarks.refresh();
  assert.equal(calls.length, 11);
  const status = benchmarks.status();
  assert.equal(status.state, "ok");
  assert.equal(status.models, 1);
  assert.equal(status.checkedAt, 0);
  assert.equal(status.error, "Artificial Analysis listed more than 10 pages");
  assert.equal(benchmarks.get({ model: "gemini-4-neon", efforts: [] })?.intelligence, 62);
  assert.equal(benchmarks.get({ model: "other", efforts: [] }), null);
});

test("a name that ends in an effort finds the model at that effort", async () => {
  const { fetcher } = fakeFetch([
    page([
      model("gpt-6-2-astra-xhigh", "GPT-6.2 Astra (xhigh)", 60, 90),
      model("gpt-6-2-astra", "GPT-6.2 Astra (high)", 55, 120),
      model("qwen-max", "Qwen Max", 40, 70),
    ]),
  ]);
  const benchmarks = new Benchmarks({ fetch: fetcher, apiKey: () => "key" });
  await benchmarks.refresh();
  const astra = (name: string) =>
    benchmarks.get({ model: "host/x", efforts: [], benchmarkModel: name })?.intelligence;
  // The listed slug, as you would copy it into benchmarkModel.
  assert.equal(astra("gpt-6-2-astra-xhigh"), 60);
  assert.equal(benchmarks.get({ model: "gpt-6.2-astra-high", efforts: [] })?.intelligence, 55);
  // An effort it wasn't measured at falls back to the variant that fits the backend.
  assert.equal(astra("gpt-6-2-astra-low"), 60);
  // A model whose own name ends in an effort word matches exactly.
  assert.equal(benchmarks.get({ model: "qwen-max", efforts: [] })?.intelligence, 40);
  assert.equal(benchmarks.get({ model: "unknown-max", efforts: [] }), null);
});
