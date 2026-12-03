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

const ask = (engine: Engine) =>
  askModels(engine, "Judge this.", {
    accept: (text) => (text.startsWith("VERDICT") ? text : null),
    noAnswer: "no verdict",
    signal: new AbortController().signal,
  });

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
