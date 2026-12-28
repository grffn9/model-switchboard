import assert from "node:assert/strict";
import { after, test } from "node:test";
import { UsageLedger } from "model-backends";
import { askable, askModels, jsonIn, nullable, objectSchema } from "../src/agents.ts";
import { parseAdvice } from "../src/advice.ts";
import { Engine } from "../src/engine.ts";
import { parsePlan, parseRewrite } from "../src/orchestrator.ts";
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
    effort: "high",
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
  assert.deepEqual(answer, { result: "VERDICT: MET", label: "e", backend: "e" });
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
  assert.deepEqual(answer, { result: "VERDICT: MET", label: "quick", backend: "quick" });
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
    effort: "high",
    signal: new AbortController().signal,
    timeoutMs: 50,
  });
  assert.deepEqual(answer, { result: "VERDICT: MET", label: "grok", backend: "grok" });
  assert.deepEqual(
    calls.map((call) => [call.backend, call.input.effort]),
    [
      ["opus", "high"],
      ["codex", "medium"],
      ["grok", "medium"],
    ],
  );
});

test("a question runs at the effort it's asked at, and a level lower after a timeout", async () => {
  for (const [effort, lower] of [
    ["high", "medium"],
    ["medium", "low"],
  ] as const) {
    const { adapters, calls } = scriptedAdapters({ slow: hangs, quick: answers("A draft.") });
    const ledger = new UsageLedger(":memory:");
    ledgers.push(ledger);
    const efforts = ["low", "medium", "high"] as const;
    const engine = new Engine({
      config: makeConfig([
        makeBackend({ id: "slow", efforts: [...efforts], skills: { code: 9 } }),
        makeBackend({ id: "quick", efforts: [...efforts], skills: { code: 8 } }),
      ]),
      ledger,
      adapters,
      env: {},
      hasCommand: () => true,
    });
    const answer = await askModels(engine, "Draft this.", {
      accept: (text) => text,
      noAnswer: "no draft",
      signal: new AbortController().signal,
      effort,
      timeoutMs: 50,
    });
    assert.deepEqual(answer, { result: "A draft.", label: "quick", backend: "quick" });
    assert.deepEqual(
      calls.map((call) => [call.backend, call.input.effort]),
      [
        ["slow", effort],
        ["quick", lower],
      ],
    );
  }
});

const SCHEMA = objectSchema({ goal: nullable({ type: "string" }) });

/** Asks a question whose reply has a schema. Returns the answer and each call's schema. */
async function askWithSchema(scripts: [string, Script][]) {
  const schemas: unknown[] = [];
  const { engine, asked } = engineFor(
    scripts.map(([id, script]) => [
      id,
      (input) => {
        schemas.push(input.replySchema);
        return script(input);
      },
    ]),
  );
  const answer = await askModels(engine, "Rewrite this.", {
    accept: (text) => (text.startsWith("{") ? text : null),
    noAnswer: "no rewrite",
    signal: new AbortController().signal,
    effort: "high",
    replySchema: SCHEMA,
  });
  return { answer, asked: asked(), schemas };
}

test("a reply is cleaned before it is taken", async () => {
  const answer = await askModels(engineFor([["one", answers("use s3cret")]]).engine, "Go on?", {
    accept: (text) => text,
    clean: (text) => text.replaceAll("s3cret", "[key]"),
    noAnswer: "none",
    signal: new AbortController().signal,
    effort: "high",
  });
  assert.equal("result" in answer && answer.result, "use [key]");
});

test("a reply's schema reaches the adapter", async () => {
  const { answer, schemas } = await askWithSchema([["a", answers('{"goal": "G"}')]]);
  assert.ok("result" in answer);
  assert.deepEqual(schemas, [SCHEMA]);
});

test("a model that turns the schema down is asked again by the prompt alone", async () => {
  for (const [kind, message] of [
    ["bad_request", "HTTP 400: This response_format type is unavailable now"],
    ["bad_request", "HTTP 400: Invalid schema for response_format 'reply'"],
    ["bad_request", "400 output_config.format.schema: Schema is too complex for compilation."],
    ["bad_request", "HTTP 422: Unsupported parameter"],
    ["unavailable", "Failed to validate JSON. Please adjust your prompt."],
    ["unavailable", "claude exited with 1: error: unknown option '--json-schema'"],
    ["unavailable", "codex exited with 2: error: unexpected argument '--output-schema' found"],
    ["unavailable", "claude exited with 1: error_max_structured_output_retries"],
  ] as const) {
    const picky: Script = async function* (input) {
      if (input.replySchema) throw new BackendError(kind, message);
      yield { type: "text", text: '{"goal": "G"}' };
    };
    const { answer, asked, schemas } = await askWithSchema([
      ["picky", picky],
      ["next", answers("{}")],
    ]);
    assert.deepEqual(answer, { result: '{"goal": "G"}', label: "picky", backend: "picky" });
    assert.deepEqual(asked, ["picky", "picky"], message);
    assert.deepEqual(schemas, [SCHEMA, undefined]);
  }
});

