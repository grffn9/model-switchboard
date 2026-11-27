import assert from "node:assert/strict";
import { test } from "node:test";
import { listPriceFor, modelKey, parseOpenRouterModels, PriceList } from "../src/pricing.ts";
import { makeBackend } from "./helpers.ts";

const perToken = (perMillion: number) => String(perMillion / 1e6);
const entry = (id: string, input: number, output: number) => ({
  id,
  pricing: { prompt: perToken(input), completion: perToken(output) },
});

test("model keys line up ids from every provider", () => {
  assert.equal(modelKey("anthropic/claude-fable-5.2"), "claude-fable-5-2");
  assert.equal(modelKey("claude-fable-5-2"), "claude-fable-5-2");
  assert.equal(modelKey("Claude_Fable 5.2"), "claude-fable-5-2");
  assert.equal(modelKey("gemini-3.8-flash-{effort}"), "gemini-3-8-flash");
});

test("OpenRouter's list is read per million tokens, without variants, aliases or routers", () => {
  const prices = parseOpenRouterModels({
    data: [
      entry("anthropic/claude-fable-5.2", 8, 40),
      entry("anthropic/claude-fable-5.2:batch", 4, 20),
      entry("~anthropic/claude-fable-latest", 1, 1),
      entry("openrouter/auto", -1, -1),
      entry("someone/free-model", 0, 0),
      { id: "broken" },
    ],
  });
  assert.deepEqual([...prices.keys()], ["claude-fable-5-2"]);
  const fable = prices.get("claude-fable-5-2");
  assert.ok(fable && Math.abs(fable.input - 8) < 1e-9 && Math.abs(fable.output - 40) < 1e-9);
  assert.equal(parseOpenRouterModels("nonsense").size, 0);
});

test("the price list is read once a day, and waits an hour after a failure", async () => {
  let now = 0;
  let reads = 0;
  let fail = false;
  const prices = new PriceList({
    now: () => now,
    fetch: async () => {
      reads++;
      if (fail) throw new Error("offline");
      return Response.json({ data: [entry("vendor/model-1", 2, 10)] });
    },
  });
  await Promise.all([prices.refresh(), prices.refresh()]);
  assert.equal(reads, 1);
  assert.deepEqual(prices.get("model-1"), { input: 2, output: 10 });
  now += 60 * 60_000;
  await prices.refresh();
  assert.equal(reads, 1);

  now += 24 * 60 * 60_000;
  fail = true;
  await prices.refresh();
  assert.equal(reads, 2);
  // The last list stays in use while reads fail.
  assert.deepEqual(prices.get("model-1"), { input: 2, output: 10 });
  now += 30 * 60_000;
  await prices.refresh();
  assert.equal(reads, 2);
  now += 31 * 60_000;
  await prices.refresh();
  assert.equal(reads, 3);
});

test("a backend's list price falls back to the config's, then its model's on another backend", async () => {
  const prices = new PriceList({
    fetch: async () => Response.json({ data: [entry("anthropic/claude-opus-4.6", 5, 25)] }),
  });
  await prices.refresh();
  const thinking = makeBackend({ id: "agy-opus", model: "claude-opus-4-6-thinking" });
  const metered = makeBackend({ id: "api", model: "claude-x-1", price: { input: 3, output: 15 } });
  const sub = makeBackend({ id: "sub", model: "claude-x.1" });
  const none = makeBackend({ id: "none", model: "mystery" });
  const all = [thinking, metered, sub, none];
  assert.deepEqual(listPriceFor(thinking, all, prices), {
    input: 5,
    output: 25,
    source: "openrouter",
  });
  assert.deepEqual(listPriceFor(metered, all, prices), { input: 3, output: 15, source: "config" });
  assert.deepEqual(listPriceFor(sub, all, prices), { input: 3, output: 15, source: "config" });
  assert.equal(listPriceFor(none, all, prices), null);
  assert.deepEqual(listPriceFor(sub, all), { input: 3, output: 15, source: "config" });
});
