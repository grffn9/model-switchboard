import assert from "node:assert/strict";
import { after, test } from "node:test";
import { UsageLedger } from "model-backends";
import { askModels } from "../src/agents.ts";
import { Engine } from "../src/engine.ts";
import { BackendError } from "../src/types.ts";
import { makeAccount, makeBackend, makeConfig, scriptedAdapters } from "./helpers.ts";
import type { Script } from "./helpers.ts";

const ledgers: UsageLedger[] = [];
after(() => {
  for (const ledger of ledgers) ledger.close();
});

const answers = (text: string): Script =>
  async function* () {
    yield { type: "text", text };
  };

const refuses = (kind: "unavailable" | "rate_limit" | "auth"): Script =>
  async function* () {
    yield* [];
    throw new BackendError(kind, "Fable 5.2 requires usage credits");
  };

/** Backends ranked in the order given, each with its own account and script. */
function engineFor(scripts: [string, Script][]) {
  const backends = scripts.map(([id], index) =>
    makeBackend({
      id,
      account: id,
      adapter: "openai",
      model: `model-${id}`,
      skills: { code: 9 - index },
    }),
  );
  const { adapters, calls } = scriptedAdapters(Object.fromEntries(scripts));
  const ledger = new UsageLedger(":memory:");
  ledgers.push(ledger);
  const engine = new Engine({
    config: makeConfig(
      backends,
      scripts.map(([id]) => makeAccount(id)),
    ),
    ledger,
    adapters,
    env: {},
    hasCommand: () => true,
  });
  return { engine, asked: () => calls.map((call) => call.backend) };
}

const ask = (engine: Engine, signal = new AbortController().signal, timeoutMs?: number) =>
  askModels(engine, "Judge this.", {
    accept: (text) => (text.startsWith("VERDICT") ? text : null),
    noAnswer: "no verdict",
    signal,
    timeoutMs,
  });

/** A model that thinks until its run is stopped. */
const hangs: Script = async function* (input) {
  yield* [];
  await new Promise((resolve) => input.signal.addEventListener("abort", resolve));
  throw new BackendError("cancelled", "Request cancelled");
};

test("models that can't take the question are skipped without using up a try", async () => {
  const { engine, asked } = engineFor([
    ["a", refuses("unavailable")],
    ["b", refuses("rate_limit")],
    ["c", refuses("auth")],
    ["d", answers("Not sure.")],
    ["e", answers("VERDICT: MET")],
  ]);
  const answer = await ask(engine);
  assert.deepEqual(answer, { result: "VERDICT: MET", label: "e" });
  assert.deepEqual(asked(), ["a", "b", "c", "d", "e"]);
});

test("three models that answer without a verdict are all the tries there are", async () => {
  const { engine, asked } = engineFor([
    ["a", answers("Hmm.")],
    ["b", refuses("unavailable")],
    ["c", answers("Looks fine.")],
    ["d", answers("Maybe.")],
    ["e", answers("VERDICT: MET")],
  ]);
  assert.deepEqual(await ask(engine), { why: "no verdict" });
  assert.deepEqual(asked(), ["a", "b", "c", "d"]);
});

test("a model that runs past the limit is stopped, counts as a try, and the next is asked", async () => {
  const { engine, asked } = engineFor([
    ["slow", hangs],
    ["quick", answers("VERDICT: MET")],
  ]);
  const started = Date.now();
  const answer = await ask(engine, undefined, 50);
  assert.deepEqual(answer, { result: "VERDICT: MET", label: "quick" });
  assert.deepEqual(asked(), ["slow", "quick"]);
  assert.ok(Date.now() - started < 2_000, "it didn't wait for anything longer than the limit");

  const { engine: allSlow, asked: askedSlow } = engineFor([
    ["a", hangs],
    ["b", hangs],
    ["c", hangs],
    ["d", answers("VERDICT: MET")],
  ]);
  assert.deepEqual(await ask(allSlow, undefined, 20), { why: "no verdict" });
  assert.deepEqual(askedSlow(), ["a", "b", "c"], "three timeouts are all the tries");
});