test("a model that can't take the question at all isn't asked again without the schema", async () => {
  const { answer, asked } = await askWithSchema([
    ["out", refuses("unavailable")],
    ["next", answers('{"goal": "G"}')],
  ]);
  assert.ok("result" in answer);
  assert.deepEqual(asked, ["out", "next"]);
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
  assert.deepEqual(await ask(engine, undefined, 50), {
    result: "VERDICT: MET",
    label: "fable",
    backend: "fable",
  });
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
  assert.deepEqual(await ask(engine), { result: "VERDICT: MET", label: "e", backend: "e" });
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["a", "e"],
  );
});

test("a preferred model is asked first, and says who answered", async () => {
  const { engine, asked } = engineFor([
    ["a", answers("VERDICT: NOT MET")],
    ["b", answers("VERDICT: MET")],
  ]);
  const answer = await askModels(engine, "Judge this.", {
    accept: (text) => (text.startsWith("VERDICT") ? text : null),
    noAnswer: "no verdict",
    effort: "high",
    signal: new AbortController().signal,
    prefer: "b",
  });
  assert.deepEqual(answer, { result: "VERDICT: MET", label: "b", backend: "b" });
  assert.deepEqual(asked(), ["b"]);
});

test("a preferred model that may not take the question is passed over", async () => {
  const { engine, asked } = engineFor([
    ["a", answers("VERDICT: NOT MET")],
    ["b", answers("VERDICT: MET")],
    ["c", answers("VERDICT: MET")],
  ]);
  const answer = await askModels(engine, "Judge this.", {
    accept: (text) => (text.startsWith("VERDICT") ? text : null),
    noAnswer: "no verdict",
    effort: "high",
    signal: new AbortController().signal,
    avoid: new Set(["b"]),
    prefer: "b",
  });
  assert.deepEqual(answer, { result: "VERDICT: NOT MET", label: "a", backend: "a" });
  assert.deepEqual(asked(), ["a"], "the rest are asked in the usual order");
});

/** Backends by id, each `[account, model, extra settings]`, ranked in the order given. */
function engineWith(backends: [string, string, string, object?][]) {
  const ledger = new UsageLedger(":memory:");
  ledgers.push(ledger);
  const accounts = [...new Set(backends.map(([, account]) => account))];
  return new Engine({
    config: makeConfig(
      backends.map(([id, account, model, extra], index) =>
        makeBackend({ id, account, model, skills: { code: 9 - index }, ...extra }),
      ),
      accounts.map((account) => makeAccount(account)),
    ),
    ledger,
    adapters: scriptedAdapters({}).adapters,
    env: {},
    hasCommand: () => true,
  });
}

const signal = new AbortController().signal;

test("a model may judge unless it runs a builder's model on that builder's account", async () => {
  const engine = engineWith([
    ["builder", "max", "claude-opus-5-5"],
    ["twin", "max", "claude-opus-5-5"],
    ["other-account", "copilot", "claude-opus-5-5"],
    ["other-model", "max", "claude-sonnet-5-5"],
  ]);
  const picked = await askable(engine, "Judge this.", new Set(["builder"]), signal);
  assert.ok("candidates" in picked);
  assert.deepEqual(
    picked.candidates.map((candidate) => candidate.id),
    ["other-account", "other-model"],
  );
});

test("with no model free, the reason names who may not judge and what keeps the rest out", async () => {
  const engine = engineWith([
    ["builder", "max", "claude-opus-5-5"],
    ["twin", "max", "claude-opus-5-5"],
    ["cheap", "deepseek", "deepseek-v4", { trust: "low" }],
    ["grok", "xai", "grok-4.7", { requiresEnv: ["XAI_API_KEY"] }],
  ]);
  // The test fixture looks like a secret, so models not trusted with private data are out.
  const prompt = 'Judge this diff.\n+SECRET = "test-secret-key-at-least-32-characters"';
  const picked = await askable(engine, prompt, new Set(["builder"]), signal);
  assert.deepEqual(picked, {
    why: "no model is free to take it. builder worked on it and twin runs the same model on the same account, so none of them may judge it. The others are out: Not trusted with private data, as it looks like it holds a password (cheap); Set XAI_API_KEY (grok)",
  });

  const answer = await askModels(engine, prompt, {
    accept: () => "never asked",
    noAnswer: "no verdict",
    effort: "high",
    signal,
    avoid: new Set(["builder"]),
  });
  assert.ok("why" in answer);
  assert.equal(answer.blocked, true, "no model could be asked, so asking again waits");
});

test("the first JSON object in a reply is found among other text and braces", () => {
  const met = { met: true };
  for (const reply of [
    '{"met":true}\nI checked the {id} route.',
    'I checked the {id} route, and { "id" } too.\n{"met":true}',
    'A lone { or } is fine: {"met":true} } {',
    'The template {{"met":true}} renders.',
    '{ "met" : true } and then {"met": false}',
    '```ts\nconst { id } = params;\n```\n{"met":true}',
    '```json\n{"met":true}\n// the {id} route\n```\nDone with {id}.',
  ]) {
    assert.deepEqual(jsonIn(reply), met, reply);
  }
  assert.deepEqual(jsonIn("Nothing: {}"), {});
  for (const reply of ["", "no braces", "} {", "{id}", '{"met"}', '{"met":tru}', "[1, 2]"]) {
    assert.equal(jsonIn(reply), null, reply);
  }
});

test("braces and quotes inside JSON strings don't end the object", () => {
  for (const value of [
    { why: "the } closes, the { opens" },
    { why: 'say "}" or \\', then: { more: "}}" } },
    { "a } key": 1, 'a " key {': [{ b: "{" }] },
  ]) {
    assert.deepEqual(jsonIn("Use {id}. " + JSON.stringify(value) + " See {id}."), value);
  }
});

test("a broken or cut-off object gives nothing, not a piece of it", () => {
  const cut = '{"goals": [{"title": "A", "goal": "G"}, {"title": "B", "goal": "H"}';
  assert.equal(jsonIn(cut), null);
  assert.equal(parsePlan(cut), null);
  assert.equal(
    parsePlan('{"goals": [{"title": "A", "goal": "G"}}, {"title": "B", "goal": "H"}]}'),
    null,
  );
  assert.equal(parsePlan('[{"title": "A", "goal": "G"}, {"title": "B", "goal": "H"}]'), null);
  assert.equal(parsePlan('{"title": "A", "goal": "G"}\n{"title": "B", "goal": '), null);
});

test("a stray object isn't taken for the answer, and two answers are none", () => {
  const plan = '{"goals": [{"title": "T", "goal": "G"}]}';
  const advice = {
    decision: "Which?",
    options: [
      { label: "A", detail: "a" },
      { label: "B", detail: "b" },
    ],
    recommended: 1,
    why: "It fits.",
  };
  for (const stray of ["{} ", 'It returns {"id": 1}. ', '```json\n{"id": 1}\n```\n']) {
    assert.equal(parsePlan(stray + plan + " " + stray)?.goals.length, 1, stray);
    assert.deepEqual(parseRewrite(stray + '{"goal": "G"}'), { goal: "G" }, stray);
    assert.deepEqual(parseRewrite(stray + '{"question": "Q?"}'), { question: "Q?" }, stray);
    assert.deepEqual(parseAdvice(stray + JSON.stringify(advice)), advice, stray);
  }
  assert.equal(parseRewrite('As asked, {"goal": "..."}: {"goal": "G"}'), null);
  assert.equal(parsePlan('{"goals": []} is wrong. ' + plan), null);
});

test("a long reply with many braces stays fast", () => {
  const many = (part: string) => part.repeat(100_000);
  const started = performance.now();
  for (const part of ["{", "{ ", "{id} ", '{"', '{"id"} ', '{\\"', '"{', "{}}"]) {
    jsonIn(many(part), "met");
    jsonIn(many(part));
  }
  assert.equal(jsonIn(many('{"a":')), null);
  assert.equal(jsonIn(many('{"a":') + "1" + many("}"), "met"), null);
  assert.equal(jsonIn(many('{"a":1} '), "met"), null);
  assert.deepEqual(jsonIn(many("{") + '{"met":true}' + many("}")), { met: true });
  assert.deepEqual(jsonIn(many("{id} ") + '{"met":true}' + many(" {id}")), { met: true });
  const took = performance.now() - started;
  assert.ok(took < 5_000, `took ${Math.round(took)} ms`);
});