test("after a timeout, another maker's model is asked next, and at a lower effort", async () => {
  const efforts = ["low", "medium", "high", "xhigh"] as const;
  const order: [string, string][] = [
    ["opus", "claude-opus-5-5"],
    ["fable", "claude-fable-5-2"],
    ["codex", "gpt-6.2-astra"],
    ["grok", "grok-5"],
  ];
  const { adapters, calls } = scriptedAdapters({
    opus: hangs,
    fable: answers("Should never run."),
    codex: hangs,
    grok: answers("VERDICT: MET"),
  });
  const ledger = new UsageLedger(":memory:");
  ledgers.push(ledger);
  const engine = new Engine({
    config: makeConfig(
      order.map(([id, model], index) =>
        makeBackend({ id, model, efforts: [...efforts], skills: { code: 9 - index } }),
      ),
    ),
    ledger,
    adapters,
    env: {},
    hasCommand: () => true,
  });
  // Long enough that its length alone would ask for the highest effort.
  const long = "Judge this. ".repeat(500);
  const answer = await askModels(engine, long, {
    accept: (text) => (text.startsWith("VERDICT") ? text : null),
    noAnswer: "no verdict",
    signal: new AbortController().signal,
    timeoutMs: 50,
  });
  assert.deepEqual(answer, { result: "VERDICT: MET", label: "grok" });
  assert.deepEqual(
    calls.map((call) => [call.backend, call.input.effort]),
    [
      ["opus", "high"],
      ["codex", "medium"],
      ["grok", "medium"],
    ],
  );
});

test("a slow maker's other models are still asked when there is no one else", async () => {
  const { adapters, calls } = scriptedAdapters({ opus: hangs, fable: answers("VERDICT: MET") });
  const ledger = new UsageLedger(":memory:");
  ledgers.push(ledger);
  const engine = new Engine({
    config: makeConfig([
      makeBackend({ id: "opus", model: "claude-opus-5-5", skills: { code: 9 } }),
      makeBackend({ id: "fable", model: "claude-fable-5-2", skills: { code: 8 } }),
    ]),
    ledger,
    adapters,
    env: {},
    hasCommand: () => true,
  });
  assert.deepEqual(await ask(engine, undefined, 50), { result: "VERDICT: MET", label: "fable" });
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["opus", "fable"],
  );
});

test("stopping the dashboard stops a question at once, whatever the limit", async () => {
  const { engine, asked } = engineFor([
    ["slow", hangs],
    ["next", answers("VERDICT: MET")],
  ]);
  const controller = new AbortController();
  const pending = ask(engine, controller.signal, 60 * 60_000);
  setTimeout(() => controller.abort(), 20);
  const started = Date.now();
  const answer = await pending;
  assert.ok(Date.now() - started < 2_000);
  assert.ok("why" in answer);
  assert.deepEqual(asked(), ["slow"], "no other model is asked once the dashboard stops");
});

test("models an account-wide refusal paused aren't tries either", async () => {
  // a to d share an account: a's limit pauses them all, so b, c and d never start.
  const backends = (["a", "b", "c", "d", "e"] as const).map((id, index) =>
    makeBackend({
      id,
      account: id === "e" ? "other" : "shared",
      adapter: "openai",
      model: `model-${id}`,
      skills: { code: 9 - index },
    }),
  );
  const { adapters, calls } = scriptedAdapters({
    a: refuses("rate_limit"),
    b: answers("Should never run."),
    c: answers("Should never run."),
    d: answers("Should never run."),
    e: answers("VERDICT: MET"),
  });
  const ledger = new UsageLedger(":memory:");
  ledgers.push(ledger);
  const engine = new Engine({
    config: makeConfig(backends, [makeAccount("shared"), makeAccount("other")]),
    ledger,
    adapters,
    env: {},
    hasCommand: () => true,
  });
  assert.deepEqual(await ask(engine), { result: "VERDICT: MET", label: "e" });
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["a", "e"],
  );
});
